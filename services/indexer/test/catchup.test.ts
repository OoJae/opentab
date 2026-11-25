/**
 * Catch-up reads. The public node rate-limits by requests, and most testnet blocks are empty, so the
 * follower reads each window's block hashes in one batch (`blockHashes`: the top block by height,
 * then its ancestors in one stream) and then one block stream per block, instead of a hash lookup and
 * a stream per block. LOCAL measurement before and after: README, "Catch-up speed".
 */
import { BlockHash } from '@concordium/web-sdk';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GrpcChain, type IndexerGrpcClient } from '../src/chain/grpc.js';
import { getKvBigint, KV, setKv } from '../src/db/kv.js';
import type { Sql } from '../src/db/sql.js';
import { BureauReader } from '../src/bureau/reader.js';
import { Follower } from '../src/ingest/follower.js';
import { silentLogger } from '../src/log.js';
import { blockHash, FakeChain, WATCHED } from './helpers/chain.js';
import { newDb } from './helpers/db.js';
import { buildWorld, followAll, worldFollower } from './helpers/world.js';

let sql: Sql;
let close: () => Promise<void>;
beforeEach(async () => ({ sql, close } = await newDb()));
afterEach(async () => close());

describe('catch-up reads', () => {
  it('the follower reads block hashes once per window, not once per block', async () => {
    const chain = new FakeChain();
    chain.tip = 1_000n;
    await setKv(sql, KV.followHeight, '0');
    const relevance = { watched: WATCHED, sponsors: new Set<string>(), team: new Set<string>(), include: () => true };
    const f = new Follower({ sql, chain, reader: new BureauReader(chain, WATCHED.bureau), relevance, log: silentLogger, publish: () => {} }, { concurrency: 4, window: 100 });
    while ((await f.runOnce()) > 0) {
      // catch up
    }
    expect(await getKvBigint(sql, KV.followHeight)).toBe(1_000n);
    const kinds = (prefix: string): number => chain.calls.filter((c) => c.startsWith(prefix)).length;
    expect(kinds('blockItems:')).toBe(1_000);
    expect(kinds('blockHashes:')).toBe(10);
    expect(kinds('blockAt:')).toBe(0);
  });

  it('gives the same index as before over the scenario world', async () => {
    const w = buildWorld({ ciTab: true });
    await followAll(await worldFollower(sql, w, [], { concurrency: 2, window: 5 }));
    expect(await getKvBigint(sql, KV.followHeight)).toBe(w.chain.tip);
    expect(w.chain.calls.filter((c) => c.startsWith('blockAt:')).length).toBe(0);
    expect(Number((await sql.query<{ n: string }>('SELECT COUNT(*)::text AS n FROM events'))[0]?.n)).toBeGreaterThan(10);
  });

  it('GrpcChain.blockHashes reads the top block by height and its ancestors in one stream, oldest first', async () => {
    const hashAt = (h: bigint): BlockHash.Type => BlockHash.fromHexString(blockHash(h));
    const asked: { n: bigint; from: string }[] = [];
    const client = {
      getBlocksAtHeight: async (h: bigint) => [hashAt(h)],
      getAncestors: (n: bigint, from: BlockHash.Type) => {
        asked.push({ n, from: BlockHash.toHexString(from) });
        const top = 107n;
        return (async function* () {
          for (let h = top; h > top - n; h--) yield hashAt(h);
        })();
      },
    } as unknown as IndexerGrpcClient;
    const stop = new AbortController();
    const chain = new GrpcChain(client, { signal: stop.signal });
    expect(await chain.blockHashes(100n, 107n)).toEqual(Array.from({ length: 8 }, (_, i) => blockHash(100n + BigInt(i))));
    expect(asked).toEqual([{ n: 8n, from: blockHash(107n) }]);
    expect(await chain.blockHashes(5n, 4n)).toEqual([]);
    // One block (a follower that is caught up): its hash by height, no ancestors stream.
    expect(await chain.blockHashes(42n, 42n)).toEqual([blockHash(42n)]);
    expect(asked).toHaveLength(1);
  });

  it('GrpcChain.blockHashes fails when the node answers fewer ancestors than asked', async () => {
    const client = {
      getBlocksAtHeight: async () => [BlockHash.fromHexString('ab'.repeat(32))],
      getAncestors: () =>
        (async function* () {
          yield BlockHash.fromHexString('ab'.repeat(32));
        })(),
    } as unknown as IndexerGrpcClient;
    await expect(new GrpcChain(client).blockHashes(1n, 3n)).rejects.toThrow(/ancestors/);
  });
});
