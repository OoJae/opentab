/**
 * The verify kit trusts tab_bureau's own views, which answer with whatever code the instance runs,
 * so each bureau transaction is checked to have run a pinned module in its block (the module the
 * instance held when the block began and when it ended): one of the three modules `<13064,0>` has
 * run (docs/deployments/testnet.json), so records of every day still check.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { BlockHash, CcdAmount, ModuleReference } from '@concordium/web-sdk';
import { contractAddress } from '@opentab/codec';
import { describe, expect, it } from 'vitest';
import type { Report } from '../src/report.js';
import { TESTNET_BUREAU_MODULES } from '../src/verify/expectRules.js';
import { GrpcVerifyChain, type VerifyGrpc } from '../src/verify/grpc.js';
import { memoizeChain } from '../src/verify/memo.js';
import { verifyDemo } from '../src/verify/demo.js';
import { verifyLine } from '../src/verify/line.js';
import { verifySettlement } from '../src/verify/settlement.js';
import { verifyTab } from '../src/verify/tab.js';
import { verifyTx } from '../src/verify/tx.js';
import { blockHash, makeWorld } from './world.js';

const CHECK = 'the bureau ran a pinned module in this block';
const OTHER = 'ab'.repeat(32);

const checksOf = (r: Report): string[] => r.checks.map((c) => c.name);
const all = (r: Report): Report['checks'][number][] => [...r.checks, ...r.children.flatMap(all)];

describe('the bureau module of each bureau transaction', () => {
  it('pins every module the testnet bureau has run, as docs/deployments/testnet.json lists them', () => {
    const deployment = JSON.parse(readFileSync(path.resolve(import.meta.dirname, '../../../docs/deployments/testnet.json'), 'utf8')) as { moduleRef: string; previousModuleRefs: string[] };
    expect(TESTNET_BUREAU_MODULES.map((m) => m.ref).sort()).toEqual([deployment.moduleRef, ...deployment.previousModuleRefs].sort());
    expect(TESTNET_BUREAU_MODULES[0]!.ref).toBe(deployment.moduleRef);
  });

  it('passes a transaction of any day, naming the module it ran', async () => {
    for (const pin of TESTNET_BUREAU_MODULES) {
      const w = makeWorld();
      w.chain.modules.set('*', pin.ref);
      const r = await verifyTx(w.ctx, w.hashes.report);
      expect(r.ok, pin.ref).toBe(true);
      expect(r.checks.find((c) => c.name === CHECK)?.detail).toBe(`${pin.ref.slice(0, 8)}…${pin.ref.slice(-4)}, ${pin.note}`);
    }
  });

  it('fails a bureau transaction whose block ran a module that is not pinned', async () => {
    const w = makeWorld();
    const pinned = TESTNET_BUREAU_MODULES[0]!;
    const named = `${pinned.ref.slice(0, 8)}…${pinned.ref.slice(-4)}, ${pinned.note}`;
    w.chain.modules.set(blockHash(50), OTHER);
    const r = await verifyTx(w.ctx, w.hashes.report);
    expect(r.ok).toBe(false);
    expect(r.checks.find((c) => c.name === CHECK)).toEqual({ name: CHECK, ok: false, detail: `before the block ${named}; after it ${OTHER}, not a module pinned for <13064,0>` });
    // Nor one that held another module when the block began: the views the kit reads at the block
    // before (the tab before a report) came from that code.
    const before = makeWorld();
    before.chain.modules.set(blockHash(49), OTHER);
    const r0 = await verifyTx(before.ctx, before.hashes.report);
    expect(r0.checks.find((c) => c.name === CHECK)).toEqual({ name: CHECK, ok: false, detail: `before the block ${OTHER}, not a module pinned for <13064,0>; after it ${named}` });
    // The settlement, line and tab report it in their own block (verify settlement, line and tab alone).
    w.chain.modules.set('*', OTHER);
    for (const r2 of [await verifySettlement(w.ctx, w.hashes.settle), await verifyLine(w.ctx, w.lineId, w.hashes.openLine), await verifyTab(w.ctx, w.tabId, w.hashes.openTab)]) {
      expect(r2.checks.find((c) => c.name === CHECK)?.ok, r2.subject).toBe(false);
    }
  });

  it('checks it once per item: a settleTab, openLine or openTab in its own report, other kinds in the transaction’s', async () => {
    const w = makeWorld();
    const settle = await verifyTx(w.ctx, w.hashes.settle);
    expect(checksOf(settle)).not.toContain(CHECK);
    expect(all(settle).filter((c) => c.name === CHECK)).toHaveLength(1);
    expect(checksOf(await verifyTx(w.ctx, w.hashes.report))).toContain(CHECK);
    // Not the bureau's: registry calls, anchors and payments.
    for (const hash of [w.hashes.register, w.hashes.vra, w.hashes.exact]) expect(all(await verifyTx(w.ctx, hash)).map((c) => c.name)).not.toContain(CHECK);
  });

  it('checks the module of an expected on-chain rejection too', async () => {
    const w = makeWorld();
    w.patchTx(w.hashes.report, (tx) => ({ ...tx, ok: false, rejectReason: 'RejectedReceive', rejectCode: -7316, rejectedCall: { contract: tx.calls[0]!.contract, receiveName: 'tab_bureau.reportDefault', parameter: tx.calls[0]!.parameter }, calls: [] }));
    w.chain.modules.set(blockHash(50), OTHER);
    const r = await verifyTx(w.ctx, w.hashes.report, { kind: 'reportDefault', expect: { rejectCode: -7316 } });
    expect(r.checks.filter((c) => !c.ok).map((c) => c.name)).toEqual([CHECK]);
  });

  it('is left out when the context pins no modules or the chain cannot read them', async () => {
    const w = makeWorld();
    w.chain.modules.set('*', OTHER);
    const { bureauModules: _pins, ...unpinned } = w.ctx;
    expect(all(await verifyTx(unpinned, w.hashes.report)).map((c) => c.name)).not.toContain(CHECK);
    const { instanceModule: _read, ...rest } = memoizeChain(w.chain);
    expect(all(await verifyTx({ ...w.ctx, chain: rest }, w.hashes.report)).map((c) => c.name)).not.toContain(CHECK);
  });

  it('reads each block’s module once per verify demo', async () => {
    const w = makeWorld();
    let reads = 0;
    const real = w.chain.instanceModule.bind(w.chain);
    w.chain.instanceModule = async (c, b) => (reads++, real(c, b));
    const r = await verifyDemo(w.ctx, w.bundle());
    expect(r.ok).toBe(true);
    // openLine (20), openTab (30), settleTab (40) and reportDefault (50), each at its block and at
    // the block before.
    expect(reads).toBe(8);
  });

  it('reads the module from the node’s instance info at the block', async () => {
    const asked: string[] = [];
    const client = {
      getInstanceInfo: async (_c: unknown, block: BlockHash.Type) => {
        asked.push(BlockHash.toHexString(block));
        return { amount: CcdAmount.fromMicroCcd(0n), sourceModule: ModuleReference.fromHexString(TESTNET_BUREAU_MODULES[1]!.ref) };
      },
    } as unknown as VerifyGrpc;
    const chain = new GrpcVerifyChain(client, contractAddress(13064n, 0n));
    expect(await chain.instanceModule(contractAddress(13064n, 0n), 'cd'.repeat(32))).toBe(TESTNET_BUREAU_MODULES[1]!.ref);
    expect(asked).toEqual(['cd'.repeat(32)]);
  });
});
