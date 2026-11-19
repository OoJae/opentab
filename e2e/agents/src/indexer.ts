/**
 * A standing API (services/indexer/API.md) over the subjects and the fake bureau, TEST ONLY. It
 * answers the routes Scout and Meter read, in the contract's shapes; the real IndexerClient
 * validates every answer, so a shape drift fails the run.
 */
import { accountAddressFromBase58, accountAddressToBase58, isAccountAddress, isFlagged, toHex } from '@opentab/codec';
import type { FakeBureau } from '@opentab/e2e-local';
import { IndexerClient, type SellerViewJson, type Standing } from '@opentab/indexer-client';
import { Hono } from 'hono';
import type { Subject } from './population.js';

const iso = (ms: bigint | number): string => new Date(Number(ms)).toISOString();

function notFound(what: string): Response {
  return Response.json({ error: 'not_found', message: `no such ${what}` }, { status: 404 });
}

/** The routes, over `subjects` (agents) and `bureau` (sellers and owner standing). */
export function indexerApp(subjects: () => readonly Subject[], bureau: FakeBureau, now: () => number): Hono {
  const app = new Hono();
  const find = (token: string): Subject | undefined => subjects().find((s) => s.token.toString() === token);

  app.get('/v1/agents', (c) => {
    const status = c.req.query('status');
    const owner = c.req.query('owner');
    const limit = Math.min(Number(c.req.query('limit') ?? '100'), 500);
    const start = Number(c.req.query('cursor') ?? '0');
    const items = subjects()
      .map((s) => s.summary)
      .filter((a) => (status === undefined || a.status === status) && (owner === undefined || a.owner === owner));
    return c.json({ items: items.slice(start, start + limit), next: start + limit < items.length ? String(start + limit) : null });
  });
  app.get('/v1/agents/:token', (c) => {
    const s = find(c.req.param('token'));
    return s === undefined ? notFound('agent') : c.json(s.detail);
  });
  app.get('/v1/agents/:token/wallet-history', (c) => {
    const s = find(c.req.param('token'));
    return s === undefined ? notFound('agent') : c.json(s.walletHistory);
  });
  app.get('/v1/cis8/keys', (c) => c.json({ items: [], next: null }));
  app.get('/v1/cis8/keys/:namespace/:keyId', () => notFound('external key'));

  app.get('/v1/bureau/sellers/:token', (c) => {
    const token = BigInt(c.req.param('token'));
    const v = bureau.sellerOf(token);
    if (v === null) return notFound('seller');
    const view: SellerViewJson = {
      token: token.toString(),
      owner: accountAddressToBase58(v.owner),
      wallet: accountAddressToBase58(v.wallet),
      idp: v.idp,
      createdAt: iso(v.createdAt),
      sessionKey: { namespace: v.sessionKey.namespace, keyType: v.sessionKey.keyType, publicKey: toHex(v.sessionKey.publicKey) },
      policy: {
        maxTabLimit: v.policy.maxTabLimit.toString(),
        minBuyerTier: v.policy.minBuyerTier,
        minBuyerK: v.policy.minBuyerK,
        minCycleMs: v.policy.minCycleMs.toString(),
        maxCycleMs: v.policy.maxCycleMs.toString(),
        maxNewTabsPerDay: v.policy.maxNewTabsPerDay.toString(),
        priceScheduleHash: toHex(v.policy.priceScheduleHash),
        admitBadgeInvalid: v.policy.admitBadgeInvalid,
      },
      registeredAt: iso(v.registeredAt),
      day: v.day.toString(),
      tabsToday: v.tabsToday.toString(),
    };
    return c.json({ view, events: [] });
  });

  // T0 standing by owner account; an owner with no record is a 404, as the indexer answers.
  app.get('/v1/standing/:key', (c) => {
    const key = c.req.param('key');
    if (!isAccountAddress(key)) return notFound('standing key');
    const s = bureau.standingOf({ kind: 'account', account: accountAddressFromBase58(key) });
    if (s.openDefaults === 0 && s.defaultsTotal === 0 && s.onTimeCycles === 0 && s.k === 0) return notFound('standing key');
    const standing: Standing = {
      key,
      tier: 0,
      k: s.k,
      openLimits: s.openLimits.toString(),
      flagUntil: isFlagged(s, BigInt(now())) ? iso(s.flagUntil) : null,
      counters: { openDefaults: String(s.openDefaults), defaultsTotal: String(s.defaultsTotal), onTimeCycles: String(s.onTimeCycles) },
      history: [],
    };
    return c.json(standing);
  });
  return app;
}

/** The real IndexerClient over the in-process app. */
export function indexerClient(app: Hono): IndexerClient {
  return new IndexerClient({ baseUrl: 'https://index.opentab.example', fetch: async (input, init) => app.fetch(new Request(input, init)) });
}
