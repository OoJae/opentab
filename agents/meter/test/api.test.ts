import { createClaude } from '@opentab/agent-kit';
import { FakeClaudeClient, fakeMessage } from '@opentab/agent-kit/testing';
import { describe, expect, it } from 'vitest';
import { ASK_ROUTE, AskService, BadgeCache, createMeterApi, MeterService, MODEL_CALL_HEADER } from '../src/index.js';
import { detail, key, OWNER, seeded, T0, WALLET } from './fixtures.js';

function api(opts: { script?: Parameters<FakeClaudeClient['script']>[1][]; withAsk?: boolean } = {}) {
  const data = seeded();
  const service = new MeterService({ data, badges: new BadgeCache({ data }), now: () => T0 });
  const fake = new FakeClaudeClient({ [ASK_ROUTE]: opts.script ?? [] });
  const ask = opts.withAsk === false ? null : new AskService(createClaude({ client: fake, maxRetries: 0 }), service);
  return { app: createMeterApi({ service, ask }), data, fake };
}

async function get(app: ReturnType<typeof api>['app'], path: string) {
  const res = await app.request(path);
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

function post(app: ReturnType<typeof api>['app'], path: string, body: string, type = 'application/json') {
  return app.request(path, { method: 'POST', headers: { 'content-type': type }, body });
}

describe('Meter paid API', () => {
  it('lists agents with filters and validates them', async () => {
    const { app, data } = api();
    data.agentsById.set('7', detail(7n, { owner: WALLET }));
    const r = await get(app, `/v1/agents?status=Active&owner=${OWNER}&limit=10`);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ source: 'indexer', next: null });
    expect((r.body['items'] as { token: string }[]).map((a) => a.token)).toEqual(['5']);
    for (const bad of ['status=Gone', 'owner=nope', 'limit=0', 'limit=501', 'limit=abc', 'cursor=%00', 'extra=1']) {
      expect((await get(app, `/v1/agents?${bad}`)).status, bad).toBe(400);
    }
  });

  it('serves one agent, its wallet history and its badge', async () => {
    const { app } = api();
    expect(await get(app, '/v1/agents/5')).toMatchObject({ status: 200, body: { source: 'indexer', agent: { token: '5', history: [{ kind: 'registered' }] } } });
    expect(await get(app, '/v1/agents/5/wallet-history')).toMatchObject({ status: 200, body: { token: '5', items: [{ wallet: WALLET }] } });
    expect(await get(app, '/v1/agents/5/badge')).toMatchObject({ status: 200, body: { token: '5', badge: { valid: true }, hosted: null } });
  });

  it('answers 404 for unknown agents and 400 for malformed tokens', async () => {
    const { app } = api();
    for (const p of ['/v1/agents/9', '/v1/agents/9/wallet-history', '/v1/agents/9/badge']) expect((await get(app, p)).status, p).toBe(404);
    for (const t of ['abc', '-1', '01', '18446744073709551616', '1.5']) expect((await get(app, `/v1/agents/${t}`)).status, t).toBe(400);
  });

  it('enumerates CIS-8 keys and looks up an exact key', async () => {
    const { app } = api();
    const list = await get(app, `/v1/cis8/keys?owner=${OWNER}&namespace=ccdtab:session-v1&status=Active`);
    expect(list).toMatchObject({ status: 200, body: { source: 'indexer', items: [key()] } });
    expect(await get(app, `/v1/cis8/keys/ccdtab:session-v1/${'11'.repeat(32)}`)).toMatchObject({ status: 200, body: { source: 'indexer', key: key() } });
    expect((await get(app, `/v1/cis8/keys/ccdtab:session-v1/${'11'.repeat(32)}?keyType=secp256k1`)).status).toBe(404);
    expect((await get(app, '/v1/cis8/keys/ccdtab:session-v1/ABCD')).status).toBe(400);
    expect((await get(app, `/v1/cis8/keys/%20bad/${'11'.repeat(32)}`)).status).toBe(400);
    expect((await get(app, `/v1/cis8/keys/ccdtab:session-v1/${'11'.repeat(32)}?keyType=ED25519`)).status).toBe(400);
  });

  it('runs the per-payment check', async () => {
    const { app } = api();
    expect(await get(app, `/v1/check?token=5&payTo=${WALLET}`)).toMatchObject({ status: 200, body: { ok: true, reasons: [] } });
    expect(await get(app, `/v1/check?token=5&payTo=${OWNER}`)).toMatchObject({ status: 200, body: { ok: false } });
    expect((await get(app, '/v1/check?token=5')).status).toBe(400);
  });

  it('answers 503 (uncharged) when the data source is down', async () => {
    const { app, data } = api();
    data.down = true;
    for (const p of ['/v1/agents', '/v1/agents/5', `/v1/check?token=5&payTo=${WALLET}`]) {
      expect(await get(app, p), p).toMatchObject({ status: 503, body: { error: 'data_unavailable' } });
    }
  });

  it('answers ask with the validated query and its result', async () => {
    const { app } = api({ script: [fakeMessage.json({ query: { kind: 'agent', token: '5' } })] });
    const res = await post(app, '/v1/ask', JSON.stringify({ question: 'What is the history of agent 5?' }));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ query: { kind: 'agent', token: '5' }, result: { source: 'indexer', agent: { token: '5' } } });
  });

  it('answers every non-delivered ask with an error status, so tab-gate charges 0', async () => {
    const cases: [Parameters<FakeClaudeClient['script']>[1], number, string][] = [
      [fakeMessage.refusal('cyber'), 422, 'ask_refused'],
      [fakeMessage.json({ query: { kind: 'agent', token: 'DROP' } }), 422, 'ask_unanswerable'],
      [fakeMessage.json({ query: { kind: 'unsupported', reason: 'not registry data' } }), 422, 'unsupported_question'],
      [fakeMessage.json({ query: { kind: 'agent', token: '9' } }), 404, 'not_found'],
    ];
    for (const [step, status, error] of cases) {
      const { app } = api({ script: [step] });
      const res = await post(app, '/v1/ask', JSON.stringify({ question: 'question?' }));
      expect(res.status, error).toBe(status);
      expect(await res.json()).toMatchObject({ error });
    }
  });

  it('validates the ask request before calling the model', async () => {
    const { app, fake } = api();
    expect((await post(app, '/v1/ask', JSON.stringify({ question: 'q?' }), 'text/plain')).status).toBe(415);
    expect((await post(app, '/v1/ask', '{')).status).toBe(400);
    expect((await post(app, '/v1/ask', JSON.stringify({ question: 'hi' }))).status).toBe(400);
    expect((await post(app, '/v1/ask', JSON.stringify({ question: 'x'.repeat(1001) }))).status).toBe(400);
    expect((await post(app, '/v1/ask', JSON.stringify({ question: 'what?', model: 'other' }))).status).toBe(400);
    expect((await post(app, '/v1/ask', JSON.stringify({ question: 'x'.repeat(20_000) }))).status).toBe(413);
    // Cheap pre-checks: a question needs a letter, and invisible characters do not count.
    for (const question of ['???', '12345', '?!?! 42', '\u200b\u200b\u200b\u200b', 'a\u200b\u200b\u200b']) {
      const res = await post(app, '/v1/ask', JSON.stringify({ question }));
      expect(res.status, JSON.stringify(question)).toBe(400);
      expect(await res.json()).toMatchObject({ error: 'bad_request' });
    }
    expect(fake.requests).toHaveLength(0);
  });

  it('marks the answers that called the model, and only those', async () => {
    const { app, data, fake } = api({ script: [fakeMessage.json({ query: { kind: 'agent', token: '5' } }), fakeMessage.refusal('cyber'), fakeMessage.json({ query: { kind: 'agents', status: null, owner: null, limit: 20 } })] });
    const answered = await post(app, '/v1/ask', JSON.stringify({ question: 'What is the history of agent 5?' }));
    expect([answered.status, answered.headers.get(MODEL_CALL_HEADER)]).toEqual([200, '1']);
    const refused = await post(app, '/v1/ask', JSON.stringify({ question: 'Something the model declines' }));
    expect([refused.status, refused.headers.get(MODEL_CALL_HEADER)]).toEqual([422, '1']);
    // The same question again is answered from the cache: no model call, no mark.
    const cached = await post(app, '/v1/ask', JSON.stringify({ question: 'What is the history of agent 5?' }));
    expect([cached.status, cached.headers.get(MODEL_CALL_HEADER)]).toEqual([200, null]);
    expect(await cached.json()).toMatchObject({ query: { kind: 'agent', token: '5' }, result: { agent: { token: '5' } } });
    const again = await post(app, '/v1/ask', JSON.stringify({ question: 'Something the model declines' }));
    expect([again.status, again.headers.get(MODEL_CALL_HEADER)]).toEqual([422, null]);
    // A model call whose query then finds the data source down is still marked.
    data.down = true;
    const down = await post(app, '/v1/ask', JSON.stringify({ question: 'List the agents' }));
    expect([down.status, down.headers.get(MODEL_CALL_HEADER)]).toEqual([503, '1']);
    expect(await down.json()).toMatchObject({ error: 'data_unavailable' });
    const pre = await post(app, '/v1/ask', JSON.stringify({ question: '???' }));
    expect([pre.status, pre.headers.get(MODEL_CALL_HEADER)]).toEqual([400, null]);
    expect((await app.request('/v1/agents/5')).headers.get(MODEL_CALL_HEADER)).toBeNull();
    expect(fake.requests).toHaveLength(3);
  });

  it('answers 503 for ask when no API key is configured', async () => {
    const { app } = api({ withAsk: false });
    expect(await (await post(app, '/v1/ask', JSON.stringify({ question: 'agent 5?' }))).json()).toMatchObject({ error: 'ask_unavailable' });
  });

  it('answers JSON 404 for unknown routes and serves health', async () => {
    const { app } = api();
    expect(await get(app, '/v1/nope')).toMatchObject({ status: 404, body: { error: 'not_found' } });
    expect(await get(app, '/healthz')).toMatchObject({ status: 200, body: { status: 'ok' } });
  });
});
