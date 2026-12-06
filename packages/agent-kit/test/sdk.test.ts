/**
 * The wrapper over the real @anthropic-ai/sdk client with a stubbed `fetch`: proves the request the
 * SDK actually sends (beta header, body fields, no SDK retries) and that both the JSON and the SSE
 * (streaming) paths decode into the envelope. No network.
 */
import Anthropic from '@anthropic-ai/sdk';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createClaude } from '../src/index.js';
import { fakeMessage } from '../src/testing.js';

interface Seen {
  url: string;
  headers: Headers;
  body: Record<string, unknown>;
}

function stubFetch(respond: (seen: Seen) => Response) {
  const seen: Seen[] = [];
  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const s: Seen = { url: String(input instanceof Request ? input.url : input), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) as Record<string, unknown> };
    seen.push(s);
    return respond(s);
  };
  return { seen, fetch };
}

function sse(events: [string, unknown][]): Response {
  const text = events.map(([e, d]) => `event: ${e}\ndata: ${JSON.stringify(d)}\n\n`).join('');
  return new Response(text, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

/** The SSE events of one streamed text answer, its text split into `pieces` deltas. */
function textEvents(text: string, pieces = 1): [string, unknown][] {
  const start = { ...fakeMessage.withStop(null, ''), content: [], stop_reason: null };
  const size = Math.ceil(text.length / pieces);
  const deltas: [string, unknown][] = [];
  for (let i = 0; i < text.length; i += size) {
    deltas.push(['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: text.slice(i, i + size) } }]);
  }
  return [
    ['message_start', { type: 'message_start', message: start }],
    ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '', citations: null } }],
    ...deltas,
    ['content_block_stop', { type: 'content_block_stop', index: 0 }],
    ['message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null, stop_details: null }, usage: { output_tokens: 12 } }],
    ['message_stop', { type: 'message_stop' }],
  ];
}

/** An SSE answer that sends one event every `gapMs`. */
function streamOf(events: [string, unknown][], gapMs: number): Response {
  const enc = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    async start(c) {
      for (const [e, d] of events) {
        if (gapMs > 0) await new Promise((r) => setTimeout(r, gapMs));
        c.enqueue(enc.encode(`event: ${e}\ndata: ${JSON.stringify(d)}\n\n`));
      }
      c.close();
    },
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

const req = { route: 'meter.ask', system: 'Turn questions into queries.', input: 'which agents are active?', effort: 'low', maxTokens: 1000 } as const;
const Query = z.object({ status: z.enum(['Active', 'Revoked']) });

describe('createClaude over the real SDK client', () => {
  it('sends the beta header, fallbacks and output_config, and does not retry inside the SDK', async () => {
    const { seen, fetch } = stubFetch(() => Response.json(fakeMessage.json({ status: 'Active' }), { headers: { 'request-id': 'req_1' } }));
    const client = new Anthropic({ apiKey: 'test-key', baseURL: 'https://api.opentab.example', fetch });
    const claude = createClaude({ client });
    const r = await claude.structured({ ...req, schema: Query });
    expect(r).toMatchObject({ ok: true, value: { status: 'Active' } });
    expect(seen).toHaveLength(1);
    const s = seen[0]!;
    expect(s.url).toBe('https://api.opentab.example/v1/messages');
    expect(s.headers.get('anthropic-beta')).toBe('server-side-fallback-2026-07-01');
    expect(s.headers.get('x-stainless-retry-count')).toBe('0');
    expect(s.body['fallbacks']).toBe('default');
    expect(s.body['thinking']).toEqual({ type: 'adaptive' });
    expect(s.body['model']).toBe('claude-opus-5-5');
    expect(s.body['betas']).toBeUndefined();
    expect(s.body['stream']).toBeUndefined();
    expect((s.body['output_config'] as { effort: string }).effort).toBe('low');
    expect((s.body['output_config'] as { format: { type: string } }).format.type).toBe('json_schema');
  });

  it('retries a 529 once at the wrapper level, not in the SDK', async () => {
    let n = 0;
    const { seen, fetch } = stubFetch(() =>
      n++ === 0
        ? Response.json({ type: 'error', error: { type: 'overloaded_error', message: 'overloaded' } }, { status: 529 })
        : Response.json(fakeMessage.text('fine')),
    );
    const claude = createClaude({ client: new Anthropic({ apiKey: 'k', baseURL: 'https://api.opentab.example', fetch }), sleep: async () => {} });
    expect(await claude.text(req)).toMatchObject({ ok: true, value: 'fine' });
    expect(seen).toHaveLength(2);
  });

  it('streams and decodes the final message, refusal first', async () => {
    const start = { ...fakeMessage.withStop(null, ''), content: [], stop_reason: null };
    const ok = sse([
      ['message_start', { type: 'message_start', message: start }],
      ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '', citations: null } }],
      ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '{"status":' } }],
      ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '"Revoked"}' } }],
      ['content_block_stop', { type: 'content_block_stop', index: 0 }],
      ['message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null, stop_details: null }, usage: { output_tokens: 12 } }],
      ['message_stop', { type: 'message_stop' }],
    ]);
    const refused = sse([
      ['message_start', { type: 'message_start', message: start }],
      [
        'message_delta',
        {
          type: 'message_delta',
          delta: { stop_reason: 'refusal', stop_sequence: null, stop_details: { type: 'refusal', category: 'bio', explanation: null, fallback_credit_token: null, fallback_has_prefill_claim: null, recommended_model: null } },
          usage: { output_tokens: 0 },
        },
      ],
      ['message_stop', { type: 'message_stop' }],
    ]);
    const queue = [ok, refused];
    const { seen, fetch } = stubFetch(() => queue.shift() as Response);
    const claude = createClaude({ client: new Anthropic({ apiKey: 'k', baseURL: 'https://api.opentab.example', fetch }) });
    expect(await claude.structured({ ...req, schema: Query, stream: true })).toMatchObject({ ok: true, value: { status: 'Revoked' } });
    expect(await claude.structured({ ...req, schema: Query, maxTokens: 32_000 })).toMatchObject({ ok: false, reason: 'refusal', refusal: { category: 'bio' } });
    expect(seen.map((s) => s.body['stream'])).toEqual([true, true]);
  });

  it('retries an overloaded_error the API sends mid-stream, after its 200 answer', async () => {
    const start = { ...fakeMessage.withStop(null, ''), content: [], stop_reason: null };
    const queue = [
      sse([
        ['message_start', { type: 'message_start', message: start }],
        ['error', { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }],
      ]),
      streamOf(textEvents('{"status":"Active"}'), 0),
    ];
    const { seen, fetch } = stubFetch(() => queue.shift() as Response);
    const claude = createClaude({ client: new Anthropic({ apiKey: 'k', baseURL: 'https://api.opentab.example', fetch }), sleep: async () => {} });
    const r = await claude.structured({ ...req, schema: Query, stream: true });
    expect(r).toMatchObject({ ok: true, value: { status: 'Active' }, usage: { attempts: 2 } });
    expect(seen).toHaveLength(2);
  });

  it('lets a stream run past the per-attempt timeout while events keep arriving', async () => {
    // Nine events 40 ms apart: 360 ms in all, against a 150 ms timeout. Each event re-arms it.
    const { seen, fetch } = stubFetch(() => streamOf(textEvents('{"status":"Revoked"}', 3), 40));
    const claude = createClaude({ client: new Anthropic({ apiKey: 'k', baseURL: 'https://api.opentab.example', fetch }), timeoutMs: 150, maxRetries: 0 });
    const r = await claude.structured({ ...req, schema: Query, stream: true });
    expect(r).toMatchObject({ ok: true, value: { status: 'Revoked' }, usage: { attempts: 1 } });
    expect(r.ok && r.usage.durationMs).toBeGreaterThanOrEqual(300);
    expect(seen).toHaveLength(1);
  });

  it('cuts a stream that goes silent for the per-attempt timeout, and retries it', async () => {
    const start = { ...fakeMessage.withStop(null, ''), content: [], stop_reason: null };
    const first = new TextEncoder().encode(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: start })}\n\n`);
    let calls = 0;
    const fetch = async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      calls += 1;
      if (calls > 1) return streamOf(textEvents('{"status":"Active"}'), 0);
      // Sends message_start, then nothing, and never ends; like a real fetch, an abort errors the body.
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(first);
          init?.signal?.addEventListener('abort', () => c.error(new DOMException('aborted', 'AbortError')), { once: true });
        },
      });
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    };
    const claude = createClaude({ client: new Anthropic({ apiKey: 'k', baseURL: 'https://api.opentab.example', fetch }), timeoutMs: 100, sleep: async () => {} });
    const r = await claude.structured({ ...req, schema: Query, stream: true });
    expect(r).toMatchObject({ ok: true, value: { status: 'Active' }, usage: { attempts: 2 } });
    expect(calls).toBe(2);
  });

  it('does not count SSE pings as stream events: a stream that only pings is cut at the timeout (documented)', async () => {
    const start = { ...fakeMessage.withStop(null, ''), content: [], stop_reason: null };
    const enc = new TextEncoder();
    let calls = 0;
    const fetch = async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      calls += 1;
      if (calls > 1) return streamOf(textEvents('{"status":"Active"}'), 0);
      // message_start, then a ping every 30 ms (well inside the 100 ms timeout) until aborted.
      let timer: ReturnType<typeof setInterval> | undefined;
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(enc.encode(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: start })}\n\n`));
          timer = setInterval(() => c.enqueue(enc.encode('event: ping\ndata: {"type": "ping"}\n\n')), 30);
          init?.signal?.addEventListener(
            'abort',
            () => {
              clearInterval(timer);
              c.error(new DOMException('aborted', 'AbortError'));
            },
            { once: true },
          );
        },
        cancel() {
          clearInterval(timer);
        },
      });
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    };
    const claude = createClaude({ client: new Anthropic({ apiKey: 'k', baseURL: 'https://api.opentab.example', fetch }), timeoutMs: 100, sleep: async () => {} });
    const r = await claude.structured({ ...req, schema: Query, stream: true });
    expect(r).toMatchObject({ ok: true, value: { status: 'Active' }, usage: { attempts: 2 } });
    expect(calls).toBe(2);
  });

  it('maps an authentication failure to a non-retried api_error', async () => {
    const { seen, fetch } = stubFetch(() => Response.json({ type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } }, { status: 401 }));
    const claude = createClaude({ client: new Anthropic({ apiKey: 'bad', baseURL: 'https://api.opentab.example', fetch }) });
    const r = await claude.text(req);
    expect(r).toMatchObject({ ok: false, reason: 'api_error', error: { status: 401, retryable: false } });
    expect(seen).toHaveLength(1);
  });

  it('builds its own SDK client from an explicit key', () => {
    const claude = createClaude({ apiKey: 'sk-ant-test-only' });
    expect(claude.raw).toBeInstanceOf(Anthropic);
    expect(claude.raw.maxRetries).toBe(0);
  });
});
