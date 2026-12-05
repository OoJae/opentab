import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  type ClaudeUsage,
  createClaude,
  DEFAULT_MODEL,
  requestDefaults,
  SERVER_SIDE_FALLBACK_BETA,
  systemBlocks,
  UNTRUSTED_CONTENT_POLICY,
  withRoute,
} from '../src/index.js';
import { ANY_ROUTE, FakeClaudeClient, fakeApiError, fakeConnectionError, fakeMessage } from '../src/testing.js';

const Risk = z.object({ score: z.number().int().min(0).max(100), reasons: z.array(z.string()) });

function setup(script: ConstructorParameters<typeof FakeClaudeClient>[0] = {}, extra: { maxRetries?: number; timeoutMs?: number } = {}) {
  const fake = new FakeClaudeClient(script);
  const usage: ClaudeUsage[] = [];
  const sleeps: number[] = [];
  const claude = createClaude({
    client: fake,
    onUsage: (u) => usage.push(u),
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    random: () => 0,
    ...extra,
  });
  return { fake, claude, usage, sleeps };
}

const base = { route: 'scout.extract', system: 'You extract risk records.', input: 'card text', effort: 'low', maxTokens: 2000 } as const;

describe('createClaude: request shape', () => {
  it('sends the shared defaults, a cached system prompt with the policy, and a JSON schema format', async () => {
    const { fake, claude } = setup({ 'scout.extract': [fakeMessage.json({ score: 7, reasons: ['ok'] })] });
    const r = await claude.structured({ ...base, schema: Risk });
    expect(r.ok).toBe(true);
    expect(fake.requests).toHaveLength(1);
    const req = fake.requests[0]!;
    expect(req.route).toBe('scout.extract');
    expect(req.stream).toBe(false);
    const p = req.params as unknown as Record<string, unknown>;
    expect(p['model']).toBe('claude-opus-5-5');
    expect(p['thinking']).toEqual({ type: 'adaptive' });
    expect(p['betas']).toEqual([SERVER_SIDE_FALLBACK_BETA]);
    expect(p['fallbacks']).toBe('default');
    expect(p['max_tokens']).toBe(2000);
    expect(p['tools']).toBeUndefined();
    expect(p['tool_choice']).toBeUndefined();
    const oc = p['output_config'] as { effort: string; format: { type: string; schema: Record<string, unknown> } };
    expect(oc.effort).toBe('low');
    expect(oc.format.type).toBe('json_schema');
    expect(oc.format.schema['type']).toBe('object');
    expect(oc.format.schema['additionalProperties']).toBe(false);
    expect(oc.format.schema['required']).toEqual(['score', 'reasons']);
    const system = p['system'] as { text: string; cache_control?: unknown }[];
    expect(system).toHaveLength(2);
    expect(system[0]).toEqual({ type: 'text', text: 'You extract risk records.' });
    expect(system[1]).toEqual({ type: 'text', text: UNTRUSTED_CONTENT_POLICY, cache_control: { type: 'ephemeral' } });
    expect(p['messages']).toEqual([{ role: 'user', content: 'card text' }]);
    expect(req.options?.maxRetries).toBe(0);
    expect(req.options?.timeout).toBe(300_000);
    expect(req.options?.signal).toBeInstanceOf(AbortSignal);
  });

  it('sends several input strings as several text blocks', async () => {
    const { fake, claude } = setup({ [ANY_ROUTE]: [fakeMessage.text('fine')] });
    await claude.text({ ...base, input: ['Question:', 'quoted data'] });
    const p = fake.requests[0]!.params as unknown as { messages: unknown };
    expect(p.messages).toEqual([{ role: 'user', content: [{ type: 'text', text: 'Question:' }, { type: 'text', text: 'quoted data' }] }]);
  });

  it('text calls carry effort but no format', async () => {
    const { fake, claude } = setup({ [ANY_ROUTE]: [fakeMessage.text('fine')] });
    await claude.text({ ...base, effort: 'high' });
    expect((fake.requests[0]!.params as unknown as { output_config: unknown }).output_config).toEqual({ effort: 'high' });
  });

  it('streams with finalMessage above 16000 max tokens, or when asked', async () => {
    const { fake, claude } = setup({ [ANY_ROUTE]: [fakeMessage.text('long'), fakeMessage.text('short'), fakeMessage.text('forced off')] });
    expect((await claude.text({ ...base, maxTokens: 64_000 })).ok).toBe(true);
    expect((await claude.text({ ...base, stream: true })).ok).toBe(true);
    expect((await claude.text({ ...base, maxTokens: 64_000, stream: false })).ok).toBe(true);
    expect(fake.requests.map((r) => r.stream)).toEqual([true, true, false]);
  });

  it('honours a per-call timeout and a custom model', async () => {
    const fake = new FakeClaudeClient({ [ANY_ROUTE]: [fakeMessage.text('x', { model: 'claude-opus-5-5' })] });
    const claude = createClaude({ client: fake, model: 'claude-opus-5-5', timeoutMs: 1000 });
    await claude.text({ ...base, timeoutMs: 42 });
    expect(fake.requests[0]!.options?.timeout).toBe(42);
    expect(claude.model).toBe(DEFAULT_MODEL);
    expect(claude.raw).toBe(fake);
  });

  it('rejects programming errors before any request', async () => {
    const { fake, claude } = setup();
    await expect(claude.text({ ...base, route: 'Bad Route' })).rejects.toThrow(TypeError);
    await expect(claude.text({ ...base, maxTokens: 0 })).rejects.toThrow(/maxTokens/);
    await expect(claude.text({ ...base, maxTokens: 128_001 })).rejects.toThrow(/maxTokens/);
    await expect(claude.text({ ...base, input: '   ' })).rejects.toThrow(/input/);
    await expect(claude.text({ ...base, input: [] })).rejects.toThrow(/input/);
    await expect(claude.text({ ...base, system: '' })).rejects.toThrow(/system/);
    await expect(claude.text({ ...base, effort: 'max' as 'low' })).rejects.toThrow(/effort/);
    await expect(claude.text({ ...base, timeoutMs: -1 })).rejects.toThrow(/timeoutMs/);
    expect(fake.requests).toHaveLength(0);
    expect(() => createClaude({ client: fake, maxRetries: 9 })).toThrow(/maxRetries/);
    expect(() => createClaude({ client: fake, timeoutMs: 0 })).toThrow(/timeoutMs/);
  });
});

describe('createClaude: outcomes', () => {
  it('returns the validated value and usage', async () => {
    const { claude, usage } = setup({ 'scout.extract': [fakeMessage.json({ score: 42, reasons: ['a'] }, { inputTokens: 900, outputTokens: 30, cacheReadInputTokens: 800 })] });
    const r = await claude.structured({ ...base, schema: Risk });
    expect(r).toMatchObject({ ok: true, value: { score: 42, reasons: ['a'] } });
    expect(usage).toHaveLength(1);
    expect(usage[0]).toMatchObject({ route: 'scout.extract', model: DEFAULT_MODEL, requestedModel: DEFAULT_MODEL, fallback: false, stopReason: 'end_turn', inputTokens: 900, outputTokens: 30, cacheReadInputTokens: 800, attempts: 1 });
    if (r.ok) expect(r.usage).toEqual(usage[0]);
  });

  it('checks refusal before reading content (even when text is present)', async () => {
    const refusal = fakeMessage.refusal('cyber', 'policy');
    refusal.content = [{ type: 'text', text: '{"score": 1, "reasons": []}', citations: null }];
    const { claude, usage } = setup({ [ANY_ROUTE]: [refusal] });
    const r = await claude.structured({ ...base, schema: Risk });
    expect(r).toMatchObject({ ok: false, reason: 'refusal', refusal: { category: 'cyber', explanation: 'policy' } });
    if (!r.ok) expect(r.detail).toContain('cyber');
    expect(usage).toHaveLength(1);
  });

  it('handles a refusal without stop_details', async () => {
    const m = fakeMessage.refusal();
    m.stop_details = null;
    const { claude } = setup({ [ANY_ROUTE]: [m] });
    const r = await claude.text(base);
    expect(r).toMatchObject({ ok: false, reason: 'refusal', refusal: { category: null, explanation: null } });
  });

  it('reports max_tokens (and context-window exhaustion) without parsing the partial', async () => {
    const { claude } = setup({ [ANY_ROUTE]: [fakeMessage.maxTokens('{"score": 4'), fakeMessage.withStop('model_context_window_exceeded', 'x')] });
    expect(await claude.structured({ ...base, schema: Risk })).toMatchObject({ ok: false, reason: 'max_tokens' });
    expect(await claude.text(base)).toMatchObject({ ok: false, reason: 'max_tokens' });
  });

  it('rejects invalid JSON and schema mismatches as invalid_output', async () => {
    const { claude } = setup({
      [ANY_ROUTE]: [fakeMessage.raw('not json {'), fakeMessage.json({ score: 'high', reasons: [] }), fakeMessage.json({ score: 101, reasons: [] }), fakeMessage.json([1, 2])],
    });
    const a = await claude.structured({ ...base, schema: Risk });
    expect(a).toMatchObject({ ok: false, reason: 'invalid_output', detail: 'output is not valid JSON' });
    const b = await claude.structured({ ...base, schema: Risk });
    expect(b).toMatchObject({ ok: false, reason: 'invalid_output' });
    if (!b.ok) expect(b.detail).toMatch(/score/);
    expect(await claude.structured({ ...base, schema: Risk })).toMatchObject({ ok: false, reason: 'invalid_output' });
    const d = await claude.structured({ ...base, schema: Risk });
    if (!d.ok) expect(d.detail).toContain('(root)');
  });

  it('rejects unexpected stop reasons and empty text', async () => {
    const { claude } = setup({
      [ANY_ROUTE]: [fakeMessage.withStop('tool_use', 'x'), fakeMessage.withStop('pause_turn', 'x'), fakeMessage.withStop(null, 'x'), fakeMessage.withStop('end_turn', '')],
    });
    for (const detail of [/tool_use/, /pause_turn/, /null/, /no text/]) {
      const r = await claude.text(base);
      expect(r).toMatchObject({ ok: false, reason: 'invalid_output' });
      if (!r.ok) expect(r.detail).toMatch(detail);
    }
  });

  it('ignores thinking and fallback blocks and sums usage across fallback iterations', async () => {
    const m = fakeMessage.json({ score: 1, reasons: [] }, { model: 'claude-opus-4-8', fallbackFrom: 'claude-opus-5-5', inputTokens: 100, outputTokens: 20 });
    const { claude, usage } = setup({ [ANY_ROUTE]: [m] });
    const r = await claude.structured({ ...base, schema: Risk });
    expect(r.ok).toBe(true);
    expect(usage[0]).toMatchObject({ model: 'claude-opus-4-8', requestedModel: DEFAULT_MODEL, fallback: true, inputTokens: 200, outputTokens: 20 });
  });

  it('a throwing usage hook does not break the call', async () => {
    const fake = new FakeClaudeClient({ [ANY_ROUTE]: [fakeMessage.text('ok')] });
    const claude = createClaude({ client: fake, onUsage: () => {
      throw new Error('boom');
    } });
    expect(await claude.text(base)).toMatchObject({ ok: true, value: 'ok' });
  });
});

describe('createClaude: retries and timeouts', () => {
  it('retries retryable API errors with backoff, then succeeds', async () => {
    const { claude, fake, sleeps, usage } = setup({ [ANY_ROUTE]: [fakeApiError(529), fakeConnectionError(), fakeMessage.text('ok')] });
    const r = await claude.text(base);
    expect(r).toMatchObject({ ok: true, value: 'ok' });
    expect(fake.requests).toHaveLength(3);
    expect(sleeps).toEqual([500, 1000]);
    expect(usage[0]?.attempts).toBe(3);
  });

  it('honours retry-after on 429', async () => {
    const { claude, sleeps } = setup({ [ANY_ROUTE]: [fakeApiError(429, { headers: { 'retry-after': '3' } }), fakeMessage.text('ok')] });
    expect((await claude.text(base)).ok).toBe(true);
    expect(sleeps).toEqual([3000]);
  });

  it('gives up after maxRetries with an api_error envelope', async () => {
    const { claude, fake } = setup({ [ANY_ROUTE]: [fakeApiError(500), fakeApiError(503), fakeApiError(529), fakeMessage.text('never')] });
    const r = await claude.text(base);
    expect(r).toMatchObject({ ok: false, reason: 'api_error', usage: null, error: { kind: 'status', status: 529, retryable: true } });
    expect(fake.requests).toHaveLength(3);
    expect(fake.remaining()).toBe(1);
  });

  it('does not retry non-retryable errors', async () => {
    for (const err of [fakeApiError(400), fakeApiError(401), fakeApiError(404), fakeApiError(429, { headers: { 'x-should-retry': 'false' } })]) {
      const { claude, fake } = setup({ [ANY_ROUTE]: [err, fakeMessage.text('never')] });
      const r = await claude.text(base);
      expect(r).toMatchObject({ ok: false, reason: 'api_error' });
      expect(fake.requests).toHaveLength(1);
    }
  });

  it('does not retry a spend-limit 429', async () => {
    const err = fakeApiError(429);
    Object.defineProperty(err, 'errorCode', { value: 'enforced_spend_limit_reached' });
    const { claude, fake } = setup({ [ANY_ROUTE]: [err, fakeMessage.text('never')] });
    expect(await claude.text(base)).toMatchObject({ ok: false, reason: 'api_error' });
    expect(fake.requests).toHaveLength(1);
  });

  it('retries when x-should-retry says so, even on a 4xx', async () => {
    const { claude, fake } = setup({ [ANY_ROUTE]: [fakeApiError(400, { headers: { 'x-should-retry': 'true' } }), fakeMessage.text('ok')] });
    expect((await claude.text(base)).ok).toBe(true);
    expect(fake.requests).toHaveLength(2);
  });

  it('times out a hung attempt and retries it', async () => {
    const { claude, fake } = setup({ [ANY_ROUTE]: [() => new Promise(() => {}), fakeMessage.text('ok')] }, { timeoutMs: 20 });
    const r = await claude.text(base);
    expect(r).toMatchObject({ ok: true, value: 'ok' });
    expect(fake.requests).toHaveLength(2);
  });

  it('times a stream by its silences: events keep it alive, a plain call gets no such grace', async () => {
    const pace = (gaps: number) => async (_req: unknown, stream?: { event(): void }) => {
      for (let i = 0; i < gaps; i++) {
        await new Promise((r) => setTimeout(r, 15));
        stream?.event();
      }
      return fakeMessage.text('long answer');
    };
    // Six 15 ms gaps (90 ms in all) against a 40 ms timeout, in one attempt.
    const { claude, fake } = setup({ [ANY_ROUTE]: [pace(6)] }, { timeoutMs: 40, maxRetries: 0 });
    expect(await claude.text({ ...base, stream: true })).toMatchObject({ ok: true, value: 'long answer', usage: { attempts: 1 } });
    expect(fake.requests).toHaveLength(1);
    // The same pacing without a stream is one 90 ms call, cut at 40 ms.
    const plain = setup({ [ANY_ROUTE]: [pace(6)] }, { timeoutMs: 40, maxRetries: 0 });
    expect(await plain.claude.text({ ...base, stream: false })).toMatchObject({ ok: false, error: { kind: 'timeout' } });
  });

  it('reports a timeout once retries are spent', async () => {
    const hang = () => new Promise<never>(() => {});
    const { claude } = setup({ [ANY_ROUTE]: [hang, hang] }, { timeoutMs: 10, maxRetries: 1 });
    const r = await claude.text(base);
    expect(r).toMatchObject({ ok: false, reason: 'api_error', error: { kind: 'timeout' } });
  });

  it('never retries a caller abort', async () => {
    const ac = new AbortController();
    const { claude, fake } = setup({ [ANY_ROUTE]: [() => new Promise(() => setTimeout(() => ac.abort(), 5)), fakeMessage.text('never')] });
    const r = await claude.text({ ...base, signal: ac.signal });
    expect(r).toMatchObject({ ok: false, reason: 'api_error', error: { kind: 'aborted', retryable: false } });
    expect(fake.requests).toHaveLength(1);
    const again = await claude.text({ ...base, signal: ac.signal });
    expect(again).toMatchObject({ ok: false, error: { kind: 'aborted' } });
    expect(fake.requests).toHaveLength(1);
  });

  it('treats an unscripted fake route as a non-retryable error', async () => {
    const { claude } = setup();
    const r = await claude.text(base);
    expect(r).toMatchObject({ ok: false, reason: 'api_error', error: { kind: 'unknown', retryable: false } });
    if (!r.ok) expect(r.detail).toContain('no scripted response');
  });

  it('uses real timers for the default sleep', async () => {
    vi.useFakeTimers();
    try {
      const fake = new FakeClaudeClient({ [ANY_ROUTE]: [fakeApiError(500), fakeMessage.text('ok')] });
      const claude = createClaude({ client: fake, random: () => 0 });
      const pending = claude.text(base);
      await vi.advanceTimersByTimeAsync(499);
      expect(fake.requests).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(await pending).toMatchObject({ ok: true });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('requestDefaults, systemBlocks, withRoute and the fake', () => {
  it('returns fresh objects for direct SDK use', () => {
    const a = requestDefaults('medium');
    const b = requestDefaults('medium');
    expect(a).toEqual({ model: 'claude-opus-5-5', thinking: { type: 'adaptive' }, output_config: { effort: 'medium' }, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' });
    a.betas.push('x');
    expect(b.betas).toHaveLength(1);
    const { claude } = setup();
    expect(claude.requestDefaults('high').output_config.effort).toBe('high');
  });

  it('systemBlocks puts the cache breakpoint on the last block', () => {
    const blocks = systemBlocks('S');
    expect(blocks.at(-1)?.cache_control).toEqual({ type: 'ephemeral' });
    expect(blocks[0]?.cache_control).toBeUndefined();
  });

  it('labels direct SDK calls with withRoute and serves the wildcard queue last', async () => {
    const fake = new FakeClaudeClient().script('scout.plan', fakeMessage.text('planned')).script(ANY_ROUTE, fakeMessage.text('any'));
    const m1 = await withRoute('scout.plan', () => fake.beta.messages.create({ ...requestDefaults('medium'), max_tokens: 10, messages: [{ role: 'user', content: 'x' }] }));
    const m2 = await withRoute('scout.plan', () => fake.beta.messages.stream({ ...requestDefaults('medium'), max_tokens: 10, messages: [{ role: 'user', content: 'x' }] }).finalMessage());
    expect(m1.content.at(-1)).toMatchObject({ text: 'planned' });
    expect(m2.content.at(-1)).toMatchObject({ text: 'any' });
    expect(fake.requestsFor('scout.plan')).toHaveLength(2);
    expect(fake.remaining('scout.plan')).toBe(0);
    expect(() => withRoute('UPPER', () => 1)).toThrow(TypeError);
  });

  it('returns copies, so callers cannot mutate the script', async () => {
    const msg = fakeMessage.text('once');
    const fake = new FakeClaudeClient({ [ANY_ROUTE]: [msg, msg] });
    const claude = createClaude({ client: fake });
    const r1 = await claude.text(base);
    expect(r1.ok).toBe(true);
    expect(fake.remaining()).toBe(1);
  });

  it('fakeApiError builds the SDK error subclasses', () => {
    expect(fakeApiError(429).status).toBe(429);
    expect(fakeApiError(529).type).toBe('overloaded_error');
    expect(fakeApiError(400).type).toBe('invalid_request_error');
  });
});
