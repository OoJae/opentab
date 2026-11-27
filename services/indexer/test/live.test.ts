/**
 * Read-only checks against Concordium testnet and the hosted registry indexer. Skipped unless
 * LIVE=1 (pnpm test:live). Sends no transaction.
 */
import { accountAddressFromBase58, TESTNET_CIS8, TESTNET_CIS8004 } from '@opentab/codec';
import { assertTestnet, createTestnetGrpcClient } from '@opentab/registry';
import { describe, expect, it } from 'vitest';
import { BureauModuleWatch, bureauModuleHistory, recordBureauModules } from '../src/bureau/module.js';
import { BureauReader, Cis8Reader } from '../src/bureau/reader.js';
import { GrpcChain } from '../src/chain/grpc.js';
import { Backoff, RetryingChain } from '../src/chain/retry.js';
import type { WatchedContracts } from '../src/chain/types.js';
import { KV, setKv } from '../src/db/kv.js';
import { HostedIndexerClient } from '../src/hosted/indexerApi.js';
import { hostedEventToNew } from '../src/ingest/bootstrap.js';
import { decodeTx } from '../src/ingest/decode.js';
import { Follower } from '../src/ingest/follower.js';
import { silentLogger } from '../src/log.js';
import deployment from '../../../docs/deployments/testnet.json' with { type: 'json' };
import { newDb } from './helpers/db.js';

const live = process.env.LIVE === '1';
const BUREAU = { index: BigInt(deployment.instance.index), subindex: BigInt(deployment.instance.subindex) };
const WATCHED: WatchedContracts = { bureau: BUREAU, cis8: TESTNET_CIS8, cis8004: TESTNET_CIS8004 };

describe.skipIf(!live)('live testnet (read-only)', () => {
  const grpc = createTestnetGrpcClient({ timeoutMs: 30_000 });
  const chain = new RetryingChain(new GrpcChain(grpc), new Backoff());

  it('finds and decodes the tab_bureau init block', async () => {
    await assertTestnet(grpc);
    const block = await chain.finalizedTxBlock(deployment.initTx);
    expect(block).not.toBeNull();
    const items = await chain.blockItems(block as string);
    const init = items.find((t) => t.hash === deployment.initTx);
    expect(init?.kind).toBe('initContract');
    expect(decodeTx(init as never, WATCHED).touches.has('bureau')).toBe(true);
  }, 60_000);

  it('reads the module history of tab_bureau from its init and upgrade blocks, and the module it runs now', async () => {
    const { sql, close } = await newDb();
    // Every upgrade the record lists, in order (20 Nov: cca64e76 to 0e9c4127; 26 Nov: the source link, 1d75944d).
    const record = deployment as unknown as { moduleRef: string; previousModuleRefs: string[]; upgrades: { from: string; to: string; upgradeTx: string }[] };
    expect(record.upgrades.map((u) => u.from)).toEqual(record.previousModuleRefs);
    expect(record.upgrades.at(-1)?.to).toBe(record.moduleRef);
    const blocks = [await chain.finalizedTxBlock(deployment.initTx)];
    for (const u of record.upgrades) blocks.push(await chain.finalizedTxBlock(u.upgradeTx));
    for (const hash of blocks) {
      expect(hash).not.toBeNull();
      const info = await chain.blockInfo(hash as string);
      for (const tx of await chain.blockItems(hash as string)) await recordBureauModules(sql, { height: info.height, at: info.at }, decodeTx(tx, WATCHED, (s) => s === 'bureau'));
    }
    expect((await bureauModuleHistory(sql)).map((e) => [e.kind, e.previous, e.moduleRef, e.txHash])).toEqual([
      ['init', null, record.previousModuleRefs[0], deployment.initTx],
      ...record.upgrades.map((u) => ['upgrade', u.from, u.to, u.upgradeTx]),
    ]);
    await close();
    const watch = new BureauModuleWatch({ chain, bureau: BUREAU, expected: record.moduleRef, log: silentLogger });
    expect(await watch.check()).toMatchObject({ live: { moduleRef: record.moduleRef }, matches: true, error: null });
  }, 120_000);

  it('reads the bureau and CIS-8 views at the last finalized block', async () => {
    const tip = await chain.blockAt(await chain.lastFinalizedHeight());
    const standing = await new BureauReader(chain, BUREAU).standingOf({ kind: 'account', account: accountAddressFromBase58(deployment.admin) }, tip);
    expect(standing.openDefaults).toBe(0);
    const regs = await new Cis8Reader(chain, TESTNET_CIS8).registrations(tip);
    expect(regs.length).toBeGreaterThan(300);
  }, 60_000);

  it('decodes hosted CIS-8004 history', async () => {
    const hosted = new HostedIndexerClient({ baseUrl: 'https://agent-registry-indexer.concordium.com' });
    expect(await hosted.syncHeight()).toBeGreaterThan(51_000_000n);
    const events = (await hosted.history(1004n)).map(hostedEventToNew);
    expect(events[1]?.kind).toBe('Registered');
  }, 60_000);

  it('follows a few recent finalized blocks into PGlite', async () => {
    const { sql, close } = await newDb();
    const tip = await chain.lastFinalizedHeight();
    await setKv(sql, KV.followHeight, (tip - 5n).toString());
    const f = new Follower(
      {
        sql,
        chain,
        reader: new BureauReader(chain, BUREAU),
        relevance: { watched: WATCHED, sponsors: new Set(), team: new Set(), include: () => true },
        log: silentLogger,
        publish: () => {},
      },
      { concurrency: 2, window: 5 },
    );
    expect(await f.runOnce()).toBe(5);
    expect(f.status().height).toBe(tip);
    await close();
  }, 120_000);
});
