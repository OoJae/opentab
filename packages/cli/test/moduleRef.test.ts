/**
 * The verify kit trusts tab_bureau's own views, which answer with whatever code the instance runs,
 * so each bureau transaction is checked to have run, in its block, the module the deployment record
 * (docs/deployments/testnet.json) lists for that block: the module the instance held when the block
 * began and when it ended. Each upgrade is placed at the block of its transaction. A context with
 * only a set of modules (the web app's) accepts any of them at any block.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { BlockHash, CcdAmount, ModuleReference } from '@concordium/web-sdk';
import { contractAddress } from '@opentab/codec';
import { describe, expect, it } from 'vitest';
import { CliError } from '../src/errors.js';
import type { Report } from '../src/report.js';
import type { BureauModuleHistory, VerifyContext } from '../src/verify/common.js';
import { bureauModuleHistory, TESTNET_BUREAU_HISTORY, TESTNET_BUREAU_MODULES } from '../src/verify/expectRules.js';
import { GrpcVerifyChain, type VerifyGrpc } from '../src/verify/grpc.js';
import { memoizeChain } from '../src/verify/memo.js';
import { verifyDemo } from '../src/verify/demo.js';
import { verifyLine } from '../src/verify/line.js';
import { verifySettlement } from '../src/verify/settlement.js';
import { verifyTab } from '../src/verify/tab.js';
import { verifyTx } from '../src/verify/tx.js';
import { blockHash, makeWorld, upgradeTx, type World } from './world.js';

const CHECK = 'the bureau ran a pinned module in this block';
const OTHER = 'ab'.repeat(32);
const SOURCE = 'docs/deployments/testnet.json';

interface Deployment {
  moduleRef: string;
  previousModuleRefs: string[];
  deployedAt: string;
  upgrades: { from: string; to: string; upgradeTx: string; upgradedAt: string }[];
}
const deployment = JSON.parse(readFileSync(path.resolve(import.meta.dirname, '../../../docs/deployments/testnet.json'), 'utf8')) as Deployment;

const [FIRST, SECOND, THIRD, LATEST] = TESTNET_BUREAU_HISTORY.runs;
const short = (ref: string): string => `${ref.slice(0, 8)}…${ref.slice(-4)}`;
const ran = (run: { ref: string; note: string }): string => `${short(run.ref)}, ${run.note}`;

const checksOf = (r: Report): string[] => r.checks.map((c) => c.name);
const all = (r: Report): Report['checks'][number][] => [...r.checks, ...r.children.flatMap(all)];
const moduleCheck = (r: Report): Report['checks'][number] | undefined => all(r).find((c) => c.name === CHECK);

/** The line (block 20), tab (30), settlement (40) and default report (50) of a world. */
async function bureauReports(w: World, ctx: VerifyContext = w.ctx): Promise<Report[]> {
  return [await verifyLine(ctx, w.lineId, w.hashes.openLine), await verifyTab(ctx, w.tabId, w.hashes.openTab), await verifySettlement(ctx, w.hashes.settle), await verifyTx(ctx, w.hashes.report)];
}

/** The context with only the set of modules, as the web app pins them. */
function setContext(w: World): VerifyContext {
  const { bureauHistory: _history, ...rest } = w.ctx;
  return { ...rest, bureauModules: TESTNET_BUREAU_MODULES };
}

describe('the module history of the testnet bureau', () => {
  it('follows docs/deployments/testnet.json: the first module, then each upgrade’s, with its transaction', () => {
    expect(TESTNET_BUREAU_HISTORY.source).toBe(SOURCE);
    expect(TESTNET_BUREAU_HISTORY.runs.map((r) => r.ref)).toEqual([deployment.upgrades[0]!.from, ...deployment.upgrades.map((u) => u.to)]);
    expect(TESTNET_BUREAU_HISTORY.runs.map((r) => r.upgradeTx)).toEqual([null, ...deployment.upgrades.map((u) => u.upgradeTx)]);
    expect(LATEST!.ref).toBe(deployment.moduleRef);
    expect(TESTNET_BUREAU_HISTORY.runs.map((r) => r.note)).toEqual([
      'a host build with no build info, so not checkable as a verifiable build, run from 18 to 20 Nov 2026',
      'the same verifiable build before its source link, run from 20 to 26 Nov 2026',
      'the verifiable build with its source link, run from 26 Nov to 6 Dec 2026',
      'the verifiable build that accepts EVM buyer keys (ccd-tab 0.8), with its source link, run since 6 Dec 2026',
    ]);
  });

  it('pins the same modules as a set, newest first, for a verifier without the history', () => {
    expect(TESTNET_BUREAU_MODULES.map((m) => m.ref).sort()).toEqual([deployment.moduleRef, ...deployment.previousModuleRefs].sort());
    expect(TESTNET_BUREAU_MODULES[0]!.ref).toBe(deployment.moduleRef);
    expect(TESTNET_BUREAU_MODULES).toEqual([...TESTNET_BUREAU_HISTORY.runs].reverse().map(({ ref, note }) => ({ ref, note })));
  });

  it('refuses a record whose fields do not say which module ran when', () => {
    const refused = (patch: Partial<Record<keyof Deployment, unknown>>, why: RegExp): void => {
      let error: unknown;
      try {
        bureauModuleHistory({ ...deployment, ...patch }, SOURCE);
      } catch (e) {
        error = e;
      }
      expect(error).toBeInstanceOf(CliError);
      expect((error as CliError).code).toBe('bad_config');
      expect((error as Error).message).toMatch(why);
    };
    const [u0, u1, u2] = deployment.upgrades as [Deployment['upgrades'][number], Deployment['upgrades'][number], Deployment['upgrades'][number]];
    refused({ moduleRef: OTHER }, /moduleRef (ab)+ is not the module of the last upgrade/);
    refused({ moduleRef: 'AB'.repeat(32) }, /moduleRef is not a module reference/);
    refused({ upgrades: [u0, { ...u1, from: OTHER }, u2] }, /upgrades\[1\] starts from (ab)+, but the instance ran 0e9c4127/);
    refused({ upgrades: [u0, { ...u1, upgradeTx: u0.upgradeTx }, u2] }, /names one upgradeTx twice/);
    refused({ upgrades: [u0, { ...u1, upgradeTx: undefined }, u2] }, /upgrades\[1\] needs from, to and upgradeTx/);
    refused({ previousModuleRefs: [u0.from] }, /previousModuleRefs does not list exactly the modules the upgrades replaced/);
    refused({ previousModuleRefs: [u0.from, u0.to, OTHER] }, /previousModuleRefs does not list exactly/);
    refused({ upgrades: [] }, /previousModuleRefs does not list exactly the modules the upgrades replaced \(none\)/);
    refused({ upgrades: 'none' }, /upgrades is not a list/);
  });

  it('reads a record that was never upgraded as one module at every block', () => {
    const h = bureauModuleHistory({ moduleRef: OTHER, deployedAt: '2026-12-01T10:00:00Z' }, 'record.json');
    expect(h).toEqual({ source: 'record.json', runs: [{ ref: OTHER, upgradeTx: null, note: 'run since 1 Dec 2026' }] });
  });
});

describe('the bureau module of each bureau transaction', () => {
  it('passes the transactions of each period of the record, naming the module the record lists for it', async () => {
    // cca6 for the line (20), 0e9c for the tab (30), 1d75 for the settlement (40), ab40 for the report (50).
    const w = makeWorld();
    w.upgradesAt(25, 35, 45);
    const reports = await bureauReports(w);
    expect(reports.map((r) => r.ok)).toEqual([true, true, true, true]);
    expect(reports.map((r) => moduleCheck(r)?.detail)).toEqual([ran(FIRST!), ran(SECOND!), ran(THIRD!), ran(LATEST!)]);
    expect(await verifyDemo(w.ctx, w.bundle())).toMatchObject({ ok: true });
  });

  it('passes a transaction in an upgrade’s block, naming the module before it and after it', async () => {
    const w = makeWorld();
    w.upgradesAt(30, 40, 50);
    const [, tab, settle, report] = await bureauReports(w);
    expect(moduleCheck(tab!)).toEqual({ name: CHECK, ok: true, detail: `before the block ${ran(FIRST!)}; after it ${ran(SECOND!)}` });
    expect(moduleCheck(settle!)).toEqual({ name: CHECK, ok: true, detail: `before the block ${ran(SECOND!)}; after it ${ran(THIRD!)}` });
    expect(moduleCheck(report!)).toEqual({ name: CHECK, ok: true, detail: `before the block ${ran(THIRD!)}; after it ${ran(LATEST!)}` });
  });

  it('fails a block that ran another module the record lists, saying which it lists for that block', async () => {
    const w = makeWorld();
    w.chain.modules.set(blockHash(50), FIRST!.ref);
    const r = await verifyTx(w.ctx, w.hashes.report);
    expect(r.ok).toBe(false);
    expect(moduleCheck(r)).toEqual({
      name: CHECK,
      ok: false,
      detail: `at the end of block 50 <13064,0> ran cca64e76…a93d, but ${SOURCE} lists ab406c91…d96d (the verifiable build that accepts EVM buyer keys (ccd-tab 0.8), with its source link, run since 6 Dec 2026) from block 6 on`,
    });
    // An old record: a tab of the first module's days that ran the latest one.
    const old = makeWorld();
    old.upgradesAt(35, 45, 55);
    old.chain.modules.set(blockHash(29), LATEST!.ref);
    expect(moduleCheck(await verifyTab(old.ctx, old.tabId, old.hashes.openTab))).toEqual({
      name: CHECK,
      ok: false,
      detail: `at the end of block 29 <13064,0> ran ab406c91…d96d, but ${SOURCE} lists cca64e76…a93d (${FIRST!.note}) until block 34`,
    });
    old.chain.modules.set(blockHash(29), SECOND!.ref);
    old.chain.modules.set(blockHash(40), FIRST!.ref);
    expect(moduleCheck(await verifySettlement(old.ctx, old.hashes.settle))?.detail).toBe(`at the end of block 40 <13064,0> ran cca64e76…a93d, but ${SOURCE} lists 0e9c4127…1229 (${SECOND!.note}) for blocks 35 to 44`);
  });

  it('fails a block that ran a module the record does not list', async () => {
    const w = makeWorld();
    w.chain.modules.set(blockHash(49), OTHER);
    const r = await verifyTx(w.ctx, w.hashes.report);
    expect(r.ok).toBe(false);
    expect(moduleCheck(r)?.detail).toBe(`at the end of block 49 <13064,0> ran ${OTHER}, a module ${SOURCE} does not list; it lists ab406c91…d96d (${LATEST!.note}) from block 6 on`);
    // The settlement, line and tab report it in their own block (verify settlement, line and tab alone).
    w.chain.modules.set('*', OTHER);
    for (const r2 of await bureauReports(w)) expect(moduleCheck(r2)?.ok, r2.subject).toBe(false);
  });

  it('fails every bureau transaction when an upgrade of the record is not on the chain as that upgrade', async () => {
    const upgrade = SECOND!.upgradeTx!;
    const lists = `${SOURCE} lists the upgrade to 0e9c4127…1229 as transaction ${upgrade}`;
    const cases: [string, (w: World) => void][] = [
      [`${lists}, which is absent on this node`, (w) => w.chain.txs.delete(upgrade)],
      [`${lists}, which failed`, (w) => w.patchTx(upgrade, (tx) => ({ ...tx, ok: false, calls: [] }))],
      [`${lists}, which upgrades <13064,0> to ${OTHER} instead`, (w) => w.chain.setTx(upgradeTx(upgrade, 4, OTHER))],
      [`${lists}, which is no tab_bureau.upgrade of <13064,0>`, (w) => w.patchTx(upgrade, (tx) => ({ ...tx, calls: tx.calls.map((c) => ({ ...c, contract: contractAddress(13042n, 0n) })) }))],
      [`the upgrades ${SOURCE} lists are not in block order (45, 35, 55)`, (w) => w.upgradesAt(45, 35, 55)],
    ];
    for (const [why, breakIt] of cases) {
      const w = makeWorld();
      breakIt(w);
      for (const r of await bureauReports(w)) expect(moduleCheck(r), why).toEqual({ name: CHECK, ok: false, detail: why });
    }
  });

  it('checks a module the record gains by an upgrade, from that upgrade’s block on', async () => {
    const NEXT = 'cd'.repeat(32);
    const UPGRADE = 'ef'.repeat(32);
    const next: BureauModuleHistory = bureauModuleHistory(
      {
        ...deployment,
        moduleRef: NEXT,
        previousModuleRefs: [...deployment.previousModuleRefs, deployment.moduleRef],
        upgrades: [...deployment.upgrades, { from: deployment.moduleRef, to: NEXT, upgradeTx: UPGRADE, upgradedAt: '2026-12-10T09:00:00.000Z' }],
      },
      SOURCE,
    );
    const w = makeWorld();
    w.chain.setTx(upgradeTx(UPGRADE, 45, NEXT));
    w.chain.moduleRuns = [[0, LATEST!.ref], [45, NEXT]];
    const ctx: VerifyContext = { ...w.ctx, bureauHistory: next };
    expect(moduleCheck(await verifySettlement(ctx, w.hashes.settle))?.detail).toBe('ab406c91…d96d, the verifiable build that accepts EVM buyer keys (ccd-tab 0.8), with its source link, run from 6 to 10 Dec 2026');
    expect(moduleCheck(await verifyTx(ctx, w.hashes.report))).toEqual({ name: CHECK, ok: true, detail: 'cdcdcdcd…cdcd, run since 10 Dec 2026' });
    expect(await verifyDemo(ctx, w.bundle())).toMatchObject({ ok: true });
    // The record before that upgrade fails the report, which ran the new module.
    expect(moduleCheck(await verifyTx(w.ctx, w.hashes.report))?.ok).toBe(false);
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
    const { bureauHistory: _history, ...unpinned } = w.ctx;
    expect(all(await verifyTx(unpinned, w.hashes.report)).map((c) => c.name)).not.toContain(CHECK);
    const { instanceModule: _read, ...rest } = memoizeChain(w.chain);
    expect(all(await verifyTx({ ...w.ctx, chain: rest }, w.hashes.report)).map((c) => c.name)).not.toContain(CHECK);
  });

  it('reads each block’s module once, and each upgrade once, per verify demo', async () => {
    const w = makeWorld();
    let reads = 0;
    const real = w.chain.instanceModule.bind(w.chain);
    w.chain.instanceModule = async (c, b) => (reads++, real(c, b));
    const asked: string[] = [];
    const lookup = w.chain.transaction.bind(w.chain);
    w.chain.transaction = async (hash) => (asked.push(hash), lookup(hash));
    const r = await verifyDemo(w.ctx, w.bundle());
    expect(r.ok).toBe(true);
    // openLine (20), openTab (30), settleTab (40) and reportDefault (50), each at its block and at
    // the block before.
    expect(reads).toBe(8);
    for (const run of TESTNET_BUREAU_HISTORY.runs.slice(1)) expect(asked.filter((h) => h === run.upgradeTx)).toHaveLength(1);
  });

  it('reads the module from the node’s instance info at the block', async () => {
    const asked: string[] = [];
    const client = {
      getInstanceInfo: async (_c: unknown, block: BlockHash.Type) => {
        asked.push(BlockHash.toHexString(block));
        return { amount: CcdAmount.fromMicroCcd(0n), sourceModule: ModuleReference.fromHexString(SECOND!.ref) };
      },
    } as unknown as VerifyGrpc;
    const chain = new GrpcVerifyChain(client, contractAddress(13064n, 0n));
    expect(await chain.instanceModule(contractAddress(13064n, 0n), 'cd'.repeat(32))).toBe(SECOND!.ref);
    expect(asked).toEqual(['cd'.repeat(32)]);
  });
});

describe('the bureau module with a set of modules (the web app’s context)', () => {
  it('passes a transaction that ran any of them, at any block', async () => {
    for (const pin of TESTNET_BUREAU_MODULES) {
      const w = makeWorld();
      w.chain.modules.set('*', pin.ref);
      const r = await verifyTx(setContext(w), w.hashes.report);
      expect(r.ok, pin.ref).toBe(true);
      expect(moduleCheck(r)?.detail).toBe(ran(pin));
    }
  });

  it('fails a block that ran a module not in the set', async () => {
    const w = makeWorld();
    const named = ran(TESTNET_BUREAU_MODULES[0]!);
    w.chain.modules.set(blockHash(50), OTHER);
    const r = await verifyTx(setContext(w), w.hashes.report);
    expect(r.ok).toBe(false);
    expect(moduleCheck(r)).toEqual({ name: CHECK, ok: false, detail: `before the block ${named}; after it ${OTHER}, not a module pinned for <13064,0>` });
    const before = makeWorld();
    before.chain.modules.set(blockHash(49), OTHER);
    const r0 = await verifyTx(setContext(before), before.hashes.report);
    expect(moduleCheck(r0)).toEqual({ name: CHECK, ok: false, detail: `before the block ${OTHER}, not a module pinned for <13064,0>; after it ${named}` });
  });
});
