/**
 * Live transaction lookups are public, so they have a budget of their own: reads one at a time
 * through their own lane at a set rate, a cap on lookups running or waiting, a share of them per
 * client (with a budget of node reads; answers from memory are free), a short memory of hashes the
 * node does not know, and one read for concurrent lookups of one hash.
 */
import { describe, expect, it } from 'vitest';
import { LiveTxBusyError, type LiveTxChain, liveTxChain, LiveTxLimitError, liveTxLookup } from '../src/http/liveTx.js';
import { txHash, WATCHED } from './helpers/chain.js';
import { buildWorld } from './helpers/world.js';

/** A chain that knows no transaction and counts its reads; `gate` holds every read until released. */
function unknownChain(): { chain: LiveTxChain; reads: () => number; release: () => void } {
  let n = 0;
  let open!: () => void;
  const gate = new Promise<void>((r) => (open = r));
  const chain: LiveTxChain = {
    finalizedTxBlock: async () => {
      n += 1;
      await gate;
      return null;
    },
    blockItems: async () => [],
    blockInfo: async () => Promise.reject(new Error('unused')),
    rates: async () => Promise.reject(new Error('unused')),
  };
  return { chain, reads: () => n, release: () => open() };
}

describe('liveTxLookup', () => {
  it('still decodes a finalized transaction the indexer did not record', async () => {
    const w = buildWorld();
    const lookup = liveTxLookup(w.chain, WATCHED);
    const tx = await lookup(txHash('settle0'));
    expect(tx?.events.map((e) => e.kind)).toEqual(['TabSettled', 'CapStepped']);
    // Cached: a second lookup reads nothing.
    const before = w.chain.calls.length;
    expect(await lookup(txHash('settle0'))).toEqual(tx);
    expect(w.chain.calls.length).toBe(before);
  });

  it('remembers a hash the node does not know for missTtlMs, then asks again', async () => {
    let t = 0;
    const u = unknownChain();
    u.release();
    const lookup = liveTxLookup(u.chain, WATCHED, { missTtlMs: 60_000, now: () => t });
    expect(await lookup('ab'.repeat(32))).toBeNull();
    expect(await lookup('ab'.repeat(32))).toBeNull();
    t = 59_999;
    expect(await lookup('ab'.repeat(32))).toBeNull();
    expect(u.reads()).toBe(1);
    t = 60_000;
    expect(await lookup('ab'.repeat(32))).toBeNull();
    expect(u.reads()).toBe(2);
  });

  it('finds a transaction that was not finalized yet within seconds: the miss is remembered for 10 s by default', async () => {
    let t = 0;
    const w = buildWorld();
    let finalized = false;
    const chain: LiveTxChain = {
      finalizedTxBlock: async (h) => (finalized ? w.chain.finalizedTxBlock(h) : null),
      blockItems: (b) => w.chain.blockItems(b),
      blockInfo: (b) => w.chain.blockInfo(b),
      rates: (b) => w.chain.rates(b),
    };
    const lookup = liveTxLookup(chain, WATCHED, { now: () => t });
    expect(await lookup(txHash('settle0'), 'c1')).toBeNull();
    finalized = true;
    t = 9_999;
    expect(await lookup(txHash('settle0'), 'c1')).toBeNull();
    t = 10_000;
    expect((await lookup(txHash('settle0'), 'c1'))?.hash).toBe(txHash('settle0'));
  });

  it('charges a client only for the node reads it starts', async () => {
    const u = unknownChain();
    u.release();
    const lookup = liveTxLookup(u.chain, WATCHED, { perClientPerMinute: 2, now: () => 0 });
    expect(await lookup('a1'.repeat(32), 'c1')).toBeNull();
    // Answered from memory: free.
    for (let i = 0; i < 5; i++) expect(await lookup('a1'.repeat(32), 'c1')).toBeNull();
    expect(await lookup('b2'.repeat(32), 'c1')).toBeNull();
    const refused = lookup('c3'.repeat(32), 'c1');
    await expect(refused).rejects.toBeInstanceOf(LiveTxLimitError);
    await expect(refused).rejects.toMatchObject({ retryAfterMs: 60_000 });
    // Another client has its own budget, and a lookup without a client is not charged.
    expect(await lookup('c3'.repeat(32), 'c2')).toBeNull();
    expect(await lookup('d4'.repeat(32))).toBeNull();
    expect(u.reads()).toBe(4);
  });

  it('lets one client read at most maxPerClient at once; its further lookups wait their turn, then are refused', async () => {
    const u = unknownChain();
    const lookup = liveTxLookup(u.chain, WATCHED, { maxPending: 4, maxPerClient: 2, maxQueuedPerClient: 2 });
    const hash = (n: number): string => n.toString(16).padStart(64, '0');
    const mine = [1, 2, 3, 4].map((n) => lookup(hash(n), 'c1'));
    await expect(lookup(hash(5), 'c1')).rejects.toBeInstanceOf(LiveTxLimitError);
    // Two places in the lane are still free for everyone else.
    const others = [lookup(hash(6), 'c2'), lookup(hash(7), 'c3')];
    await Promise.resolve();
    expect(u.reads()).toBe(4);
    u.release();
    expect(await Promise.all([...mine, ...others])).toEqual([null, null, null, null, null, null]);
    expect(u.reads()).toBe(6);
    // A waiting lookup of a hash another lookup has since answered reads nothing.
    const again = await Promise.all([lookup(hash(8), 'c1'), lookup(hash(9), 'c1'), lookup(hash(1), 'c1')]);
    expect(again).toEqual([null, null, null]);
    expect(u.reads()).toBe(8);
  });

  it('shares one read among concurrent lookups of a hash, and refuses beyond maxPending', async () => {
    const u = unknownChain();
    const lookup = liveTxLookup(u.chain, WATCHED, { maxPending: 2 });
    const a1 = lookup('a1'.repeat(32));
    const a2 = lookup('a1'.repeat(32));
    const b = lookup('b2'.repeat(32));
    await expect(lookup('c3'.repeat(32))).rejects.toBeInstanceOf(LiveTxBusyError);
    u.release();
    expect(await Promise.all([a1, a2, b])).toEqual([null, null, null]);
    expect(u.reads()).toBe(2);
    // Room again once they finished.
    expect(await lookup('c3'.repeat(32))).toBeNull();
  });
});

describe('liveTxChain', () => {
  it('starts its reads one at a time, at most readsPerSecond a second', async () => {
    let t = 0;
    const starts: number[] = [];
    let running = 0;
    let most = 0;
    const read = async (): Promise<null> => {
      starts.push(t);
      running += 1;
      most = Math.max(most, running);
      await Promise.resolve();
      running -= 1;
      return null;
    };
    const inner: LiveTxChain = { finalizedTxBlock: read, blockItems: async () => [], blockInfo: async () => Promise.reject(new Error('unused')), rates: async () => Promise.reject(new Error('unused')) };
    const lane = liveTxChain(inner, {
      readsPerSecond: 2,
      now: () => t,
      sleep: async (ms) => {
        t += ms;
      },
    });
    await Promise.all(Array.from({ length: 5 }, (_, i) => lane.finalizedTxBlock(String(i))));
    expect(starts).toEqual([0, 500, 1_000, 1_500, 2_000]);
    expect(most).toBe(1);
    expect(() => liveTxChain(inner, { readsPerSecond: 0 })).toThrow(RangeError);
  });

  it('keeps going after a failed read', async () => {
    let calls = 0;
    const inner: LiveTxChain = {
      finalizedTxBlock: async () => {
        calls += 1;
        if (calls === 1) throw new Error('node down');
        return null;
      },
      blockItems: async () => [],
      blockInfo: async () => Promise.reject(new Error('unused')),
      rates: async () => Promise.reject(new Error('unused')),
    };
    const lane = liveTxChain(inner, { readsPerSecond: 50, sleep: async () => {} });
    await expect(lane.finalizedTxBlock('x')).rejects.toThrow('node down');
    expect(await lane.finalizedTxBlock('y')).toBeNull();
  });
});
