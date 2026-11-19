import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getKv, KV } from '../src/db/kv.js';
import type { Sql } from '../src/db/sql.js';
import { HostedIndexerClient, HostedIndexerError, type HostedIndexerPort } from '../src/hosted/indexerApi.js';
import { Cis8004Bootstrap, hostedEventToNew } from '../src/ingest/bootstrap.js';
import { silentLogger } from '../src/log.js';
import { newDb } from './helpers/db.js';
import { HOSTED } from './helpers/fixtures.js';

let sql: Sql;
let close: () => Promise<void>;
beforeEach(async () => ({ sql, close } = await newDb()));
afterEach(async () => close());

type Hist = { events: { block_height: number; payload: { raw_hex: string }; event_name: string; event_tag: number; token_id: number }[] };
const history = (token: string): Hist => structuredClone(HOSTED.history[token]) as Hist;

/** A fetch serving the recorded hosted indexer, with overrides. */
function hostedFetch(over: Record<string, () => Response> = {}, seen: string[] = []) {
  return async (url: string): Promise<Response> => {
    const path = new URL(url).pathname;
    seen.push(url);
    if (over[path] !== undefined) return over[path]();
    if (path === '/status') return Response.json(HOSTED.status);
    if (path === '/agents') {
      return Response.json({
        network: 'testnet',
        count: 3,
        total: 3,
        agents: ['48', '882', '1004'].map((t) => ({ network: 'testnet', token_id: Number(t), last_event_block: 1 })),
      });
    }
    const m = /^\/agents\/(\d+)\/history$/.exec(path);
    if (m !== null) return Response.json(HOSTED.history[m[1] as string] ?? { network: 'testnet', count: 0, events: [] });
    return new Response('nope', { status: 404 });
  };
}

const client = (fetch: (url: string) => Promise<Response>): HostedIndexerClient =>
  new HostedIndexerClient({ baseUrl: 'https://hosted.example', fetch, sleep: async () => {}, backoffMs: 1 });

describe('HostedIndexerClient', () => {
  it('reads the testnet sync height, agent pages and histories, always naming testnet', async () => {
    const seen: string[] = [];
    const c = client(hostedFetch({}, seen));
    expect(await c.syncHeight()).toBeGreaterThan(51_000_000n);
    expect((await c.agentPage(0, 500)).agents.map((a) => a.token)).toEqual([48n, 882n, 1004n]);
    const h = await c.history(1004n);
    expect(h.map((e) => e.eventName)).toEqual(['Mint', 'Registered', 'AgentWalletSet', 'URIUpdated', 'URIUpdated']);
    expect(h[1]?.at).toBe(Date.parse('2026-11-04T23:40:17.188+00:00'));
    expect(seen.filter((u) => u.includes('/agents')).every((u) => u.includes('network=testnet'))).toBe(true);
  });

  it('honours Retry-After on 429 and 503, then gives up', async () => {
    const sleeps: number[] = [];
    let n = 0;
    const c = new HostedIndexerClient({
      baseUrl: 'https://hosted.example',
      maxRetries: 2,
      sleep: async (ms) => void sleeps.push(ms),
      fetch: async () => (n++ < 2 ? new Response('', { status: 429, headers: { 'retry-after': '3' } }) : Response.json(HOSTED.status)),
    });
    expect(await c.syncHeight()).toBeGreaterThan(0n);
    expect(sleeps).toEqual([3000, 3000]);
    const stuck = new HostedIndexerClient({ baseUrl: 'https://hosted.example', maxRetries: 1, sleep: async () => {}, fetch: async () => new Response('', { status: 503 }) });
    await expect(stuck.syncHeight()).rejects.toThrow(HostedIndexerError);
  });

  it('rejects other networks, malformed rows, oversized bodies and plain http', async () => {
    const wrong = client(async () => Response.json({ network: 'mainnet', total: 0, agents: [] }));
    await expect(wrong.agentPage(0, 10)).rejects.toThrow();
    const bad = history('1004');
    (bad.events[0] as { block_hash?: string }).block_hash = 'nothex';
    await expect(client(async () => Response.json(bad)).history(1004n)).rejects.toThrow();
    const big = new HostedIndexerClient({ baseUrl: 'https://hosted.example', maxBytes: 100, fetch: async () => Response.json(HOSTED.history['1004']) });
    await expect(big.history(1004n)).rejects.toThrow(/too large|larger than/);
    await expect(client(async () => new Response('{', { status: 200 })).syncHeight()).rejects.toThrow(/invalid JSON/);
    await expect(client(async () => new Response('x', { status: 500 })).syncHeight()).rejects.toThrow(/HTTP 500/);
    expect(() => new HostedIndexerClient({ baseUrl: 'http://hosted.example' })).toThrow();
  });
});

describe('hostedEventToNew', () => {
  it('checks each raw event against its row', async () => {
    const events = await client(hostedFetch()).history(882n);
    expect(events.map((e) => hostedEventToNew(e).kind)).toEqual(['Mint', 'Registered', 'AgentWalletSet', 'URIUpdated']);
    const first = events[1];
    if (first === undefined) throw new Error('no event');
    expect(() => hostedEventToNew({ ...first, eventTag: 241 })).toThrow(/tag/);
    expect(() => hostedEventToNew({ ...first, eventName: 'Revoked' })).toThrow(/name/);
    expect(() => hostedEventToNew({ ...first, tokenId: 5n })).toThrow(/token/);
    expect(() => hostedEventToNew({ ...first, rawHex: `${first.rawHex}00` })).toThrow();
  });
});

describe('Cis8004Bootstrap', () => {
  const followStart = 50_981_655n;

  it('stores the cut-over first, then ingests every agent up to it', async () => {
    const hosted = client(hostedFetch());
    const b = new Cis8004Bootstrap({ sql, hosted, log: silentLogger, followStart }, { concurrency: 2 });
    const cutover = await b.cutover();
    expect(JSON.parse((await getKv(sql, KV.cis8004Bootstrap)) ?? '')).toEqual({ status: 'pending', cutover: cutover.toString() });
    await b.run();
    expect(b.status()).toBe('done');
    const agents = await sql.query<{ token: string; status: string; uri: string | null; agent_wallet: string | null }>(
      'SELECT token::text AS token, status, uri, agent_wallet FROM agents ORDER BY agents.token',
    );
    expect(agents.map((a) => [a.token, a.status])).toEqual([
      ['48', 'Revoked'],
      ['882', 'Active'],
      ['1004', 'Active'],
    ]);
    expect(agents.find((a) => a.token === '1004')?.uri).toBe('https://api.sabokun.my.id/agenttrust/.well-known/agent-card.json');
    expect(agents.find((a) => a.token === '48')?.agent_wallet).toBeNull();
    // Hosted rows carry no tx index.
    expect(await sql.query("SELECT 1 FROM events WHERE origin = 'hosted' AND tx_index IS NOT NULL")).toEqual([]);
  });

  it('leaves events above the cut-over to the follower', async () => {
    const status = structuredClone(HOSTED.status) as { networks: { testnet: { sync_height: number } } };
    status.networks.testnet.sync_height = 50_390_000;
    const b = new Cis8004Bootstrap({ sql, hosted: client(hostedFetch({ '/status': () => Response.json(status) })), log: silentLogger, followStart });
    await b.run();
    const uri = await sql.query<{ uri: string }>('SELECT uri FROM agents WHERE token = 1004');
    // Only the registration (block 50388609) is at or below the cut-over, not the URI updates.
    expect(uri[0]?.uri).toBe('https://agenttrust.sabolabs.dev/.well-known/agent-card.json');
  });

  it('rejects an agent whose hosted history does not decode and resumes without redoing others', async () => {
    const tampered = history('882');
    (tampered.events[1] as { event_name: string }).event_name = 'URIUpdated';
    let historyCalls = 0;
    const fetch = hostedFetch({ '/agents/882/history': () => Response.json(tampered) });
    const counting = async (url: string): Promise<Response> => {
      if (url.includes('/history')) historyCalls += 1;
      return fetch(url);
    };
    const b = new Cis8004Bootstrap({ sql, hosted: client(counting), log: silentLogger, followStart });
    await b.run();
    expect(b.status()).toBe('done (1 rejected)');
    expect((await sql.query<{ token: string }>('SELECT token::text AS token FROM agents ORDER BY agents.token')).map((r) => r.token)).toEqual(['48', '1004']);
    expect(historyCalls).toBe(3);
    // A second process sees the stored progress and the done flag: nothing is fetched again.
    const again = new Cis8004Bootstrap({ sql, hosted: client(counting), log: silentLogger, followStart });
    await again.run();
    expect(historyCalls).toBe(3);
    expect(again.status()).toBe('done');
  });

  it('resumes an interrupted run from per-agent progress', async () => {
    const abort = new AbortController();
    let calls = 0;
    const fetch = hostedFetch();
    const hosted: HostedIndexerPort = client(async (url) => {
      if (url.includes('/history')) {
        calls += 1;
        if (calls === 1) abort.abort();
      }
      return fetch(url);
    });
    const b = new Cis8004Bootstrap({ sql, hosted, log: silentLogger, followStart }, { concurrency: 1 });
    await b.run(abort.signal);
    expect(b.status()).toBe('pending');
    expect((await sql.query('SELECT token FROM bootstrap_agents')).length).toBe(1);
    await new Cis8004Bootstrap({ sql, hosted, log: silentLogger, followStart }).run();
    expect(calls).toBe(3);
    expect((await sql.query('SELECT token FROM agents')).length).toBe(3);
  });

  it('without a hosted indexer, cuts over just before the follower', async () => {
    const b = new Cis8004Bootstrap({ sql, hosted: null, log: silentLogger, followStart });
    expect(await b.cutover()).toBe(followStart - 1n);
    await b.run();
    expect(b.status()).toBe('disabled');
  });

  it('reports a failed run', async () => {
    const b = new Cis8004Bootstrap({ sql, hosted: client(hostedFetch({ '/agents': () => new Response('x', { status: 500 }) })), log: silentLogger, followStart });
    await expect(b.run()).rejects.toThrow();
    expect(b.status()).toMatch(/^failed: /);
  });
});
