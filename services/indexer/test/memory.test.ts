/**
 * Memory while catching up. The stop signal lives as long as the process; anything that adds an
 * `abort` listener to it per block and never removes it keeps that block's objects reachable. The
 * web-sdk's gRPC transport (@protobuf-ts/grpc-transport 2.11) adds one listener per server stream to
 * the signal it is given and never removes it, so the chain adapter must hand it a signal of its own
 * per stream. LOCAL measurement before and after: README, "Memory while catching up".
 */
import { getEventListeners } from 'node:events';
import { BlockHash, type BlockItemSummary } from '@concordium/web-sdk';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BureauReader } from '../src/bureau/reader.js';
import { GrpcChain, type IndexerGrpcClient } from '../src/chain/grpc.js';
import { Backoff, RetryingChain } from '../src/chain/retry.js';
import { KV, setKv } from '../src/db/kv.js';
import type { Sql } from '../src/db/sql.js';
import { Follower } from '../src/ingest/follower.js';
import { silentLogger } from '../src/log.js';
import { abortableSleep } from '../src/util/sleep.js';
import { WATCHED } from './helpers/chain.js';
import { newDb } from './helpers/db.js';

let sql: Sql;
let close: () => Promise<void>;
beforeEach(async () => ({ sql, close } = await newDb()));
afterEach(async () => close());

const listeners = (s: AbortSignal): number => getEventListeners(s, 'abort').length;

/**
 * A node client whose block stream behaves like @protobuf-ts/grpc-transport's: it adds an `abort`
 * listener (cancelling the call) to the signal it is given and never removes it.
 */
function transportLikeClient(tip: bigint): IndexerGrpcClient & { cancelled: number } {
  const state = { cancelled: 0 };
  const client = {
    getConsensusStatus: async () => ({ lastFinalizedBlockHeight: tip }),
    getBlocksAtHeight: async (h: bigint) => [BlockHash.fromHexString(h.toString(16).padStart(64, '0'))],
    getAncestors: (n: bigint, from: BlockHash.Type, signal?: AbortSignal) => {
      const call = { cancel: () => void (state.cancelled += 1) };
      signal?.addEventListener('abort', () => call.cancel());
      const top = BigInt(`0x${BlockHash.toHexString(from)}`);
      return (async function* () {
        for (let h = top; h > top - n; h--) yield BlockHash.fromHexString(h.toString(16).padStart(64, '0'));
      })();
    },
    getBlockInfo: async () => ({ finalized: true, blockHeight: 0n, blockSlotTime: new Date(0) }),
    getBlockTransactionEvents: (_hash: unknown, signal?: AbortSignal) => {
      // A call object the listener keeps alive, like the transport's grpc-js call.
      const call = { buffer: new Uint8Array(4_096), cancel: () => void (state.cancelled += 1) };
      signal?.addEventListener('abort', () => call.cancel());
      return (async function* (): AsyncGenerator<BlockItemSummary> {
        // An empty block: most testnet blocks hold no transaction.
      })();
    },
    getBlockChainParameters: async () => ({ microGTUPerEuro: { numerator: 1n, denominator: 1n } }),
    invokeContract: async () => {
      throw new Error('not used');
    },
    getBlockItemStatus: async () => {
      throw new Error('not used');
    },
    getInstanceInfo: async () => {
      throw new Error('not used');
    },
  };
  return Object.assign(client as unknown as IndexerGrpcClient, {
    get cancelled() {
      return state.cancelled;
    },
  });
}

describe('no per-block listener on the stop signal', () => {
  it('GrpcChain.blockItems hands each stream a signal of its own and removes its link to the stop signal', async () => {
    const stop = new AbortController();
    const chain = new GrpcChain(transportLikeClient(1_000n), { signal: stop.signal });
    for (let i = 0; i < 200; i++) await chain.blockItems('cd'.repeat(32));
    expect(listeners(stop.signal)).toBe(0);
  });

  it('a stop still cancels a stream in flight', async () => {
    const stop = new AbortController();
    let cancelled = 0;
    const client = {
      getBlockTransactionEvents: (_hash: unknown, signal?: AbortSignal) => {
        signal?.addEventListener('abort', () => void (cancelled += 1));
        return (async function* (): AsyncGenerator<BlockItemSummary> {
          // Like the node's stream of a block: it answers nothing until the call is cancelled.
          await new Promise<void>((_r, reject) => signal?.addEventListener('abort', () => reject(Object.assign(new Error('cancelled'), { code: 'CANCELLED' })), { once: true }));
        })();
      },
    } as unknown as IndexerGrpcClient;
    const items = new GrpcChain(client, { signal: stop.signal }).blockItems('cd'.repeat(32)).catch((e: unknown) => e);
    await new Promise((r) => setTimeout(r, 5));
    expect(listeners(stop.signal)).toBe(1);
    stop.abort();
    expect(await items).toMatchObject({ code: 'CANCELLED' });
    expect(cancelled).toBe(1);
  });

  it('abortableSleep removes its listener when the time is up', async () => {
    const stop = new AbortController();
    for (let i = 0; i < 100; i++) await abortableSleep(0, stop.signal);
    expect(listeners(stop.signal)).toBe(0);
    const pending = abortableSleep(60_000, stop.signal);
    expect(listeners(stop.signal)).toBe(1);
    stop.abort();
    await pending;
    expect(listeners(stop.signal)).toBe(0);
  });

  it('a follower catching up 500 blocks leaves the stop signal as it found it', async () => {
    const stop = new AbortController();
    const backoff = new Backoff({ signal: stop.signal });
    const chain = new RetryingChain(new GrpcChain(transportLikeClient(500n), { signal: stop.signal }), backoff);
    await setKv(sql, KV.followHeight, '0');
    const relevance = { watched: WATCHED, sponsors: new Set<string>(), team: new Set<string>(), include: () => true };
    const f = new Follower({ sql, chain, reader: new BureauReader(chain, WATCHED.bureau), relevance, log: silentLogger, publish: () => {} }, { concurrency: 4, window: 64 });
    while ((await f.runOnce(stop.signal)) > 0) {
      // catch up
    }
    expect(f.status().height).toBe(500n);
    expect(listeners(stop.signal)).toBe(0);
  });
});
