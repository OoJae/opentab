import { BlockHash } from '@concordium/web-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.js';
import type { Logger } from '../src/log.js';
import { type IndexerNodeClient, startIndexer } from '../src/server.js';
import { shutdown } from '../src/shutdown.js';
import { blockHash, fakeAncestors } from './helpers/chain.js';
import { newDb } from './helpers/db.js';

/**
 * A node in a slow spell: the follower's block streams stay open until the call is cancelled, and
 * every unary read (views, block info, the CIS-8 backfill) never answers.
 */
function slowNode(): { client: IndexerNodeClient; streams: (AbortSignal | undefined)[] } {
  const never = (): Promise<never> => new Promise<never>(() => undefined);
  const streams: (AbortSignal | undefined)[] = [];
  const client = {
    getConsensusStatus: async () => ({ lastFinalizedBlockHeight: 5_000n }),
    getBlocksAtHeight: async (h: bigint) => [BlockHash.fromHexString(blockHash(h))],
    getAncestors: (n: bigint, from: BlockHash.Type) =>
      (async function* () {
        for (const h of fakeAncestors(n, BlockHash.toHexString(from))) yield BlockHash.fromHexString(h);
      })(),
    getBlockTransactionEvents: (_hash: unknown, signal?: AbortSignal) => {
      streams.push(signal);
      return (async function* () {
        await new Promise<void>((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(Object.assign(new Error('The operation was cancelled'), { code: 'CANCELLED' })), { once: true });
        });
        yield undefined as never;
      })();
    },
    getBlockInfo: never,
    getBlockChainParameters: never,
    invokeContract: never,
    getBlockItemStatus: never,
    getInstanceInfo: never,
    getAccountInfo: never,
    getNextAccountNonce: never,
    sendTransaction: never,
  };
  return { client: client as unknown as IndexerNodeClient, streams };
}

function capture(): { log: Logger; lines: { level: string; msg: string; fields: Record<string, unknown> }[] } {
  const lines: { level: string; msg: string; fields: Record<string, unknown> }[] = [];
  return { lines, log: (level, msg, fields = {}) => void lines.push({ level, msg, fields: { ...fields } }) };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('startIndexer().stop()', () => {
  it('cancels the block streams, abandons hung reads and returns within a few seconds', async () => {
    const db = await newDb();
    const node = slowNode();
    const { log, lines } = capture();
    const config = {
      ...loadConfig({
        DATABASE_URL: 'postgres://unused',
        HOST: '127.0.0.1',
        BUREAU_START_HEIGHT: '1000',
        CIS8_START_HEIGHT: '900',
        HOSTED_INDEXER_URL: '',
        HOSTED_BADGES: 'false',
        LIVE_TX_LOOKUP: 'false',
      }),
      port: 0,
    };
    const running = await startIndexer({ config, sql: db.sql, grpc: node.client, log });
    for (let i = 0; i < 400 && node.streams.length < 2; i++) await new Promise((r) => setTimeout(r, 5));
    expect(node.streams.length).toBeGreaterThanOrEqual(2);

    const t0 = Date.now();
    const outcome = await Promise.race([running.stop().then(() => 'stopped'), new Promise((r) => setTimeout(() => r('still stopping'), 8_000))]);
    const ms = Date.now() - t0;
    expect(outcome).toBe('stopped');
    expect(ms).toBeLessThan(4_000);
    expect(node.streams.every((s) => s?.aborted === true)).toBe(true);
    expect(lines.map((l) => l.msg)).toContain('indexer stopping');
    expect(lines.find((l) => l.msg === 'indexer stopped')?.fields).toMatchObject({ unfinished: '' });
    // No job reports a stop as a failure.
    expect(lines.filter((l) => l.level === 'warn' && /failed/.test(l.msg))).toEqual([]);
    await db.close();
  });
});

describe('shutdown', () => {
  it('runs the steps in order (stop the indexer, then close the pool) and exits 0', async () => {
    const { log, lines } = capture();
    const order: string[] = [];
    const exits: number[] = [];
    await shutdown(
      [
        { name: 'indexer', run: async () => void order.push('indexer') },
        { name: 'postgres pool', run: async () => void order.push('pool') },
      ],
      { log, exit: (c) => void exits.push(c) },
    );
    expect(order).toEqual(['indexer', 'pool']);
    expect(exits).toEqual([0]);
    expect(lines.at(-1)).toMatchObject({ level: 'info', msg: 'shutdown complete' });
  });

  it('exits 1 when a step hangs past the limit, naming it', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const { log, lines } = capture();
    const exits: number[] = [];
    void shutdown(
      [
        { name: 'indexer', run: async () => undefined },
        { name: 'postgres pool', run: () => new Promise<void>(() => undefined) },
      ],
      { log, exit: (c) => void exits.push(c), limitMs: 7_000 },
    );
    await vi.advanceTimersByTimeAsync(6_999);
    expect(exits).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(exits).toEqual([1]);
    expect(lines.at(-1)).toMatchObject({ level: 'error', msg: 'shutdown took too long; exiting', fields: { step: 'postgres pool', limitMs: 7_000 } });
  });

  it('exits 1 when a step fails, after trying the rest', async () => {
    const { log, lines } = capture();
    const exits: number[] = [];
    let poolClosed = false;
    await shutdown(
      [
        { name: 'indexer', run: async () => Promise.reject(new Error('boom')) },
        { name: 'postgres pool', run: async () => void (poolClosed = true) },
      ],
      { log, exit: (c) => void exits.push(c) },
    );
    expect(poolClosed).toBe(true);
    expect(exits).toEqual([1]);
    expect(lines.find((l) => l.level === 'error')).toMatchObject({ msg: 'shutdown step failed', fields: { step: 'indexer', error: 'boom' } });
  });
});
