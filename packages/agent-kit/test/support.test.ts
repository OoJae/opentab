import { APIConnectionTimeoutError, APIError, APIUserAbortError } from '@anthropic-ai/sdk';
import { describe, expect, it } from 'vitest';
import { classifyError, retryAfterMs, retryDelayMs } from '../src/claude/retry.js';
import { tokenTotals } from '../src/claude/usage.js';
import { createLogger, EnvError, envFields, loadEnv, outputFormatFor } from '../src/index.js';
import { fakeApiError, fakeConnectionError, fakeMessage } from '../src/testing.js';
import { z } from 'zod';

const free = { callerAborted: false, deadlineHit: false };

describe('retry policy', () => {
  it('parses retry-after headers', () => {
    expect(retryAfterMs(undefined)).toBeUndefined();
    expect(retryAfterMs(new Headers({ 'retry-after-ms': '250' }))).toBe(250);
    expect(retryAfterMs(new Headers({ 'retry-after': '2' }))).toBe(2000);
    expect(retryAfterMs(new Headers({ 'retry-after': 'Thu, 19 Nov 2026 20:00:10 GMT' }), Date.parse('Thu, 19 Nov 2026 20:00:00 GMT'))).toBe(10_000);
    expect(retryAfterMs(new Headers({ 'retry-after': 'Thu, 19 Nov 2026 19:00:00 GMT' }), Date.parse('Thu, 19 Nov 2026 20:00:00 GMT'))).toBe(0);
    expect(retryAfterMs(new Headers({ 'retry-after': 'soon' }))).toBeUndefined();
  });

  it('classifies failures', () => {
    expect(classifyError(new Error('x'), { callerAborted: true, deadlineHit: true })).toMatchObject({ kind: 'aborted', retryable: false });
    expect(classifyError(new APIUserAbortError(), { callerAborted: false, deadlineHit: true })).toMatchObject({ kind: 'timeout', retryable: true });
    expect(classifyError(new APIConnectionTimeoutError(), free)).toMatchObject({ kind: 'timeout', retryable: true });
    expect(classifyError(new APIUserAbortError(), free)).toMatchObject({ kind: 'aborted', retryable: false });
    expect(classifyError(fakeConnectionError(), free)).toMatchObject({ kind: 'connection', retryable: true });
    for (const s of [408, 409, 429, 500, 502, 503, 504, 529]) expect(classifyError(fakeApiError(s), free).retryable, String(s)).toBe(true);
    for (const s of [400, 401, 402, 403, 404, 413, 422]) expect(classifyError(fakeApiError(s), free).retryable, String(s)).toBe(false);
    const e = classifyError(fakeApiError(429, { headers: { 'retry-after': '1', 'request-id': 'req_1' }, message: 'slow down' }), free);
    expect(e).toMatchObject({ kind: 'status', status: 429, type: 'rate_limit_error', retryAfterMs: 1000 });
    expect(classifyError('weird', free)).toMatchObject({ kind: 'unknown', retryable: false, message: 'weird' });
    expect(classifyError(new Error('x'.repeat(500)), free).message.length).toBeLessThanOrEqual(301);
  });

  it('retries an overloaded or api error sent mid-stream (an SDK APIError with no status)', () => {
    // What SDK 1.10.0's core/streaming.ts throws for an SSE `event: error`: no status, the stream's headers.
    const midStream = (type: string, extra: Record<string, unknown> = {}) =>
      new APIError(undefined, { type: 'error', error: { type, message: `${type} mid-stream`, ...extra } }, undefined, new Headers({ 'request-id': 'req_s' }), type as never);
    for (const type of ['overloaded_error', 'api_error', 'rate_limit_error', 'timeout_error']) {
      const f = classifyError(midStream(type), free);
      expect(f, type).toMatchObject({ kind: 'status', retryable: true, type, requestId: 'req_s', message: `${type} mid-stream` });
      expect(f.status).toBeUndefined();
    }
    for (const type of ['invalid_request_error', 'authentication_error', 'permission_error', 'billing_error']) {
      expect(classifyError(midStream(type), free), type).toMatchObject({ kind: 'status', retryable: false, type });
    }
    expect(classifyError(midStream('rate_limit_error', { details: { error_code: 'enforced_spend_limit_reached' } }), free).retryable).toBe(false);
    // Without a type there is nothing to go on.
    expect(classifyError(new APIError(undefined, undefined, 'odd', undefined), free)).toMatchObject({ kind: 'unknown', retryable: false });
  });

  it('computes backoff with jitter and honours bounded retry-after', () => {
    const plain = { kind: 'status' as const, retryable: true, message: '' };
    expect([0, 1, 2, 3, 4, 5].map((a) => retryDelayMs(a, plain, () => 0))).toEqual([500, 1000, 2000, 4000, 8000, 8000]);
    expect(retryDelayMs(0, plain, () => 0.999)).toBe(375);
    expect(retryDelayMs(0, { ...plain, retryAfterMs: 1234 }, () => 0)).toBe(1234);
    expect(retryDelayMs(1, { ...plain, retryAfterMs: 120_000 }, () => 0)).toBe(1000);
  });
});

describe('usage totals', () => {
  it('uses the top-level usage without iterations, and ignores negative or missing counts', () => {
    const m = fakeMessage.text('x', { inputTokens: 10, outputTokens: 5, cacheCreationInputTokens: 3 });
    expect(tokenTotals(m)).toEqual({ inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 0, cacheCreationInputTokens: 3, fallback: false });
    m.usage.cache_read_input_tokens = null;
    m.usage.input_tokens = -1;
    expect(tokenTotals(m)).toMatchObject({ inputTokens: 0, cacheReadInputTokens: 0 });
  });
});

describe('outputFormatFor', () => {
  it('caches per schema and refuses schemas that are not JSON', () => {
    const s = z.object({ a: z.string() });
    expect(outputFormatFor(s)).toBe(outputFormatFor(s));
    expect(() => outputFormatFor(z.object({ n: z.bigint() }))).toThrow();
  });
});

describe('createLogger', () => {
  it('writes JSON lines and redacts secrets', () => {
    const lines: string[] = [];
    const log = createLogger({ name: 'scout', write: (l) => lines.push(l), now: () => new Date('2026-11-19T00:00:00Z') });
    log('info', 'calling sk-ant-api03-abcDEF_123', {
      apiKey: 'sk-ant-xyz',
      authorization: 'Bearer t',
      nested: { password: 'p', note: 'key sk-ant-zzz end' },
      inputTokens: 10,
      amount: 5n,
      err: new Error('bad sk-ant-qq'),
      level: 'fake',
    });
    expect(lines).toHaveLength(1);
    expect(lines[0]?.endsWith('\n')).toBe(true);
    const o = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(o).toEqual({
      level: 'info',
      msg: 'calling [redacted]',
      time: '2026-11-19T00:00:00.000Z',
      service: 'scout',
      apiKey: '[redacted]',
      authorization: '[redacted]',
      nested: { password: '[redacted]', note: 'key [redacted] end' },
      inputTokens: 10,
      amount: '5',
      err: { name: 'Error', message: 'bad [redacted]' },
    });
  });

  it('filters by level and survives unserializable fields', () => {
    const lines: string[] = [];
    const log = createLogger({ name: 's', level: 'warn', write: (l) => lines.push(l) });
    log('info', 'hidden');
    const cyclic: Record<string, unknown> = {};
    cyclic['self'] = cyclic;
    log('error', 'shown', { cyclic });
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({ msg: 'shown', logError: 'unserializable fields' });
  });
});

describe('loadEnv', () => {
  const shape = {
    PORT: envFields.port(),
    PUBLIC_BASE_URL: envFields.publicBaseUrl(),
    INDEXER_URL: envFields.serviceUrl(),
    ANTHROPIC_API_KEY: envFields.anthropicApiKey(),
    CYCLE_MS: envFields.int(1000, 60_000, 5000),
    LIMIT: envFields.int(1, 10),
    LOG_LEVEL: envFields.logLevel(),
  };
  const good = { PUBLIC_BASE_URL: 'https://scout.opentab.example/', INDEXER_URL: 'http://indexer.railway.internal:8080/', ANTHROPIC_API_KEY: 'sk-ant-test', LIMIT: '3' };

  it('parses values and applies defaults (empty counts as unset)', () => {
    expect(loadEnv(shape, { ...good, PORT: '', CYCLE_MS: '  ' })).toEqual({
      PORT: 8080,
      PUBLIC_BASE_URL: 'https://scout.opentab.example',
      INDEXER_URL: 'http://indexer.railway.internal:8080',
      ANTHROPIC_API_KEY: 'sk-ant-test',
      CYCLE_MS: 5000,
      LIMIT: 3,
      LOG_LEVEL: 'info',
    });
    expect(loadEnv(shape, { ...good, PORT: '3000', PUBLIC_BASE_URL: 'http://localhost:3000' })).toMatchObject({ PORT: 3000, PUBLIC_BASE_URL: 'http://localhost:3000' });
  });

  it('names the bad variables without echoing their values', () => {
    let err: unknown;
    try {
      loadEnv(shape, { ...good, PORT: '99999', PUBLIC_BASE_URL: 'http://scout.opentab.example', ANTHROPIC_API_KEY: '', LIMIT: 'sk-ant-leaky' });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(EnvError);
    const e = err as EnvError;
    expect([...e.variables].sort()).toEqual(['ANTHROPIC_API_KEY', 'LIMIT', 'PORT', 'PUBLIC_BASE_URL']);
    expect(e.message).toContain('PUBLIC_BASE_URL: must be https (http only for localhost)');
    expect(e.message).not.toContain('sk-ant-leaky');
    expect(e.message).not.toContain('scout.opentab.example');
  });

  it('rejects unsafe public URLs', () => {
    for (const url of ['ftp://x.example', 'https://u:p@x.example', 'https://x.example/?a=1', 'https://x.example/#f', 'not a url']) {
      expect(() => loadEnv({ U: envFields.publicBaseUrl() }, { U: url })).toThrow(EnvError);
    }
    expect(() => loadEnv({ U: envFields.serviceUrl() }, { U: 'file:///etc/passwd' })).toThrow(EnvError);
  });

  it('reads process.env by default', () => {
    process.env['AGENT_KIT_TEST_PORT'] = '1234';
    try {
      expect(loadEnv({ AGENT_KIT_TEST_PORT: envFields.port() })).toEqual({ AGENT_KIT_TEST_PORT: 1234 });
    } finally {
      delete process.env['AGENT_KIT_TEST_PORT'];
    }
  });
});
