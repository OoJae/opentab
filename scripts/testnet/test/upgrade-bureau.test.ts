/**
 * The pure parts of scripts/testnet/upgrade-bureau.ts: arguments, the module and build-record
 * checks, the trace checks of an upgrade and of a migrate probe, the record written after an
 * upgrade (including the 27 Nov rerun fix), and the searches that rebuild a lost record entry.
 * Nothing here reads a key or talks to a node.
 *
 *   pnpm exec vitest run scripts/testnet/test
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  AccountAddress,
  CcdAmount,
  ContractAddress,
  ContractEvent,
  Parameter,
  ReceiveName,
  TransactionEventTag,
  TransactionHash,
  TransactionKindString,
  TransactionSummaryType,
  type BlockItemSummary,
  type ContractTraceEvent,
} from '@concordium/web-sdk';
import { decodeUpgradeParams, toHex } from '@opentab/codec';
import { describe, expect, it } from 'vitest';
import {
  archiveMatches,
  type BuildRecord,
  checkModuleFile,
  customSections,
  type DeploymentRecord,
  differences,
  findModuleDeployTx,
  findUpgradeTx,
  firstHeightWhere,
  followUps,
  type HeightReads,
  maxEnergyFor,
  parseCli,
  probeParam,
  rebuildUpgradeEntry,
  recordAfterUpgrade,
  recordedModulePath,
  type UpgradeEntry,
  upgradeTraceChecks,
  UsageError,
  verifyBuildFor,
  versionedModule,
  wasmOfVersioned,
} from '../upgrade-bureau.js';

const REPO = resolve(import.meta.dirname, '..', '..', '..');
const readJson = <T>(rel: string): T => JSON.parse(readFileSync(join(REPO, rel), 'utf8')) as T;
const sha = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex');

const BUREAU = ContractAddress.create(13064n, 0n);
const ADMIN = '3sd3fK6BbwyKVaV3HKFX4e11tJvwKtc71R7driob1jCH1pPx7y';
const OLD = 'ab406c91f7f46490222bea01101c9d0cc7185f01052bf08499300f263907d96d';
const NEW = 'ab'.repeat(32);

// --------------------------------------------------------------- arguments

describe('parseCli', () => {
  it('is a dry run by default, with the recorded module', () => {
    expect(parseCli([])).toEqual({ execute: false, module: undefined, source: undefined, saveOnchainModule: undefined, buildRecord: undefined });
  });
  it('takes a module, --source, --save-onchain-module and --execute', () => {
    expect(parseCli(['m.wasm.v1', '--source', 'a.tar', '--save-onchain-module', 'old.wasm.v1', '--execute'])).toEqual({
      execute: true,
      module: 'm.wasm.v1',
      source: 'a.tar',
      saveOnchainModule: 'old.wasm.v1',
      buildRecord: undefined,
    });
  });
  it('takes --build-record for a module recorded in another build record', () => {
    expect(parseCli(['--build-record', 'docs/deployments/verifiable-build-v2.json']).buildRecord).toBe('docs/deployments/verifiable-build-v2.json');
  });
  it('refuses two modules and unknown flags', () => {
    expect(() => parseCli(['a', 'b'])).toThrow(UsageError);
    expect(() => parseCli(['--yes'])).toThrow(UsageError);
  });
});

// ------------------------------------------------------- module and build

/** A minimal versioned module: Wasm header, then a custom section `name` with `body`. */
function moduleWith(sections: [string, Uint8Array][]): Uint8Array {
  const parts: number[] = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
  for (const [name, body] of sections) {
    const nameBytes = new TextEncoder().encode(name);
    const content = [nameBytes.length, ...nameBytes, ...body];
    if (content.length > 127) throw new Error('test sections stay under 128 bytes');
    parts.push(0, content.length, ...content);
  }
  return versionedModule(new Uint8Array(parts));
}

const IMAGE = 'concordium/verifiable-sc-wasm32v1:1@sha256:c839';
const ARCHIVE = new TextEncoder().encode('the source archive');
const ARCHIVE_SHA = sha(ARCHIVE);
const buildInfo = (image = IMAGE, archiveSha = ARCHIVE_SHA): Uint8Array => new Uint8Array([...new TextEncoder().encode(image), ...Buffer.from(archiveSha, 'hex')]);
const recordFor = (file: Uint8Array, image = IMAGE): BuildRecord => ({
  image: { reference: image, digest: 'sha256:c839' },
  sourceArchive: { path: 'contracts/tab_bureau/target/verifiable/tab_bureau.wasm.v1.tar', sha256: ARCHIVE_SHA },
  module: { path: 'contracts/tab_bureau/target/verifiable-v2/tab_bureau-sourcelink.wasm.v1', moduleRef: sha(file) },
});

describe('module file checks', () => {
  it('round-trips a versioned module and rejects a wrong length field', () => {
    const wasm = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
    const file = versionedModule(wasm);
    expect(toHex(file.subarray(0, 8))).toBe('0000000100000008');
    expect(wasmOfVersioned(file)).toEqual({ version: 1, wasm });
    const bad = file.slice();
    bad[7] = 9;
    expect(() => wasmOfVersioned(bad)).toThrow(/length field/);
  });
  it('reads custom sections', () => {
    const file = moduleWith([['concordium-build-info', new Uint8Array([1, 2, 3])], ['other', new Uint8Array([9])]]);
    const sections = customSections(wasmOfVersioned(file).wasm);
    expect([...sections.keys()]).toEqual(['concordium-build-info', 'other']);
    expect([...(sections.get('concordium-build-info') ?? [])]).toEqual([1, 2, 3]);
  });
  it('accepts a module whose build info names the recorded image and archive', () => {
    const file = moduleWith([['concordium-build-info', buildInfo()]]);
    expect(checkModuleFile(file, recordFor(file)).ref).toBe(sha(file));
  });
  it('refuses another module, a missing build info, another image or another archive', () => {
    const file = moduleWith([['concordium-build-info', buildInfo()]]);
    expect(() => checkModuleFile(file, { ...recordFor(file), module: { moduleRef: OLD } })).toThrow(/records module/);
    const plain = moduleWith([['name', new Uint8Array([0])]]);
    expect(() => checkModuleFile(plain, recordFor(plain))).toThrow(/no concordium-build-info/);
    const otherImage = moduleWith([['concordium-build-info', buildInfo('another/image:2')]]);
    expect(() => checkModuleFile(otherImage, recordFor(otherImage))).toThrow(/does not name the image/);
    const otherArchive = moduleWith([['concordium-build-info', buildInfo(IMAGE, sha(new Uint8Array([1])))]]);
    expect(() => checkModuleFile(otherArchive, recordFor(otherArchive))).toThrow(/archive hash/);
  });
  it('hashes the source archive', () => {
    const file = moduleWith([['concordium-build-info', buildInfo()]]);
    expect(archiveMatches(ARCHIVE, recordFor(file))).toBe(true);
    expect(archiveMatches(new TextEncoder().encode('a changed archive'), recordFor(file))).toBe(false);
  });
});

describe('the committed build record', () => {
  const build = readJson<BuildRecord>('docs/deployments/verifiable-build.json');
  const deployment = readJson<DeploymentRecord>('docs/deployments/testnet.json');

  it('names the module the instance runs as its module.path (the default module)', () => {
    expect(build.module.moduleRef).toBe(deployment.moduleRef);
    expect(build.module.path).toBe('contracts/tab_bureau/target/verifiable-v2/tab_bureau-sourcelink.wasm.v1');
    expect(recordedModulePath(build, deployment.moduleRef)).toBe(build.module.path);
  });
  it('holds a passing verify-build for the deployed module and its archive', () => {
    const run = verifyBuildFor(build, deployment.moduleRef);
    expect(run?.command).toContain('--module contracts/tab_bureau/target/verifiable-v2/tab_bureau-sourcelink.wasm.v1');
    expect(run?.command).toContain(`--source ${build.sourceArchive.path}`);
    // And for the same build without the source link.
    expect(verifyBuildFor(build, build.moduleWithoutSourceLink?.moduleRef ?? '')?.command).toContain('tab_bureau.wasm.v1 --source');
  });
  it('finds no verify-build for a module it does not record, a failed run or another archive', () => {
    expect(verifyBuildFor(build, NEW)).toBeNull();
    const failed: BuildRecord = { ...build, verifyBuild: { command: `cargo concordium verify-build --module ${build.module.path} --source ${build.sourceArchive.path}`, exitCode: 1 } };
    expect(verifyBuildFor(failed, build.module.moduleRef)).toBeNull();
    const otherArchive: BuildRecord = { ...build, verifyBuild: { command: `cargo concordium verify-build --module ${build.module.path} --source other.tar`, exitCode: 0 } };
    expect(verifyBuildFor(otherArchive, build.module.moduleRef)).toBeNull();
  });
});

// ------------------------------------------------------------------ traces

const paramsChanged4 = ContractEvent.fromHexString('0b04');
const account = (base58: string) => ({ type: 'AddressAccount' as const, address: AccountAddress.fromBase58(base58) });
const updated = (entrypoint: string, instigator: ReturnType<typeof account> | { type: 'AddressContract'; address: ContractAddress.Type }): ContractTraceEvent => ({
  tag: TransactionEventTag.Updated,
  address: BUREAU,
  instigator,
  amount: CcdAmount.zero(),
  contractVersion: 1,
  message: Parameter.empty(),
  receiveName: ReceiveName.fromString(`tab_bureau.${entrypoint}`),
  events: [],
});

const CIS8004 = ContractAddress.create(12345n, 0n);
const CIS8 = ContractAddress.create(12346n, 0n);
/** A view of another contract called by the bureau (a registry read inside check_spend). */
const registryRead = (address: ContractAddress.Type, entrypoint: string, microCcd = 0n): ContractTraceEvent => ({
  tag: TransactionEventTag.Updated,
  address,
  instigator: { type: 'AddressContract', address: BUREAU },
  amount: CcdAmount.fromMicroCcd(microCcd),
  contractVersion: 1,
  message: Parameter.empty(),
  receiveName: ReceiveName.fromString(`registry.${entrypoint}`),
  events: [],
});

/** The trace the node returns for `upgrade` (migrate: None), or for a migrate probe into `view`. */
function upgradeTrace(from = OLD, to = NEW, view?: string): ContractTraceEvent[] {
  const events: ContractTraceEvent[] = [
    { tag: TransactionEventTag.Interrupted, address: BUREAU, events: [paramsChanged4] },
    { tag: TransactionEventTag.Upgraded, address: BUREAU, from, to },
    { tag: TransactionEventTag.Resumed, address: BUREAU, success: true },
  ];
  if (view !== undefined) {
    events.push(
      { tag: TransactionEventTag.Interrupted, address: BUREAU, events: [] },
      updated(view, { type: 'AddressContract', address: BUREAU }),
      { tag: TransactionEventTag.Resumed, address: BUREAU, success: true },
    );
  }
  events.push(updated('upgrade', account(ADMIN)));
  return events;
}

const failing = (events: ContractTraceEvent[], migrate?: string) =>
  upgradeTraceChecks(events, { bureau: BUREAU, from: OLD, to: NEW, admin: ADMIN, ...(migrate === undefined ? {} : { migrate }) }, 't')
    .filter((c) => !c.ok)
    .map((c) => c.what);

describe('upgradeTraceChecks', () => {
  it('passes the trace of an upgrade by the admin', () => {
    expect(failing(upgradeTrace())).toEqual([]);
  });
  it('fails an Upgraded event for other modules', () => {
    expect(failing(upgradeTrace(NEW, OLD))).toEqual([expect.stringMatching(/Upgraded/)]);
  });
  it('fails a transfer, another logged event and another sender', () => {
    const transfer: ContractTraceEvent = { tag: TransactionEventTag.Transferred, amount: CcdAmount.fromMicroCcd(1n), to: AccountAddress.fromBase58(ADMIN), from: BUREAU };
    expect(failing([...upgradeTrace(), transfer])).toEqual([expect.stringMatching(/no CCD transferred/)]);
    const extra = upgradeTrace();
    extra[0] = { tag: TransactionEventTag.Interrupted, address: BUREAU, events: [paramsChanged4, ContractEvent.fromHexString('0b01')] };
    expect(failing(extra)).toEqual([expect.stringMatching(/logged exactly ParamsChanged/)]);
    const stranger = AccountAddress.toBase58(AccountAddress.fromBuffer(new Uint8Array(32).fill(7).buffer));
    const byOther = upgradeTrace().slice(0, 3).concat(updated('upgrade', account(stranger)));
    expect(failing(byOther)).toEqual([expect.stringMatching(/by the admin/)]);
  });
  it('passes a migrate probe that ran the view on the new module, and fails one that did not', () => {
    expect(failing(upgradeTrace(OLD, NEW, 'lineOf'), 'lineOf')).toEqual([]);
    expect(failing(upgradeTrace(), 'lineOf')).toEqual([expect.stringMatching(/ran tab_bureau.lineOf/)]);
    // A plain upgrade must not call anything else.
    expect(failing(upgradeTrace(OLD, NEW, 'lineOf'))).toEqual([expect.stringMatching(/no other contract call/)]);
  });
  it("passes a check_spend probe that reads the registries (the trace upgrade_state.rs pins)", () => {
    // check_spend on an active tab calls agentOf twice (CIS-8004) and ownerOfKey once (CIS-8).
    const trace = upgradeTrace(OLD, NEW, 'check_spend');
    const viewAt = trace.findIndex((ev) => ev.tag === TransactionEventTag.Updated && ReceiveName.toString(ev.receiveName) === 'tab_bureau.check_spend');
    const reads = [registryRead(CIS8004, 'agentOf'), registryRead(CIS8004, 'agentOf'), registryRead(CIS8, 'ownerOfKey')];
    trace.splice(viewAt, 0, ...reads);
    expect(failing(trace, 'check_spend')).toEqual([]);
    // A plain upgrade with the same calls fails; so does a registry call that moves CCD.
    expect(failing(trace)).toEqual([expect.stringMatching(/no other contract call/)]);
    const paying = trace.map((ev) => (ev === reads[2] ? registryRead(CIS8, 'ownerOfKey', 1n) : ev));
    expect(failing(paying, 'check_spend')).toEqual([expect.stringMatching(/only read by the bureau/)]);
  });
  it('builds the probe parameter: upgrade to the new module, then the view with its parameter', () => {
    const p = decodeUpgradeParams(probeParam(NEW, { key: 'lineOf(3)', method: 'lineOf', param: new Uint8Array([3, 0, 0, 0, 0, 0, 0, 0]) }));
    expect(toHex(p.module)).toBe(NEW);
    expect(p.migrate?.entrypoint).toBe('lineOf');
    expect(toHex(p.migrate?.parameter ?? new Uint8Array())).toBe('0300000000000000');
  });
});

describe('differences', () => {
  it('lists changed, added and removed views', () => {
    const a = new Map([['config()', '00'], ['lineOf(0)', '01'], ['tabOf(0)', '02']]);
    const b = new Map([['config()', '00'], ['lineOf(0)', '11'], ['capOf(x, 0)', '03']]);
    expect(differences(a, a)).toEqual([]);
    expect(differences(a, b)).toEqual(['lineOf(0): 01 -> 11', 'tabOf(0): 02 -> (not read)', 'capOf(x, 0): (not read) -> 03']);
  });
});

// ------------------------------------------------------------------ record

const build = readJson<BuildRecord>('docs/deployments/verifiable-build.json');
const entry: UpgradeEntry = { from: OLD, to: NEW, upgradeDeployModuleTx: 'dd'.repeat(32), upgradeTx: 'ee'.repeat(32), upgradedAt: '2026-12-01T10:00:00.000Z' };

describe('recordAfterUpgrade', () => {
  const live = readJson<DeploymentRecord>('docs/deployments/testnet.json');

  it('appends the upgrade to the committed record and keeps every other field', () => {
    const next = recordAfterUpgrade(live, entry, build);
    expect(next.moduleRef).toBe(NEW);
    expect(next.upgrades).toEqual([...(live.upgrades ?? []), entry]);
    expect(next.previousModuleRefs).toEqual([...(live.previousModuleRefs ?? []), OLD]);
    expect(next.upgradeTx).toBe(entry.upgradeTx);
    expect(next.explorer?.module).toBe(`https://ccdexplorer.io/testnet/module/${NEW}`);
    expect(next.explorer?.upgradeTx).toBe(`https://ccdexplorer.io/testnet/transaction/${entry.upgradeTx}`);
    expect(next.explorer?.instance).toBe(live.explorer?.instance);
    expect(next.agents).toEqual(live.agents);
    expect(next.config).toEqual(live.config);
    // The invariant the indexer's live suite checks: one upgrade per previous module, in order.
    expect(next.upgrades?.map((u) => u.from)).toEqual(next.previousModuleRefs);
    expect(next.upgrades?.at(-1)?.to).toBe(next.moduleRef);
  });
  it('adds nothing on a rerun with the same upgrade (the 27 Nov fix)', () => {
    const once = recordAfterUpgrade(live, entry, build);
    const twice = recordAfterUpgrade(once, entry, build);
    expect(twice.upgrades).toEqual(once.upgrades);
    expect(twice.previousModuleRefs).toEqual(once.previousModuleRefs);
    expect(twice).toEqual(once);
  });
  it('keeps the one earlier upgrade of a record from before `upgrades` existed', () => {
    const old: DeploymentRecord = {
      instance: { index: '13064', subindex: '0' },
      moduleRef: OLD,
      verifiableBuild: true,
      admin: ADMIN,
      config: { initParameterHex: '00' },
      previousModuleRefs: ['cc'.repeat(32)],
      upgradeTx: 'ff'.repeat(32),
      upgradeDeployModuleTx: null,
      upgradedAt: '2026-11-20T00:25:29.827Z',
    };
    const next = recordAfterUpgrade(old, entry, build);
    expect(next.upgrades).toEqual([
      { from: 'cc'.repeat(32), to: OLD, upgradeDeployModuleTx: null, upgradeTx: 'ff'.repeat(32), upgradedAt: '2026-11-20T00:25:29.827Z' },
      entry,
    ]);
    expect(next.previousModuleRefs).toEqual(['cc'.repeat(32), OLD]);
  });
  it('drops the deploy link when the module was deployed by someone else', () => {
    const next = recordAfterUpgrade(live, { ...entry, upgradeDeployModuleTx: null }, build);
    expect(next.upgradeDeployModuleTx).toBeNull();
    expect(next.explorer?.upgradeDeployModuleTx).toBeUndefined();
  });
});

// --------------------------------------------------- rebuilding an entry

describe('firstHeightWhere', () => {
  it('finds the first height of a monotone predicate with few reads', async () => {
    const asked: bigint[] = [];
    const at = (h: bigint) => {
      asked.push(h);
      return Promise.resolve(h >= 51_037_877n);
    };
    expect(await firstHeightWhere(0n, 60_000_000n, at)).toBe(51_037_877n);
    expect(asked.length).toBeLessThanOrEqual(28);
    expect(await firstHeightWhere(0n, 10n, () => Promise.resolve(true))).toBe(0n);
    expect(await firstHeightWhere(0n, 10n, () => Promise.resolve(false))).toBeNull();
  });
});

const summary = (fields: Record<string, unknown>): BlockItemSummary =>
  ({
    type: TransactionSummaryType.AccountTransaction,
    index: 0n,
    hash: TransactionHash.fromHexString('ee'.repeat(32)),
    sender: AccountAddress.fromBase58(ADMIN),
    cost: 0n,
    ...fields,
  }) as unknown as BlockItemSummary;

describe('findUpgradeTx and findModuleDeployTx', () => {
  it('find the upgrade of the instance and the module deployment in a block', () => {
    const other = summary({ transactionType: TransactionKindString.Update, hash: TransactionHash.fromHexString('11'.repeat(32)), events: [updated('settleTab', account(ADMIN))] });
    const up = summary({ transactionType: TransactionKindString.Update, events: upgradeTrace() });
    expect(findUpgradeTx([null, other, up], { bureau: BUREAU, from: OLD, to: NEW })).toEqual({ hash: 'ee'.repeat(32), sender: ADMIN });
    expect(findUpgradeTx([other, up], { bureau: ContractAddress.create(1n, 0n), from: OLD, to: NEW })).toBeNull();
    expect(findUpgradeTx([up], { bureau: BUREAU, from: NEW, to: OLD })).toBeNull();
    const deploy = summary({ transactionType: TransactionKindString.DeployModule, moduleDeployed: { tag: TransactionEventTag.ModuleDeployed, contents: NEW } });
    expect(findModuleDeployTx([other, deploy], NEW)).toEqual({ hash: 'ee'.repeat(32), sender: ADMIN });
    expect(findModuleDeployTx([deploy], OLD)).toBeNull();
  });
});

/**
 * A chain for rebuildUpgradeEntry: the instance exists from height 20 on module OLD (deployed at
 * 10); NEW is deployed at 30 and installed at 40 (the newest recorded upgrade); at 60 the instance
 * goes back to OLD (a rollback, as under "The way back" in the runbook), which was not recorded.
 */
function rollbackChain(top = 70n) {
  const hash = (h: bigint) => h.toString(16).padStart(2, '0').repeat(32);
  const moduleAt = (h: bigint): string | null => (h < 20n ? null : h >= 40n && h < 60n ? NEW : OLD);
  const blocks = new Map<bigint, BlockItemSummary[]>([
    [10n, [summary({ hash: TransactionHash.fromHexString(hash(10n)), transactionType: TransactionKindString.DeployModule, moduleDeployed: { tag: TransactionEventTag.ModuleDeployed, contents: OLD } })]],
    [30n, [summary({ hash: TransactionHash.fromHexString(hash(30n)), transactionType: TransactionKindString.DeployModule, moduleDeployed: { tag: TransactionEventTag.ModuleDeployed, contents: NEW } })]],
    [40n, [summary({ hash: TransactionHash.fromHexString(hash(40n)), transactionType: TransactionKindString.Update, events: upgradeTrace(OLD, NEW) })]],
    [60n, [summary({ hash: TransactionHash.fromHexString(hash(60n)), transactionType: TransactionKindString.Update, events: upgradeTrace(NEW, OLD) })]],
  ]);
  const asked: bigint[] = [];
  const reads: HeightReads = {
    instanceModuleAt: (h) => {
      asked.push(h);
      return Promise.resolve(h <= top ? moduleAt(h) : null);
    },
    moduleExistsAt: (ref, h) => Promise.resolve(ref === OLD ? h >= 10n : ref === NEW ? h >= 30n : false),
    summariesAt: (h) => Promise.resolve(blocks.get(h) ?? []),
    slotTimeAt: (h) => Promise.resolve(new Date(Date.UTC(2026, 11, 1) + Number(h) * 1000).toISOString()),
    heightOfTx: (tx) => Promise.resolve([10n, 30n, 40n, 60n].find((h) => hash(h) === tx) ?? null),
  };
  return { hash, reads, asked, moduleAt };
}

describe('rebuildUpgradeEntry', () => {
  it('finds a rollback above the newest recorded upgrade, with no deploy transaction', async () => {
    const { hash, reads } = rollbackChain();
    const rebuilt = await rebuildUpgradeEntry({ upgradeTx: hash(40n) }, { bureau: BUREAU, from: NEW, to: OLD, admin: ADMIN }, 70n, reads);
    expect(rebuilt.height).toBe(60n);
    expect(rebuilt.entry).toEqual({ from: NEW, to: OLD, upgradeDeployModuleTx: null, upgradeTx: hash(60n), upgradedAt: '2026-12-01T00:01:00.000Z' });
    // OLD was deployed at 10, long before: not this upgrade's deployment.
    expect(rebuilt.deploy).toBeNull();
    expect(rebuilt.sender).toBe(ADMIN);
  });
  it('is needed: a search from height 0 lands on the instance creation and finds no upgrade there', async () => {
    const { reads, moduleAt } = rollbackChain();
    // "Runs OLD" is true at 20-39, false at 40-59 and true again from 60.
    expect(await firstHeightWhere(0n, 70n, async (h) => moduleAt(h) === OLD)).toBe(20n);
    expect(findUpgradeTx(await reads.summariesAt(20n), { bureau: BUREAU, from: NEW, to: OLD })).toBeNull();
  });
  it('records the deployment of a module first deployed after the newest recorded upgrade', async () => {
    // The first upgrade (OLD -> NEW at 40) rebuilt from a record that names no upgrade yet.
    const { hash, reads } = rollbackChain(50n);
    const rebuilt = await rebuildUpgradeEntry({}, { bureau: BUREAU, from: OLD, to: NEW, admin: ADMIN }, 50n, reads);
    expect(rebuilt.entry).toEqual({ from: OLD, to: NEW, upgradeDeployModuleTx: hash(30n), upgradeTx: hash(40n), upgradedAt: '2026-12-01T00:00:40.000Z' });
    // A deployment sent by someone else is found but not recorded.
    const stranger = AccountAddress.toBase58(AccountAddress.fromBuffer(new Uint8Array(32).fill(7).buffer));
    const byStranger = await rebuildUpgradeEntry({}, { bureau: BUREAU, from: OLD, to: NEW, admin: stranger }, 50n, reads);
    expect(byStranger.deploy?.hash).toBe(hash(30n));
    expect(byStranger.entry.upgradeDeployModuleTx).toBeNull();
  });
  it('throws when the recorded upgrade is not on chain or no upgrade is found', async () => {
    const { reads } = rollbackChain();
    await expect(rebuildUpgradeEntry({ upgradeTx: 'ff'.repeat(32) }, { bureau: BUREAU, from: NEW, to: OLD, admin: ADMIN }, 70n, reads)).rejects.toThrow(/not finalized/);
    // Before the rollback finalized, the instance never runs OLD above the recorded upgrade.
    const early = rollbackChain(55n);
    await expect(rebuildUpgradeEntry({ upgradeTx: early.hash(40n) }, { bureau: BUREAU, from: NEW, to: OLD, admin: ADMIN }, 55n, early.reads)).rejects.toThrow(/no block in \[41, 55\]/);
  });
});

describe('energy and follow-ups', () => {
  it('sends twice the dry run, at least 10,000 NRG above it', () => {
    expect(maxEnergyFor(1_612n)).toBe(11_612n);
    expect(maxEnergyFor(20_000n)).toBe(40_000n);
  });
  it('names the topology pin, the indexer and the source link', () => {
    const text = followUps(NEW).join('\n');
    expect(text).toMatch(/BUREAU_MODULE/);
    expect(text).toMatch(/indexer/);
    expect(text).toMatch(/source link/);
    expect(followUps(NEW, 'docs/deployments/verifiable-build-v2.json').join('\n')).toMatch(/verifiable-build-v2\.json/);
  });
});
