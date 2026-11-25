/**
 * `startIndexer` runs the tab_bureau module jobs (src/server.ts): at start the watch reads the module
 * the instance runs at the last finalized block, logs at error while it differs from
 * EXPECTED_BUREAU_MODULE and shows it on /healthz; the one-off module history job marks a fresh
 * index complete. The units are tested in bureauModule.test.ts; this checks they are wired in.
 */
import { createServer, type AddressInfo } from 'node:net';
import { BlockHash, ModuleReference } from '@concordium/web-sdk';
import { describe, expect, it } from 'vitest';
import { moduleHistoryComplete } from '../src/bureau/module.js';
import { loadConfig } from '../src/config.js';
import type { Logger } from '../src/log.js';
import { type IndexerNodeClient, startIndexer } from '../src/server.js';
import { blockHash, fakeAncestors } from './helpers/chain.js';
import { newDb } from './helpers/db.js';

const TIP = 5_000n;
const LIVE = 'ab'.repeat(32);
const EXPECTED = 'cd'.repeat(32);

/**
 * A node whose block streams stay open until cancelled and whose other reads never answer, except
 * the consensus status, the block at a height and the bureau's instance info (module `LIVE`).
 */
function node(): { client: IndexerNodeClient; moduleReadsAt: string[] } {
  const never = (): Promise<never> => new Promise<never>(() => undefined);
  const moduleReadsAt: string[] = [];
  const client = {
    getConsensusStatus: async () => ({ lastFinalizedBlockHeight: TIP }),
    getBlocksAtHeight: async (h: bigint) => [BlockHash.fromHexString(blockHash(h))],
    getAncestors: (n: bigint, from: BlockHash.Type) =>
      (async function* () {
        for (const h of fakeAncestors(n, BlockHash.toHexString(from))) yield BlockHash.fromHexString(h);
      })(),
    getBlockTransactionEvents: (_hash: unknown, signal?: AbortSignal) =>
      (async function* () {
        await new Promise<void>((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(Object.assign(new Error('The operation was cancelled'), { code: 'CANCELLED' })), { once: true });
        });
        yield undefined as never;
      })(),
    getInstanceInfo: async (_contract: unknown, block: BlockHash.Type) => {
      moduleReadsAt.push(BlockHash.toHexString(block));
      return { sourceModule: ModuleReference.fromHexString(LIVE) };
    },
    getBlockInfo: never,
    getBlockChainParameters: never,
    invokeContract: never,
    getBlockItemStatus: never,
    getAccountInfo: never,
    getNextAccountNonce: never,
    sendTransaction: never,
  };
  return { client: client as unknown as IndexerNodeClient, moduleReadsAt };
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as AddressInfo;
      s.close(() => resolve(port));
    });
  });
}

async function until(what: string, ok: () => boolean | Promise<boolean>): Promise<void> {
  for (let i = 0; i < 2_000; i++) {
    if (await ok()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`timed out waiting for ${what}`);
}

describe('startIndexer: the tab_bureau module jobs', () => {
  it('checks the live module at start, logs the difference at error and shows it on /healthz, and completes the history of a fresh index', async () => {
    const db = await newDb();
    const n = node();
    const lines: { level: string; msg: string; fields: Record<string, unknown> }[] = [];
    const log: Logger = (level, msg, fields = {}) => void lines.push({ level, msg, fields: { ...fields } });
    const port = await freePort();
    const config = {
      ...loadConfig({
        DATABASE_URL: 'postgres://unused',
        HOST: '127.0.0.1',
        BUREAU_START_HEIGHT: '1000',
        CIS8_START_HEIGHT: '900',
        HOSTED_INDEXER_URL: '',
        HOSTED_BADGES: 'false',
        LIVE_TX_LOOKUP: 'false',
        EXPECTED_BUREAU_MODULE: EXPECTED,
      }),
      port,
    };
    const running = await startIndexer({ config, sql: db.sql, grpc: n.client, log });
    try {
      await until('the module check', () => lines.some((l) => l.msg === 'tab_bureau runs a module other than EXPECTED_BUREAU_MODULE'));
      // Read at the last finalized block, not at the follower's height.
      expect(n.moduleReadsAt[0]).toBe(blockHash(TIP));
      expect(lines.find((l) => l.msg === 'tab_bureau runs a module other than EXPECTED_BUREAU_MODULE')).toMatchObject({
        level: 'error',
        fields: { live: LIVE, expected: EXPECTED, height: TIP.toString() },
      });
      const health = (await (await fetch(`http://127.0.0.1:${port}/healthz`)).json()) as Record<string, unknown>;
      expect(health).toMatchObject({ status: 'degraded', bureauModule: { expected: EXPECTED, live: LIVE, matches: false } });
      // Nothing was applied yet, so the one-off history job only marks itself done.
      await until('the module history job', () => moduleHistoryComplete(db.sql));
    } finally {
      await running.stop();
      await db.close();
    }
  }, 30_000);
});
