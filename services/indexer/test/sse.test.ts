import { parseStreamEvent, SseParser } from '@opentab/indexer-client';
import { afterEach, describe, expect, it } from 'vitest';
import type { StreamItem } from '../src/db/rows.js';
import { createApp } from '../src/http/app.js';
import { replayEvents } from '../src/http/queries.js';
import { EventHub } from '../src/http/sse.js';
import { silentLogger } from '../src/log.js';
import { SPONSOR, TEAM } from './helpers/builders.js';
import { newDb } from './helpers/db.js';
import { buildWorld, followAll, worldFollower } from './helpers/world.js';

const item = (id: number): StreamItem => ({
  id: String(id),
  event: 'bureau',
  data: { kind: 'TabClosed', txHash: 'ab'.repeat(32), blockHeight: '1', at: '2026-11-19T00:00:00.000Z', data: { tabId: String(id) } },
});

/** Reads a stream until `done(text)` holds or the time runs out. */
async function readUntil(res: Response, done: (text: string) => boolean, ms = 2_000): Promise<{ text: string; reader: ReadableStreamDefaultReader<Uint8Array> }> {
  const reader = (res.body as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder();
  let text = '';
  const deadline = Date.now() + ms;
  while (!done(text) && Date.now() < deadline) {
    const r = await Promise.race([reader.read(), new Promise<null>((resolve) => setTimeout(() => resolve(null), 50))]);
    if (r === null) continue;
    if (r.done) break;
    text += decoder.decode(r.value, { stream: true });
  }
  return { text, reader };
}

const hubs: EventHub[] = [];
const newHub = (o: Partial<ConstructorParameters<typeof EventHub>[0]> = {}): EventHub => {
  const h = new EventHub({ replay: async () => [], heartbeatMs: 60_000, ...o });
  hubs.push(h);
  return h;
};
afterEach(() => {
  for (const h of hubs.splice(0)) h.close();
});

describe('EventHub', () => {
  it('streams published events in the SSE format the client parses', async () => {
    const hub = newHub();
    const res = hub.connect(null);
    if (res === null) throw new Error('hub full');
    expect(res.headers.get('content-type')).toBe('text/event-stream; charset=utf-8');
    hub.publish([item(1), item(2)]);
    const { text } = await readUntil(res, (t) => t.includes('id: 2'));
    expect(text.startsWith('retry: 3000\n\n')).toBe(true);
    const parsed = new SseParser().push(text).map(parseStreamEvent);
    expect(parsed.map((e) => e?.id)).toEqual(['1', '2']);
    expect(parsed[0]).toMatchObject({ type: 'bureau', data: { kind: 'TabClosed' } });
    expect(hub.clients).toBe(1);
  });

  it('replays after Last-Event-ID, then continues live without duplicates', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const hub = newHub({
      replay: async (after) => {
        await gate;
        return [item(Number(after) + 1), item(Number(after) + 2)];
      },
    });
    const res = hub.connect(5n);
    if (res === null) throw new Error('hub full');
    // Published while the replay is still running: 7 duplicates the replay, 8 is new.
    hub.publish([item(7), item(8)]);
    release();
    const { text } = await readUntil(res, (t) => t.includes('id: 8'));
    expect(new SseParser().push(text).map((e) => e.id)).toEqual(['6', '7', '8']);
  });

  it('sends resync when the replay is too long or fails', async () => {
    const long = newHub({ replayLimit: 2, replay: async () => [item(1), item(2), item(3)] });
    const r1 = long.connect(0n);
    expect((await readUntil(r1 as Response, (t) => t.includes('resync'))).text).toContain('event: resync');
    const broken = newHub({ replay: async () => Promise.reject(new Error('db down')) });
    const r2 = broken.connect(0n);
    expect((await readUntil(r2 as Response, (t) => t.includes('resync'))).text).toContain('replay unavailable');
  });

  it('replays more events than the buffer holds as the client reads, up to replayLimit (API.md: 1 000)', async () => {
    const all = Array.from({ length: 1_000 }, (_, i) => item(i + 1));
    const hub = newHub({ bufferSize: 256, replay: async (after, limit) => all.filter((e) => BigInt(e.id) > after).slice(0, limit) });
    const res = hub.connect(0n);
    if (res === null) throw new Error('hub full');
    // Published while the replay is written: delivered after it, once.
    hub.publish([item(1_000), item(1_001)]);
    const { text, reader } = await readUntil(res, (t) => t.includes('id: 1001\n'), 5_000);
    const ids = new SseParser().push(text).map((e) => e.id);
    expect(ids).toHaveLength(1_001);
    expect(ids.at(0)).toBe('1');
    expect(ids.at(-1)).toBe('1001');
    expect(text).not.toContain('resync');
    // Live from here: a new event arrives at once.
    hub.publish([item(1_002)]);
    const r = await reader.read();
    expect(new TextDecoder().decode(r.value)).toContain('id: 1002\n');
    expect(hub.clients).toBe(1);
  });

  it('limits the streams one client may hold', async () => {
    const hub = newHub({ maxPerClient: 2 });
    const a = hub.connect(null, '203.0.113.7');
    hub.connect(null, '203.0.113.7');
    expect(hub.atClientLimit('203.0.113.7')).toBe(true);
    expect(hub.connect(null, '203.0.113.7')).toBeNull();
    expect(hub.connect(null, '198.51.100.1')).not.toBeNull();
    await a?.body?.cancel();
    expect(hub.atClientLimit('203.0.113.7')).toBe(false);
    expect(hub.connect(null, '203.0.113.7')).not.toBeNull();
  });

  it('disconnects a client that falls behind its bounded buffer', async () => {
    const hub = newHub({ bufferSize: 4 });
    const res = hub.connect(null);
    if (res === null) throw new Error('hub full');
    hub.publish(Array.from({ length: 20 }, (_, i) => item(i + 1)));
    expect(hub.clients).toBe(0);
    const { text } = await readUntil(res, () => false, 300);
    expect(text).toContain('event: resync');
    expect(text).not.toContain('id: 20');
  });

  it('refuses clients beyond the limit and drops cancelled ones', async () => {
    const hub = newHub({ maxClients: 1 });
    const res = hub.connect(null);
    expect(hub.connect(null)).toBeNull();
    await res?.body?.cancel();
    expect(hub.clients).toBe(0);
    expect(hub.connect(null)).not.toBeNull();
  });

  it('sends heartbeats', async () => {
    const hub = newHub({ heartbeatMs: 20 });
    const res = hub.connect(null);
    expect((await readUntil(res as Response, (t) => t.includes(': heartbeat'))).text).toContain(': heartbeat');
  });
});

describe('GET /v1/events', () => {
  it('replays stored events by numeric id and validates Last-Event-ID', async () => {
    const { sql, close } = await newDb();
    await followAll(await worldFollower(sql, buildWorld()));
    const ids = (await replayEvents(sql, 0n, 1_000)).map((i) => BigInt(i.id));
    expect(ids.length).toBeGreaterThan(12);
    expect(ids).toEqual([...ids].sort((a, b) => (a < b ? -1 : 1)));
    const hub = newHub({ replay: (a, l) => replayEvents(sql, a, l), maxClients: 1 });
    const app = createApp({
      sql,
      hub,
      log: silentLogger,
      team: new Set(TEAM),
      metrics: { team: TEAM, sponsors: [SPONSOR], notaryWallet: null, ci: [] },
      paidCalls: () => null,
      status: () => ({ follower: { height: null, tip: null, halted: null }, cis8004: 'done', cis8: 'done' }),
      bureauModule: () => ({ expected: null, live: null, matches: null, error: null }),
      liveTx: null,
      bureau: '<13064,0>',
      corsOrigins: [],
      trustProxy: false,
    });
    const after = ids[9] as bigint;
    const res = await app.request('/v1/events', { headers: { 'last-event-id': after.toString() } });
    expect(res.status).toBe(200);
    const last = ids.at(-1) as bigint;
    const { text, reader } = await readUntil(res, (t) => t.includes(`id: ${last}\n`));
    const got = new SseParser().push(text).map((e) => BigInt(e.id as string));
    expect(got).toEqual(ids.filter((i) => i > after));
    expect((await app.request('/v1/events?lastEventId=abc')).status).toBe(400);
    expect((await app.request('/v1/events')).status).toBe(503);
    await reader.cancel();
    await close();
  });
});
