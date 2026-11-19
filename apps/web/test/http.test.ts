import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ApiError, requestJson, requestText } from '../src/lib/http.js';

const schema = z.object({ ok: z.literal(true) });

function respond(body: string, status = 200, headers: Record<string, string> = { 'content-type': 'application/json' }) {
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  const fetchFn = async (url: string, init?: RequestInit): Promise<Response> => {
    calls.push({ url, init });
    return new Response(body, { status, headers });
  };
  return { fetchFn, calls };
}

async function failure(p: Promise<unknown>): Promise<ApiError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof ApiError) return e;
    throw e;
  }
  throw new Error('expected a failure');
}

describe('requestJson', () => {
  it('parses a valid answer and sends no credentials', async () => {
    const { fetchFn, calls } = respond('{"ok":true}');
    await expect(requestJson(fetchFn, 'https://a.example/x', schema)).resolves.toEqual({ ok: true });
    expect(calls[0]?.init?.credentials).toBe('omit');
    expect(calls[0]?.init?.redirect).toBe('error');
    expect(calls[0]?.init?.method).toBe('GET');
  });

  it('posts JSON bodies', async () => {
    const { fetchFn, calls } = respond('{"ok":true}');
    await requestJson(fetchFn, 'https://a.example/x', schema, { method: 'POST', body: { a: 1 } });
    expect(calls[0]?.init?.body).toBe('{"a":1}');
    expect((calls[0]?.init?.headers as Record<string, string>)['Content-Type']).toBe('application/json');
  });

  it('maps an error body to its code, message and short details', async () => {
    const { fetchFn } = respond(JSON.stringify({ error: 'nonce_mismatch', message: 'rebuild', expectedNonce: '8', big: 'x'.repeat(500) }), 409);
    const e = await failure(requestJson(fetchFn, 'https://a.example/x', schema));
    expect(e.status).toBe(409);
    expect(e.code).toBe('nonce_mismatch');
    expect(e.message).toBe('rebuild');
    expect(e.details).toEqual({ expectedNonce: '8' });
  });

  it('clips long service messages', async () => {
    const { fetchFn } = respond(JSON.stringify({ error: 'bad', message: 'y'.repeat(1000) }), 400);
    const e = await failure(requestJson(fetchFn, 'https://a.example/x', schema));
    expect(e.message.length).toBeLessThanOrEqual(301);
  });

  it('handles an error without a JSON body', async () => {
    const { fetchFn } = respond('<html>gateway</html>', 502, { 'content-type': 'text/html' });
    const e = await failure(requestJson(fetchFn, 'https://a.example/x', schema));
    expect(e.code).toBe('http_502');
  });

  it('refuses an answer that does not match the schema', async () => {
    const { fetchFn } = respond('{"ok":"yes"}');
    expect((await failure(requestJson(fetchFn, 'https://a.example/x', schema))).code).toBe('bad_response');
  });

  it('refuses invalid JSON', async () => {
    const { fetchFn } = respond('{ok');
    expect((await failure(requestJson(fetchFn, 'https://a.example/x', schema))).code).toBe('bad_response');
  });

  it('refuses an oversized answer', async () => {
    const { fetchFn } = respond(JSON.stringify({ ok: true, pad: 'x'.repeat(200) }));
    expect((await failure(requestJson(fetchFn, 'https://a.example/x', schema, { maxChars: 100 }))).code).toBe('too_large');
  });

  it('reports network failures and timeouts', async () => {
    const down = async (): Promise<Response> => {
      throw new TypeError('fetch failed');
    };
    expect((await failure(requestJson(down, 'https://a.example/x', schema))).code).toBe('network_error');
    const slow = async (): Promise<Response> => {
      throw new DOMException('timed out', 'TimeoutError');
    };
    expect((await failure(requestJson(slow, 'https://a.example/x', schema))).code).toBe('timeout');
  });
});

describe('requestText', () => {
  it('returns the body and enforces the size cap', async () => {
    await expect(requestText(respond('hello').fetchFn, 'https://a.example/b.json')).resolves.toBe('hello');
    expect((await failure(requestText(respond('x'.repeat(20)).fetchFn, 'https://a.example/b.json', 10))).code).toBe('too_large');
    expect((await failure(requestText(respond('', 404).fetchFn, 'https://a.example/b.json'))).code).toBe('http_404');
  });
});
