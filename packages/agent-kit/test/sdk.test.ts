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
