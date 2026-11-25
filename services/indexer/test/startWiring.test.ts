/**
 * `startIndexer` wires the units tested elsewhere (src/server.ts); this checks the wiring itself:
 *
 * - every node read, the badge checks' included, takes a slot of one budget, CHAIN_READS_PER_SECOND
 *   (retry.test.ts tests `Backoff`, badges.test.ts the badge reader with a `turn` of its own);
 * - the one-off CIS-8 key repair runs before the jobs start (canonicalKeys.test.ts tests the repair);
 * - /healthz counts the undecodable events recorded in the database (undecodable.test.ts tests the
 *   route with a count it is handed).
 *
 * The node answers the follower's first reads and the badge check's reads, and never answers the
 * rest, so the jobs stall after a few reads; nothing here touches the network.
 */
import { createServer, type AddressInfo } from 'node:net';
import { type ContractAddress, BlockHash, Energy, InitName, ModuleReference, ReturnValue } from '@concordium/web-sdk';
import { CIS8, CIS8004 } from '@opentab/registry';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { getKv, KV } from '../src/db/kv.js';
import { insertEvent, refreshProjections } from '../src/ingest/insert.js';
import { recordUndecodable } from '../src/ingest/undecodable.js';
import type { Logger } from '../src/log.js';
import { type IndexerNodeClient, startIndexer } from '../src/server.js';
import { O1 } from './helpers/builders.js';
import { blockHash, fakeAncestors } from './helpers/chain.js';
import { newDb } from './helpers/db.js';

const TIP = 5_000n;
const BUREAU_MODULE = 'ab'.repeat(32);
/** CHAIN_READS_PER_SECOND below: one read every 200 ms. */
const READS_PER_SECOND = 5;
const INTERVAL_MS = 1_000 / READS_PER_SECOND;

interface Read {
  readonly at: number;
  readonly what: string;
}

/** A node that records when each read was sent (see the file comment for what it answers). */
function node(): { client: IndexerNodeClient; reads: Read[] } {
  const reads: Read[] = [];
  const sent = (what: string): void => void reads.push({ at: Date.now(), what });
  const never = (what: string) => (): Promise<never> => (sent(what), new Promise<never>(() => undefined));
  const registry = (c: ContractAddress.Type): typeof CIS8 | typeof CIS8004 | null =>
    c.index === CIS8004.address.index ? CIS8004 : c.index === CIS8.address.index ? CIS8 : null;
  const client = {
    getConsensusStatus: async () => (sent('getConsensusStatus'), { lastFinalizedBlockHeight: TIP }),
    getBlocksAtHeight: async (h: bigint) => (sent('getBlocksAtHeight'), [BlockHash.fromHexString(blockHash(h))]),
    getAncestors: (n: bigint, from: BlockHash.Type) => {
      sent('getAncestors');
      return (async function* () {
        for (const h of fakeAncestors(n, BlockHash.toHexString(from))) yield BlockHash.fromHexString(h);
      })();
    },
    getBlockTransactionEvents: (_hash: unknown, signal?: AbortSignal) => {
      sent('getBlockTransactionEvents');
      return (async function* () {
        await new Promise<void>((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(Object.assign(new Error('The operation was cancelled'), { code: 'CANCELLED' })), { once: true });
        });
        yield undefined as never;
      })();
    },
    getInstanceInfo: async (c: ContractAddress.Type) => {
      const r = registry(c);
      sent(r === CIS8004 ? 'getInstanceInfo CIS-8004' : 'getInstanceInfo');
      if (r === null) return { sourceModule: ModuleReference.fromHexString(BUREAU_MODULE) };
      return { sourceModule: ModuleReference.fromHexString(r.moduleRef), name: InitName.fromString(`init_${r.contractName}`) };
    },
    // CIS-8004.agentOf answers None (the agent is unknown); every other view never answers.
    invokeContract: async (ctx: { contract: ContractAddress.Type }) => {
      if (ctx.contract.index !== CIS8004.address.index) return never('invokeContract')();
      sent('invokeContract CIS-8004');
      return { tag: 'success', usedEnergy: Energy.create(1n), returnValue: ReturnValue.fromHexString('00') };
    },
    getBlockInfo: never('getBlockInfo'),
    getBlockChainParameters: never('getBlockChainParameters'),
    getBlockItemStatus: never('getBlockItemStatus'),
    getAccountInfo: never('getAccountInfo'),
    getNextAccountNonce: never('getNextAccountNonce'),
    sendTransaction: never('sendTransaction'),
  };
  return { client: client as unknown as IndexerNodeClient, reads };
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
  for (let i = 0; i < 3_000; i++) {
    if (await ok()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`timed out waiting for ${what}`);
}

// Agent 7's key on testnet: logged uncompressed, stored and answered compressed by the live CIS-8.
const X = '187b4f9fd2c80c64890e89ad3e7131d4e06703bb03d74561742f80916257b539';
const UNCOMPRESSED = `04${X}862ded8b4cadbdd615fc03ce9894f29c7b7207daec24a182f0cfd62f0d8d13cb`;

describe('startIndexer: one node budget, the CIS-8 key repair and the undecodable count', () => {
  it('spaces every node read, the badge checks’ too, repairs the CIS-8 keys at start and counts recorded undecodable events on /healthz', async () => {
    const db = await newDb();
    // What an indexer before the canonical key identity stored for a key registered uncompressed.
    await db.sql.transaction(async (q) => {
      const row = await insertEvent(q, {
        source: 'cis8',
        blockHeight: 50_748_881n,
        blockHash: 'aa'.repeat(32),
        txHash: 'bb'.repeat(32),
        txIndex: 0,
        eventIndex: 0,
        atMs: 1_000,
        kind: 'ExternalKeyRegistered',
        data: { owner: O1, externalKeyType: 'secp256k1-uncompressed' },
        rawHex: 'e7',
        origin: 'backfill',
        key: { namespace: 'eip155:1', keyType: 'secp256k1-uncompressed', keyHex: UNCOMPRESSED },
      });
      await refreshProjections(q, row === null ? [] : [row]);
    });
    // One undecodable event from history before a pinned module, as the follower records it.
    await recordUndecodable(db.sql, [
      { source: 'cis8', blockHeight: 46_650_578n, blockHash: 'cc'.repeat(32), txHash: 'dd'.repeat(32), txIndex: 0, eventIndex: 0, moduleRef: 'ee'.repeat(32), rawHex: 'fe', error: 'unknown tag', origin: 'backfill' },
    ]);
    // An agent the local badge check is due for.
    await db.sql.query(`INSERT INTO agents (token, owner, status, registered_at_ms, updated_at_ms) VALUES (1, $1, 'Active', 0, 0)`, [O1]);

    const n = node();
    const lines: string[] = [];
    const log: Logger = (_level, msg) => void lines.push(msg);
    const port = await freePort();
    const config = {
      ...loadConfig({
        DATABASE_URL: 'postgres://unused',
        HOST: '127.0.0.1',
        BUREAU_START_HEIGHT: '1000',
        CIS8_START_HEIGHT: '900',
        HOSTED_INDEXER_URL: '',
        HOSTED_BADGES: 'false',
        LOCAL_BADGES: 'true',
        LIVE_TX_LOOKUP: 'false',
        CHAIN_READS_PER_SECOND: String(READS_PER_SECOND),
        // The badge gate alone would start a read every 20 ms.
        BADGE_READS_PER_SECOND: '50',
        BADGE_READ_CONCURRENCY: '8',
      }),
      port,
    };
    const running = await startIndexer({ config, sql: db.sql, grpc: n.client, log });
    try {
      // The repair ran before startIndexer returned: the key is the registry's compressed one.
      expect(await db.sql.query('SELECT key_type, key_hex FROM events')).toEqual([{ key_type: 'secp256k1-compressed', key_hex: `03${X}` }]);
      expect(await getKv(db.sql, KV.cis8CanonicalKeys)).toBe('done');

      const health = (await (await fetch(`http://127.0.0.1:${port}/healthz`)).json()) as { undecodable?: { recorded?: number } };
      expect(health.undecodable).toEqual({ recorded: 1 });

      await until('the local badge check', async () => (await db.sql.query("SELECT 1 FROM badges WHERE source = 'local'")).length === 1);
      const reads = [...n.reads];
      expect(reads.length, JSON.stringify(reads)).toBeGreaterThanOrEqual(6);
      // The budget spaces operations, not reads: one operation can send more than one read in its
      // slot (blockHashes: getBlocksAtHeight, then the getAncestors stream, within a few ms on a
      // loaded machine: 2 ms apart was seen). So count the slots: a read starts a new slot when it
      // starts more than half an interval after the previous read. S slots span at least S - 1
      // intervals, less one slot of slack for a timer that fired late and 2 ms of timer rounding (CI
      // measured 1799 ms for 1800). Without the budget the first reads go out within a few ms.
      const slots = reads.filter((r, i) => i === 0 || r.at - (reads[i - 1]?.at ?? 0) > INTERVAL_MS / 2).length;
      const span = (reads.at(-1)?.at ?? 0) - (reads[0]?.at ?? 0);
      expect(span, JSON.stringify(reads)).toBeGreaterThanOrEqual((slots - 2) * INTERVAL_MS - 2);
      // The badge check's own reads (the CIS-8004 module check, then agentOf) wait for slots of the
      // same budget: at least one interval apart, not the badge gate's 20 ms.
      const badge = reads.filter((r) => r.what.endsWith('CIS-8004'));
      expect(badge.map((r) => r.what)).toEqual(['getInstanceInfo CIS-8004', 'invokeContract CIS-8004']);
      expect((badge[1]?.at ?? 0) - (badge[0]?.at ?? 0), JSON.stringify(reads)).toBeGreaterThanOrEqual(INTERVAL_MS);
    } finally {
      await running.stop();
      await db.close();
    }
  }, 30_000);
});
