/**
 * The post-deploy check of Railway's edge (scripts/check-edge-keying.ts): an indexer in `railway`
 * mode reached directly believes made-up X-Real-IP values (no edge in front), and behind an edge
 * that sets X-Real-IP itself the streams are one client and the sixth is refused.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkEdgeKeying } from '../scripts/edgeKeying.js';
import type { Sql } from '../src/db/sql.js';
import { createApp } from '../src/http/app.js';
import { EventHub } from '../src/http/sse.js';
import { silentLogger } from '../src/log.js';

let hub: EventHub;
beforeEach(() => {
  hub = new EventHub({ replay: async () => [], heartbeatMs: 60_000, maxPerClient: 5 });
});
afterEach(() => hub.close());

function indexer(): ReturnType<typeof createApp> {
  return createApp({
    sql: {} as Sql,
    hub,
    log: silentLogger,
    team: new Set(),
    metrics: { team: [], sponsors: [], notaryWallet: null, ci: [] },
    paidCalls: () => null,
    status: () => ({ follower: { height: 1n, tip: 1n, halted: null }, cis8004: 'done', cis8: 'done' }),
    bureauModule: () => ({ expected: null, live: null, matches: null, error: null }),
    liveTx: null,
    bureau: '<13064,0>',
    corsOrigins: [],
    proxyMode: 'railway',
    trustProxy: true,
  });
}

describe('checkEdgeKeying', () => {
  it('reports believed when nothing replaces the client’s X-Real-IP', async () => {
    const app = indexer();
    const r = await checkEdgeKeying('https://index.opentab.example/', { fetch: async (url, init) => app.request(url, init) });
    expect(r).toEqual({ verdict: 'believed', statuses: [200, 200, 200, 200, 200, 200] });
    expect(hub.clients).toBe(0);
  });

  it('reports replaced behind an edge that sets X-Real-IP itself', async () => {
    const app = indexer();
    const edge = async (url: string, init: RequestInit): Promise<Response> => {
      const headers = new Headers(init.headers);
      headers.set('x-real-ip', '203.0.113.50');
      headers.set('x-forwarded-for', `${headers.get('x-forwarded-for') ?? ''}, 203.0.113.50`);
      return app.request(url, { ...init, headers });
    };
    const r = await checkEdgeKeying('https://index.opentab.example', { fetch: edge });
    expect(r).toEqual({ verdict: 'replaced', statuses: [200, 200, 200, 200, 200, 429] });
    expect(hub.clients).toBe(0);
  });

  it('reports inconclusive when the requests fail', async () => {
    const r = await checkEdgeKeying('https://index.opentab.example', { streams: 2, fetch: async () => Promise.reject(new TypeError('fetch failed')) });
    expect(r).toEqual({ verdict: 'inconclusive', statuses: [0, 0] });
  });
});
