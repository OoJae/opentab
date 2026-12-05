import {
  agentDetailSchema,
  agentPageSchema,
  anchorsSchema,
  apiErrorSchema,
  bureauEventPageSchema,
  cis8KeyPageSchema,
  cis8KeySchema,
  explainSchema,
  healthSchema,
  ledgerSchema,
  lineRecordSchema,
  metricsSummarySchema,
  ownerPageSchema,
  reviewAcceptedSchema,
  sellerRecordSchema,
  standingSchema,
  tabRecordSchema,
  type TxDetail,
  txDetailSchema,
  walletHistorySchema,
} from '@opentab/indexer-client';
import type { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { z } from 'zod';
import type { Sql } from '../src/db/sql.js';
import { createApp, type AppDeps } from '../src/http/app.js';
import { replayEvents } from '../src/http/queries.js';
import { EventHub } from '../src/http/sse.js';
import { hostedEventToNew } from '../src/ingest/bootstrap.js';
import { insertEvent, refreshProjections } from '../src/ingest/insert.js';
import { silentLogger } from '../src/log.js';
import { HostedIndexerClient } from '../src/hosted/indexerApi.js';
import { O2, SPONSOR, TEAM, W_NOTARY } from './helpers/builders.js';
import { txHash } from './helpers/chain.js';
import { newDb } from './helpers/db.js';
import { HOSTED } from './helpers/fixtures.js';
import { buildWorld, EXT_OWNER, followAll, SUBJECT_TEXT, worldFollower } from './helpers/world.js';

const NOW = Date.parse('2026-11-20T00:00:00Z');
let sql: Sql;
let close: () => Promise<void>;
let hub: EventHub;

function deps(over: Partial<AppDeps> = {}): AppDeps {
  return {
    sql,
    hub,
    log: silentLogger,
    team: new Set(TEAM),
    metrics: { team: TEAM, sponsors: [SPONSOR], notaryWallet: W_NOTARY, ci: [] },
    paidCalls: () => null,
    status: () => ({ follower: { height: 10n, tip: 10n, halted: null }, cis8004: 'done', cis8: 'done' }),
    bureauModule: () => ({ expected: null, live: null, matches: null, error: null }),
    liveTx: null,
    bureau: '<13064,0>',
    corsOrigins: ['https://opentab.example'],
    trustProxy: false,
    now: () => NOW,
    ...over,
  };
}

async function get<S extends z.ZodType>(app: Hono, path: string, schema: S, status = 200, init?: RequestInit): Promise<z.infer<S>> {
  const res = await app.request(path, init);
  const body: unknown = await res.json();
  expect(res.status, JSON.stringify(body)).toBe(status);
  return schema.parse(body);
}

async function error(app: Hono, path: string, status: number, code: string, init?: RequestInit): Promise<void> {
  const res = await app.request(path, init);
  expect(res.status).toBe(status);
  expect(apiErrorSchema.parse(await res.json()).error).toBe(code);
}

/** Hosted histories for tokens 48 and 882 (recorded), ingested as the bootstrap would. */
async function seedHosted(): Promise<void> {
  const client = new HostedIndexerClient({
    baseUrl: 'https://hosted.example',
    fetch: async (url) => new Response(JSON.stringify(HOSTED.history[/agents\/(\d+)\//.exec(url)?.[1] ?? ''])),
  });
  for (const token of [48n, 882n]) {
    const events = (await client.history(token)).map(hostedEventToNew);
    await sql.transaction(async (q) => {
      const rows = [];
      for (const e of events) {
        const r = await insertEvent(q, e);
        if (r !== null) rows.push(r);
      }
      await refreshProjections(q, rows);
    });
  }
}

beforeEach(async () => {
  ({ sql, close } = await newDb());
  hub = new EventHub({ replay: (a, l) => replayEvents(sql, a, l), heartbeatMs: 60_000 });
  const w = buildWorld();
  await followAll(await worldFollower(sql, w));
  await seedHosted();
  await sql.query(`INSERT INTO badges (token, source, valid, reasons, checked_at_ms) VALUES (1004, 'hosted', false, '["card_fetched"]', $1), (1004, 'local', true, '[]', $1)`, [NOW]);
});
afterEach(async () => {
  hub.close();
  await close();
});

describe('agents', () => {
  it('lists agents with filters and cursor pagination', async () => {
    const app = createApp(deps());
    const all = await get(app, '/v1/agents', agentPageSchema);
    expect(all.items.map((a) => a.token)).toEqual(['48', '882', '1004']);
    expect(all.next).toBeNull();
    const a1004 = all.items.find((a) => a.token === '1004');
    expect(a1004?.badge).toEqual({ valid: true, source: 'local', checkedAt: '2026-11-20T00:00:00.000Z', reasons: [] });
    expect(all.items.find((a) => a.token === '48')).toMatchObject({ status: 'Revoked', badge: null, ours: false });

    const p1 = await get(app, '/v1/agents?limit=2', agentPageSchema);
    expect(p1.items).toHaveLength(2);
    expect(p1.next).not.toBeNull();
    const p2 = await get(app, `/v1/agents?limit=2&cursor=${p1.next}`, agentPageSchema);
    expect(p2.items.map((a) => a.token)).toEqual(['1004']);
    expect(p2.next).toBeNull();

    expect((await get(app, '/v1/agents?status=Revoked', agentPageSchema)).items.map((a) => a.token)).toEqual(['48']);
    const owner = all.items.find((a) => a.token === '882')?.owner as string;
    expect((await get(app, `/v1/agents?owner=${owner}`, agentPageSchema)).items.map((a) => a.token)).toEqual(['882']);
  });

  it('rejects bad list parameters', async () => {
    const app = createApp(deps());
    await error(app, '/v1/agents?limit=0', 400, 'invalid_request');
    await error(app, '/v1/agents?limit=501', 400, 'invalid_request');
    await error(app, '/v1/agents?status=active', 400, 'invalid_request');
    await error(app, '/v1/agents?owner=notanaddress', 400, 'invalid_request');
    await error(app, '/v1/agents?cursor=%%%', 400, 'invalid_request');
    await error(app, `/v1/agents?cursor=${Buffer.from('["x"]').toString('base64url')}`, 400, 'invalid_request');
  });

  it('returns one agent with history and keys, and its wallet history', async () => {
    const app = createApp(deps());
    const d = await get(app, '/v1/agents/882', agentDetailSchema);
    expect(d.history.map((h) => h.kind)).toEqual(['registered', 'walletChanged', 'uriChanged']);
    expect(d.keys).toEqual([]);
    const wh = await get(app, '/v1/agents/1004/wallet-history', walletHistorySchema);
    expect(wh.items).toHaveLength(1);
    expect(wh.items[0]?.wallet).toBe('4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d');
    await error(app, '/v1/agents/999', 404, 'not_found');
    await error(app, '/v1/agents/999/wallet-history', 404, 'not_found');
    await error(app, '/v1/agents/abc', 400, 'invalid_request');
    await error(app, '/v1/agents/18446744073709551616', 400, 'invalid_request');
    await error(app, '/v1/agents/01', 400, 'invalid_request');
  });

  it('lists owners with counts', async () => {
    const app = createApp(deps());
    const owners = await get(app, '/v1/owners', ownerPageSchema);
    expect(owners.items).toHaveLength(3);
    expect(owners.items.find((o) => o.owner === '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d')).toEqual({
      owner: '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d',
      agents: '1',
      active: '1',
      badgeValid: '1',
      ours: false,
    });
    const p1 = await get(app, '/v1/owners?limit=1', ownerPageSchema);
    const p2 = await get(app, `/v1/owners?limit=1&cursor=${p1.next}`, ownerPageSchema);
    expect((p2.items[0]?.owner ?? '') > (p1.items[0]?.owner ?? '')).toBe(true);
    await error(app, '/v1/owners?cursor=abc', 400, 'invalid_request');
  });
});

describe('CIS-8 keys', () => {
  it('lists and fetches keys enumerated from events', async () => {
    const app = createApp(deps());
    const page = await get(app, '/v1/cis8/keys', cis8KeyPageSchema);
    expect(page.items).toHaveLength(1);
    const k = page.items[0];
    if (k === undefined) throw new Error('no key');
    expect(k).toMatchObject({ namespace: 'solana:devnet', keyType: 'ed25519', status: 'Active', revokedAt: null });
    expect((await get(app, `/v1/cis8/keys?owner=${k.owner}&namespace=solana:devnet&status=Active`, cis8KeyPageSchema)).items).toHaveLength(1);
    expect((await get(app, '/v1/cis8/keys?status=Revoked', cis8KeyPageSchema)).items).toHaveLength(0);
    expect(await get(app, `/v1/cis8/keys/solana:devnet/${k.keyId}`, cis8KeySchema)).toEqual(k);
    await error(app, `/v1/cis8/keys/other/${k.keyId}`, 404, 'not_found');
    await error(app, '/v1/cis8/keys/solana:devnet/XYZ', 400, 'invalid_request');
    await error(app, '/v1/cis8/keys?cursor=bad', 400, 'invalid_request');
  });
});

describe('bureau records', () => {
  it('serves seller, line and tab views with their events', async () => {
    const app = createApp(deps());
    const seller = await get(app, '/v1/bureau/sellers/7', sellerRecordSchema);
    expect(seller.view.policy.maxTabLimit).toBe('500000000');
    expect(seller.events.map((e) => e.kind)).toContain('SellerRegistered');
    expect(seller.events.map((e) => e.kind)).toContain('DefaultReported');
    const line = await get(app, '/v1/bureau/lines/2', lineRecordSchema);
    expect(line.view).toMatchObject({ tier: 1, standingKey: SUBJECT_TEXT, owner: EXT_OWNER });
    expect(line.events.map((e) => e.kind)).toEqual(['LineOpened', 'TabOpened', 'DefaultReported', 'TabSettled', 'DefaultCured']);
    const tab = await get(app, '/v1/bureau/tabs/1', tabRecordSchema);
    expect(tab.view.sellerToken).toBe('7');
    expect(tab.events.map((e) => e.kind)).toEqual(['TabOpened', 'TabSettled', 'TabSettled']);
    await error(app, '/v1/bureau/sellers/8', 404, 'not_found');
    await error(app, '/v1/bureau/lines/x', 400, 'invalid_request');
    await error(app, '/v1/bureau/tabs/99', 404, 'not_found');
  });

  it('pages bureau events by height, cursor and kind', async () => {
    const app = createApp(deps());
    const all = await get(app, '/v1/bureau/events', bureauEventPageSchema);
    expect(all.items).toHaveLength(13);
    const first = await get(app, '/v1/bureau/events?limit=4', bureauEventPageSchema);
    const rest = await get(app, `/v1/bureau/events?since=${first.next}`, bureauEventPageSchema);
    expect([...first.items, ...rest.items]).toEqual(all.items);
    const opened = all.items.find((e) => e.kind === 'LineOpened');
    const since = await get(app, `/v1/bureau/events?since=${opened?.blockHeight}`, bureauEventPageSchema);
    expect(since.items[0]?.kind).toBe('TabOpened');
    const settled = await get(app, '/v1/bureau/events?kind=TabSettled', bureauEventPageSchema);
    expect(settled.items).toHaveLength(3);
    const empty = await get(app, '/v1/bureau/events?since=99999999', bureauEventPageSchema);
    expect(empty).toEqual({ items: [], next: null });
    await error(app, '/v1/bureau/events?kind=Nope', 400, 'invalid_request');
    await error(app, '/v1/bureau/events?since=-5', 400, 'invalid_request');
  });
});

describe('standing', () => {
  it('serves standing records and explanations', async () => {
    const app = createApp(deps());
    const s = await get(app, `/v1/standing/${O2}`, standingSchema);
    expect(s).toMatchObject({ key: O2, tier: 0, k: 1, openLimits: '500000000', flagUntil: null });
    // Both settlements of tab 1 fall in its first cycle by block time, so they are one settled cycle
    // (onTimeCycles is the world's scripted contract counter).
    expect(s.counters).toMatchObject({ onTimeCycles: '2', settledCycles: '1', settlements: '2', lines: '1', tabs: '1', defaultsTotal: '0' });
    expect(s.counters).toHaveProperty('linkedLines', '0');
    expect(s.history.map((e) => e.kind)).toEqual(['LineOpened', 'TabOpened', 'TabSettled', 'CapStepped', 'TabSettled']);
    const subject = await get(app, `/v1/standing/${SUBJECT_TEXT}`, standingSchema);
    expect(subject).toMatchObject({ tier: 1, flagUntil: null });
    expect(subject.counters).toMatchObject({ defaultsTotal: '1', cures: '1', resolutions: '0', lateCycles: '1' });
    // The external owner's only line is T1: it counts under the subject key, and is named on the owner's.
    const owner = await get(app, `/v1/standing/${EXT_OWNER}`, standingSchema);
    expect(owner.counters).toMatchObject({ lines: '0', linkedLines: '1', tabs: '0', settledCycles: '0', lateCycles: '0' });
    expect(subject.history.map((e) => e.kind)).toContain('FlagCleared');
    const ex = await get(app, `/v1/standing/${SUBJECT_TEXT}/explain`, explainSchema);
    expect(ex.generatedBy).toBe('template');
    expect(ex.facts.join(' ')).toContain('Defaults reported: 1 in total, 0 still open; 1 cured by payment.');
    await error(app, '/v1/standing/notakey', 400, 'invalid_request');
    await error(app, `/v1/standing/${'ab'.repeat(32)}`, 404, 'not_found');
    await error(app, `/v1/standing/${'ab'.repeat(32)}/explain`, 404, 'not_found');
  });

  it('accepts review requests and rejects bad ones', async () => {
    const app = createApp(deps({ reviewsPerHour: 2 }));
    const post = (body: string, type = 'application/json'): Promise<Response> =>
      Promise.resolve(app.request('/v1/review', { method: 'POST', headers: { 'content-type': type }, body }));
    const ok = await post(JSON.stringify({ key: SUBJECT_TEXT, reason: 'The default was settled late because of an outage.', contact: 'ops@opentab.example' }));
    expect(ok.status).toBe(202);
    const { reviewId } = reviewAcceptedSchema.parse(await ok.json());
    const stored = await sql.query<{ standing_key: string; contact: string }>('SELECT standing_key, contact FROM reviews WHERE id = $1::uuid', [reviewId]);
    expect(stored).toEqual([{ standing_key: SUBJECT_TEXT, contact: 'ops@opentab.example' }]);
    expect((await post(JSON.stringify({ key: 'bad', reason: 'x' }))).status).toBe(400);
    expect((await post(JSON.stringify({ key: O2, reason: '' }))).status).toBe(400);
    expect((await post(JSON.stringify({ key: O2, reason: 'x', extra: true }))).status).toBe(400);
    expect((await post('{not json')).status).toBe(400);
    expect((await post(JSON.stringify({ key: O2, reason: 'x' }), 'text/plain')).status).toBe(415);
    expect((await post(JSON.stringify({ key: O2, reason: 'x'.repeat(5000) }))).status).toBe(413);
    expect((await post(JSON.stringify({ key: O2, reason: 'second' }))).status).toBe(202);
    const limited = await post(JSON.stringify({ key: O2, reason: 'third' }));
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).not.toBeNull();
  });
});

describe('transactions, metrics, anchors and health', () => {
  it('serves recorded transactions and falls back to a live lookup', async () => {
    const live: TxDetail = {
      hash: 'cd'.repeat(32),
      blockHeight: '5',
      at: '2026-11-19T00:00:00.000Z',
      sender: O2,
      sponsor: null,
      costMicroCcd: '1',
      costEurMicro: null,
      events: [],
      transfers: [],
    };
    const app = createApp(deps({ liveTx: async (h) => (h === live.hash ? live : null) }));
    const settle = await get(app, `/v1/tx/${txHash('settle0')}`, txDetailSchema);
    expect(settle).toMatchObject({ sender: '4Mv2yhiDpfZYvUvmUU8VPtXtXFuc1hPA8ErcLew8t34LFWTPgj', sponsor: SPONSOR, costMicroCcd: '50000', costEurMicro: '25000' });
    expect(settle.events.map((e) => [e.contract, e.kind])).toEqual([
      ['<13064,0>', 'TabSettled'],
      ['<13064,0>', 'CapStepped'],
    ]);
    expect(settle.transfers).toEqual([{ from: '<13064,0>', to: '3Wpy6RiSnkqdFnQxwNQKGa4gxwP7Yy5QsYnnChYzYN3ggHirsE', amountMicroCcd: '3000000' }]);
    expect(await get(app, `/v1/tx/${live.hash}`, txDetailSchema)).toEqual(live);
    await error(app, `/v1/tx/${'ee'.repeat(32)}`, 404, 'not_found');
    await error(app, '/v1/tx/ABC', 400, 'invalid_request');
    await error(createApp(deps()), `/v1/tx/${live.hash}`, 404, 'not_found');
    await error(createApp(deps({ liveTx: async () => Promise.reject(new Error('down')) })), `/v1/tx/${live.hash}`, 503, 'chain_unavailable');
  });

  it('serves metrics, the ledger and anchors', async () => {
    const app = createApp(deps());
    const m = await get(app, '/v1/metrics/summary', metricsSummarySchema);
    expect(m.ours.lines).toBe('1');
    expect(m.external.lines).toBe('1');
    expect(m.ours.paidCallsPerSponsoredTx).toBeNull();
    // CI's part of the by-account metrics and the ratio's source are always served (here: no CI accounts, no source).
    expect(m.ci?.sponsoredTx).toBe('0');
    expect(m.paidCallsSource).toBeNull();
    const l = await get(app, '/v1/metrics/ledger', ledgerSchema);
    expect(l.exact.perCallEurMicro).not.toBeNull();
    // Each line says how many transactions it is computed from, and lists them all (here, under the cap).
    for (const line of [l.exact, l.steadyStateTab, l.firstCycleAllIn]) {
      expect(line.txCount).toBeDefined();
      expect(String(line.txHashes.length)).toBe(line.txCount);
    }
    await sql.query(
      `INSERT INTO anchors (day, root, leaves, as_of_height, status, tx_hash, created_at_ms) VALUES
       ('2026-11-18', $1, 3, 10, 'finalized', $2, 0), ('2026-11-19', $3, 3, 11, 'submitted', $2, 0)`,
      ['11'.repeat(32), '22'.repeat(32), '33'.repeat(32)],
    );
    expect(await get(app, '/v1/anchors', anchorsSchema)).toEqual({
      items: [
        { date: '2026-11-19', root: '33'.repeat(32), txHash: null, asOfHeight: '11', leaves: 3 },
        { date: '2026-11-18', root: '11'.repeat(32), txHash: '22'.repeat(32), asOfHeight: '10', leaves: 3 },
      ],
      anchoring: 'off',
    });
    expect((await get(createApp(deps({ anchoring: true })), '/v1/anchors', anchorsSchema)).anchoring).toBe('on');
  });

  it('reports health from the database and the jobs', async () => {
    expect((await get(createApp(deps()), '/healthz', healthSchema)).status).toBe('ok');
    const halted = createApp(deps({ status: () => ({ follower: { height: 9n, tip: 10n, halted: 'boom' }, cis8004: 'done', cis8: 'done' }) }));
    expect((await get(halted, '/healthz', healthSchema)).status).toBe('degraded');
    const lagging = createApp(deps({ status: () => ({ follower: { height: 1n, tip: 1000n, halted: null }, cis8004: 'done', cis8: 'running' }) }));
    expect(await get(lagging, '/healthz', healthSchema)).toMatchObject({ status: 'degraded', follower: { lag: '999' } });
    const broken: Sql = { ...sql, query: () => Promise.reject(new Error('connection refused')) };
    expect((await get(createApp(deps({ sql: broken })), '/healthz', healthSchema, 503)).status).toBe('down');
  });
});

describe('cross-cutting', () => {
  it('applies the CORS allow-list', async () => {
    const app = createApp(deps());
    const ok = await app.request('/v1/agents', { headers: { origin: 'https://opentab.example' } });
    expect(ok.headers.get('access-control-allow-origin')).toBe('https://opentab.example');
    const other = await app.request('/v1/agents', { headers: { origin: 'https://evil.example' } });
    expect(other.headers.get('access-control-allow-origin')).toBeNull();
    const pre = await app.request('/v1/review', { method: 'OPTIONS', headers: { origin: 'https://opentab.example', 'access-control-request-method': 'POST' } });
    expect(pre.status).toBe(204);
  });

  it('rate limits each client', async () => {
    const app = createApp(deps({ rateLimitPerMinute: 2, trustProxy: true }));
    const as = (ip: string): Promise<Response> => Promise.resolve(app.request('/v1/anchors', { headers: { 'x-forwarded-for': `10.0.0.1, ${ip}` } }));
    expect((await as('1.1.1.1')).status).toBe(200);
    expect((await as('1.1.1.1')).status).toBe(200);
    const third = await as('1.1.1.1');
    expect(third.status).toBe(429);
    expect(apiErrorSchema.parse(await third.json()).error).toBe('rate_limited');
    expect((await as('2.2.2.2')).status).toBe(200);
    expect((await app.request('/healthz')).status).toBe(200);
  });

  it('answers unknown routes and internal errors without leaking details', async () => {
    const app = createApp(deps());
    await error(app, '/v2/nothing', 404, 'not_found');
    const broken: Sql = { ...sql, query: () => Promise.reject(new Error('secret connection string')) };
    const res = await createApp(deps({ sql: broken })).request('/v1/agents');
    expect(res.status).toBe(500);
    expect(await res.text()).not.toContain('secret');
  });
});
