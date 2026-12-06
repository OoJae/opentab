/**
 * Moves the live tab_bureau instance to another module with the admin `upgrade` entrypoint, sent
 * by DEPLOYER (the admin), and checks that only the module changed. The steps around it are in
 * docs/runbooks/bureau-upgrade.md.
 *
 *   pnpm exec tsx scripts/testnet/upgrade-bureau.ts [<module.wasm.v1>]             dry run (no key)
 *   pnpm exec tsx scripts/testnet/upgrade-bureau.ts [<module.wasm.v1>] --execute   sends
 *     [--source <archive.tar>]              the module's source archive (default: the recorded path)
 *     [--save-onchain-module <file>]        also write the running module's bytes (getModuleSource)
 *     [--build-record <file.json>]          the build record of the new module (default:
 *                                           docs/deployments/verifiable-build.json)
 *
 * The default module is the `module.path` of docs/deployments/verifiable-build.json (today
 * contracts/tab_bureau/target/verifiable/tab_bureau-sourcelink.wasm.v1). The module must be the
 * one that record names, and carry its build info (image and source archive hash). The source
 * archive on disk must hash to the recorded `sourceArchive.sha256`, and the record must hold a
 * `cargo concordium verify-build` run with exit code 0 for this module's file and that archive.
 *
 * Both modes check that the node's genesis is the testnet genesis. They read the instance from
 * docs/deployments/testnet.json and check that it runs the recorded module, that its `config` view
 * returns the recorded init bytes and that its admin is the record's `admin`. They read every
 * view: config, each line and tab, the sellers, the standing keys, capOf and check_spend. When the
 * module is already on chain, they dry-run `upgrade` with invokeContract (invoker: the record's
 * admin), and dry-run one migrate probe per view read: an `upgrade` whose migrate call is that
 * view, so the NEW module reads the live state of every line, tab, seller and standing key. A
 * module that cannot read the state fails its probes (the bureau answers NotFound). The probes
 * reach only what a view returns: the stored maps `steppers`, `used_terms` and `used_agreements`
 * have no view, and only the state test in contracts/tab_bureau_props/tests/upgrade_state.rs
 * checks that the new module still reads them. The dry run reads no key and sends nothing.
 * --save-onchain-module writes the running module as a .wasm.v1 file for that state test.
 *
 * --execute reads DEPLOYER's wallet export by path (OPENTAB_KEYS_DIR, default ~/opentab-keys;
 * never printed) and checks that it is the record's admin. It deploys the module (skipped when it
 * is already on chain; `moduleHashAlreadyExists` is fine), checks that the on-chain module bytes
 * equal the local file, reads every view again and runs the dry run and one probe per view read
 * (so records created meanwhile are probed too), sends `upgrade` (migrate: None)
 * and waits for finalization. As soon as getInstanceInfo at the upgrade's block names the new
 * module, it writes docs/deployments/testnet.json (every other field is kept). Then it checks:
 *   - the transaction logged Upgraded <old> -> <new> for the instance and the contract's own
 *     ParamsChanged { what: 4 }, and moved no CCD;
 *   - every view returns the same bytes at the end of the upgrade's block (new module) as at the
 *     end of the block before it (old module);
 *   - the `config` view still returns exactly the init parameter bytes of the record;
 *   - the instance holds 0 CCD, getInstanceInfo names the new module, and the entrypoints are the same;
 *   - getModuleSource of the new module equals the local module bytes.
 * It exits 1 if any check failed, and prints the follow-ups (topology pin, indexer, release).
 *
 * A rerun after the upgrade finalized but before the record was written (a crash, a lost
 * connection) finds the instance on the new module while the record names the old one. It then
 * rebuilds the entry from the chain: it finds the upgrade's block by a binary search over
 * getInstanceInfo, the Upgraded event in that block's transactions, and the module's deployment
 * the same way, and writes the record. It sends nothing. Both searches start at the newest
 * recorded upgrade (record.upgradeTx), so a rollback to a module the instance ran before is found
 * too, and a module deployed before that upgrade is recorded with no deploy transaction.
 *
 * Transaction hashes are the node's. Each one is also recomputed as SHA-256 of the serialized
 * block item (web-sdk 12's getAccountTransactionHash leaves out the kind byte).
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import {
  AccountAddress,
  type AccountSigner,
  BlockHash,
  buildAccountSigner,
  CcdAmount,
  ContractAddress,
  convertEnergyToMicroCcd,
  Energy,
  getEnergyCost,
  AccountTransactionType,
  ModuleReference,
  Parameter,
  parseWallet,
  ReceiveName,
  SequenceNumber,
  Transaction,
  TransactionEventTag,
  TransactionExpiry,
  TransactionHash,
  TransactionKindString,
  TransactionStatusEnum,
  TransactionSummaryType,
  type BlockItemSummary,
  type ContractTraceEvent,
  type InvokeContractResult,
} from '@concordium/web-sdk';
import { ConcordiumGRPCNodeClient, credentials } from '@concordium/web-sdk/nodejs';
import {
  accountAddressFromBase58,
  BUREAU_CONTRACT_NAME,
  bytesEqual,
  decodeBureauEvent,
  decodeConfigResult,
  decodeLineOfResult,
  decodeTabOfResult,
  encodeCapOfParams,
  encodeCheckSpendParams,
  encodeLineOfParams,
  encodeSellerOfParams,
  encodeStandingKey,
  encodeStandingOfParams,
  encodeTabOfParams,
  encodeUpgradeParams,
  fromHex,
  PARAMS_CHANGED_WHAT,
  sha256,
  type StandingKey,
  TESTNET_GENESIS_HEX,
  toHex,
} from '@opentab/codec';

const REPO = resolve(import.meta.dirname, '..', '..');
const RECORD_PATH = join(REPO, 'docs', 'deployments', 'testnet.json');
/** The build record of the new module unless --build-record names another, repository-relative. */
export const DEFAULT_BUILD_RECORD = 'docs/deployments/verifiable-build.json';
const CI_RECORD_PATH = join(REPO, 'docs', 'deployments', 'testnet-ci.json');
const KEYS = process.env.OPENTAB_KEYS_DIR ?? join(homedir(), 'opentab-keys');
export const EXPLORER = 'https://ccdexplorer.io/testnet';
/** Upper bound on the ids probed by lineOf / tabOf (the ids are sequential from 0). */
const MAX_IDS = 10_000n;

// ---------------------------------------------------------------------------
// Pure parts (tested in scripts/testnet/test/upgrade-bureau.test.ts)

export interface DeploymentRecord {
  instance: { index: string; subindex: string };
  moduleRef: string;
  verifiableBuild: boolean;
  admin: string;
  config: { initParameterHex: string };
  previousModuleRefs?: string[];
  /** Every upgrade, oldest first; the top-level upgrade fields repeat the newest. */
  upgrades?: UpgradeEntry[];
  explorer?: Record<string, string>;
  [field: string]: unknown;
}
export interface UpgradeEntry {
  from: string;
  to: string;
  upgradeDeployModuleTx: string | null;
  upgradeTx: string;
  upgradedAt: string;
}
export interface BuildRecord {
  image: { reference: string; digest: string };
  sourceArchive: { path?: string; sha256: string };
  module: { path?: string; moduleRef: string };
  moduleWithoutSourceLink?: { path?: string; moduleRef: string };
  verifyBuild?: unknown;
}

export interface CliOptions {
  execute: boolean;
  module: string | undefined;
  source: string | undefined;
  saveOnchainModule: string | undefined;
  buildRecord: string | undefined;
}

export class UsageError extends Error {}

export const USAGE =
  'usage: upgrade-bureau.ts [<module.wasm.v1>] [--source <archive.tar>] [--save-onchain-module <file>] [--build-record <file.json>] [--execute]';

export function parseCli(argv: string[]): CliOptions {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        execute: { type: 'boolean', default: false },
        source: { type: 'string' },
        'save-onchain-module': { type: 'string' },
        'build-record': { type: 'string' },
      },
      strict: true,
    });
  } catch (e) {
    throw new UsageError(`${e instanceof Error ? e.message : String(e)}\n${USAGE}`);
  }
  if (parsed.positionals.length > 1) throw new UsageError(USAGE);
  return {
    execute: parsed.values.execute === true,
    module: parsed.positionals[0],
    source: parsed.values.source,
    saveOnchainModule: parsed.values['save-onchain-module'],
    buildRecord: parsed.values['build-record'],
  };
}

/** The Wasm of a versioned module (.wasm.v1): version u32 BE, length u32 BE, Wasm. */
export function wasmOfVersioned(bytes: Uint8Array): { version: number; wasm: Uint8Array } {
  if (bytes.length < 8) throw new Error('module file too short');
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = dv.getUint32(0);
  const length = dv.getUint32(4);
  if (length !== bytes.length - 8) throw new Error(`module length field ${length} != ${bytes.length - 8}`);
  return { version, wasm: bytes.subarray(8) };
}

/** The versioned module file of `wasm` (the inverse of {@link wasmOfVersioned}); its SHA-256 is the module ref. */
export function versionedModule(wasm: Uint8Array, version = 1): Uint8Array {
  const out = new Uint8Array(8 + wasm.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, version);
  dv.setUint32(4, wasm.length);
  out.set(wasm, 8);
  return out;
}

export function customSections(wasm: Uint8Array): Map<string, Uint8Array> {
  const leb = (pos: number): [number, number] => {
    let result = 0;
    let shift = 0;
    for (;;) {
      const b = wasm[pos++];
      if (b === undefined) throw new Error('truncated Wasm');
      result += (b & 0x7f) * 2 ** shift;
      if ((b & 0x80) === 0) return [result, pos];
      shift += 7;
    }
  };
  if (toHex(wasm.subarray(0, 8)) !== '0061736d01000000') throw new Error('not a Wasm module');
  const out = new Map<string, Uint8Array>();
  let pos = 8;
  while (pos < wasm.length) {
    const id = wasm[pos++];
    const [size, start] = leb(pos);
    const body = wasm.subarray(start, start + size);
    if (id === 0) {
      let p = 0;
      let nameLength = 0;
      let shift = 0;
      for (;;) {
        const b = body[p++];
        if (b === undefined) throw new Error('truncated custom section');
        nameLength += (b & 0x7f) * 2 ** shift;
        if ((b & 0x80) === 0) break;
        shift += 7;
      }
      out.set(new TextDecoder().decode(body.subarray(p, p + nameLength)), body.subarray(p + nameLength));
    }
    pos = start + size;
  }
  return out;
}

export const indexOf = (haystack: Uint8Array, needle: Uint8Array): number => {
  outer: for (let i = 0; i + needle.length <= haystack.length; i++) {
    for (let j = 0; j < needle.length; j++) if (haystack[i + j] !== needle[j]) continue outer;
    return i;
  }
  return -1;
};

const sha256Hex = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex');

/**
 * Checks a module file against the build record: version 1, a concordium-build-info section, the
 * module ref the record names, and the recorded image and archive hash in that build info.
 * Returns the module ref and its Wasm, or throws.
 */
export function checkModuleFile(fileBytes: Uint8Array, buildRecord: BuildRecord, label = 'the module', buildRecordFile = DEFAULT_BUILD_RECORD): { ref: string; wasm: Uint8Array } {
  const ref = sha256Hex(fileBytes);
  const { version, wasm } = wasmOfVersioned(fileBytes);
  if (version !== 1) throw new Error(`${label}: module version ${version}, expected 1`);
  const buildInfo = customSections(wasm).get('concordium-build-info');
  if (buildInfo === undefined) throw new Error(`${label} carries no concordium-build-info section: not a verifiable build`);
  if (buildRecord.module.moduleRef !== ref) {
    throw new Error(`${buildRecordFile} records module ${buildRecord.module.moduleRef}, ${label} is ${ref}`);
  }
  if (indexOf(buildInfo, new TextEncoder().encode(buildRecord.image.reference)) < 0) {
    throw new Error(`${label}'s build info does not name the image ${buildRecord.image.reference}`);
  }
  if (indexOf(buildInfo, fromHex(buildRecord.sourceArchive.sha256, 32)) < 0) {
    throw new Error(`${label}'s build info does not carry the archive hash ${buildRecord.sourceArchive.sha256}`);
  }
  return { ref, wasm };
}

/** Whether the source archive's bytes hash to the recorded `sourceArchive.sha256` (the hash the build info carries). */
export function archiveMatches(archive: Uint8Array, buildRecord: BuildRecord): boolean {
  return sha256Hex(archive) === buildRecord.sourceArchive.sha256.toLowerCase();
}

/** The module file the build record names for `ref`, or null. */
export function recordedModulePath(buildRecord: BuildRecord, ref: string): string | null {
  for (const m of [buildRecord.module, buildRecord.moduleWithoutSourceLink]) {
    if (m !== undefined && m.moduleRef === ref && typeof m.path === 'string') return m.path;
  }
  return null;
}

/** The value after `flag` in a shell command line, or undefined. */
function flagValue(command: string, flag: string): string | undefined {
  const words = command.split(/\s+/);
  const i = words.indexOf(flag);
  return i >= 0 ? words[i + 1] : undefined;
}

/**
 * A `cargo concordium verify-build` run recorded in the build record (anywhere under
 * `verifyBuild`) with exit code 0, for the module file the record names for `ref` and the recorded
 * source archive. Null when there is none: verify-build has not been run (or recorded) for this module.
 */
export function verifyBuildFor(buildRecord: BuildRecord, ref: string): { command: string; ranAt: string | null } | null {
  const modulePath = recordedModulePath(buildRecord, ref);
  const archivePath = buildRecord.sourceArchive.path;
  if (modulePath === null || archivePath === undefined) return null;
  const found: { command: string; ranAt: string | null }[] = [];
  const walk = (v: unknown): void => {
    if (v === null || typeof v !== 'object') return;
    if (Array.isArray(v)) {
      v.forEach(walk);
      return;
    }
    const o = v as Record<string, unknown>;
    const command = o.command;
    if (
      typeof command === 'string' &&
      /\bcargo concordium verify-build\b/.test(command) &&
      o.exitCode === 0 &&
      flagValue(command, '--module') === modulePath &&
      flagValue(command, '--source') === archivePath
    ) {
      found.push({ command, ranAt: typeof o.ranAt === 'string' ? o.ranAt : null });
    }
    Object.values(o).forEach(walk);
  };
  walk(buildRecord.verifyBuild);
  return found[0] ?? null;
}

export function differences(a: Map<string, string>, b: Map<string, string>): string[] {
  const keys = new Set([...a.keys(), ...b.keys()]);
  return [...keys].filter((k) => a.get(k) !== b.get(k)).map((k) => `${k}: ${a.get(k) ?? '(not read)'} -> ${b.get(k) ?? '(not read)'}`);
}

export interface Check {
  ok: boolean;
  what: string;
}

export interface UpgradeExpectation {
  bureau: ContractAddress.Type;
  from: string;
  to: string;
  /** The account that sends (or, in a dry run, invokes) `upgrade`. */
  admin: string;
  /** The view a migrate probe calls on the new module, or undefined for `migrate: None`. */
  migrate?: string;
}

const json = (v: unknown): string => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x));

/**
 * The checks on the trace of an upgrade (dry run, probe or finalized): exactly one Upgraded from ->
 * to for the instance; the bureau logged exactly ParamsChanged { what: 4 }; Resumed with success;
 * `tab_bureau.upgrade` updated once, by the admin, with 0 CCD (and, for a probe, the view called
 * once on the instance with 0 CCD, plus any reads of other contracts that view makes, such as
 * check_spend's registry calls); no CCD transferred. A plain upgrade calls nothing else.
 * contracts/tab_bureau_props/tests/upgrade_state.rs pins these traces on the real module.
 */
export function upgradeTraceChecks(events: readonly ContractTraceEvent[], e: UpgradeExpectation, label: string): Check[] {
  const isBureau = (a: ContractAddress.Type): boolean => ContractAddress.equals(a, e.bureau);
  const bureauText = `<${e.bureau.index},${e.bureau.subindex}>`;
  const checks: Check[] = [];
  const upgraded = events.filter((ev) => ev.tag === TransactionEventTag.Upgraded);
  const u = upgraded[0];
  checks.push({
    ok: upgraded.length === 1 && u?.tag === TransactionEventTag.Upgraded && isBureau(u.address) && u.from === e.from && u.to === e.to,
    what: `${label}: Upgraded ${bureauText} ${e.from.slice(0, 8)}… -> ${e.to.slice(0, 8)}… (${json(upgraded.map((ev) => (ev.tag === TransactionEventTag.Upgraded ? { from: ev.from, to: ev.to } : null)))})`,
  });
  const logged = events.flatMap((ev) =>
    (ev.tag === TransactionEventTag.Interrupted || ev.tag === TransactionEventTag.Updated) && isBureau(ev.address)
      ? ev.events.map((x) => decodeBureauEvent(new Uint8Array(x.buffer)))
      : [],
  );
  checks.push({
    ok: logged.length === 1 && logged[0]?.type === 'ParamsChanged' && logged[0].what === PARAMS_CHANGED_WHAT.upgrade,
    what: `${label}: the bureau logged exactly ParamsChanged { what: ${PARAMS_CHANGED_WHAT.upgrade} } (${json(logged)})`,
  });
  const resumed = events.filter((ev) => ev.tag === TransactionEventTag.Resumed);
  checks.push({
    ok: resumed.length > 0 && resumed.every((ev) => ev.tag === TransactionEventTag.Resumed && ev.success),
    what: `${label}: Resumed with success after the upgrade`,
  });
  const updated = events.filter((ev) => ev.tag === TransactionEventTag.Updated);
  // A probe's view may read other contracts (check_spend calls the registries' agentOf and
  // ownerOfKey); those calls are Updated events on the registries, never on the bureau.
  const onBureau = updated.filter((ev) => ev.tag === TransactionEventTag.Updated && isBureau(ev.address));
  const named = (name: string) => onBureau.filter((ev) => ev.tag === TransactionEventTag.Updated && ReceiveName.toString(ev.receiveName) === `${BUREAU_CONTRACT_NAME}.${name}`);
  const up = named('upgrade');
  const top = up[0];
  checks.push({
    ok:
      up.length === 1 &&
      top?.tag === TransactionEventTag.Updated &&
      isBureau(top.address) &&
      top.amount.microCcdAmount === 0n &&
      top.instigator.type === 'AddressAccount' &&
      AccountAddress.toBase58(top.instigator.address) === e.admin,
    what: `${label}: Updated tab_bureau.upgrade by the admin with 0 CCD`,
  });
  if (e.migrate === undefined) {
    checks.push({ ok: updated.length === 1, what: `${label}: no other contract call (${updated.length} Updated)` });
  } else {
    const probe = named(e.migrate);
    const p = probe[0];
    checks.push({
      ok: onBureau.length === 2 && probe.length === 1 && p?.tag === TransactionEventTag.Updated && p.amount.microCcdAmount === 0n,
      what: `${label}: the new module ran tab_bureau.${e.migrate} on the instance`,
    });
    const elsewhere = updated.filter((ev) => ev.tag === TransactionEventTag.Updated && !isBureau(ev.address));
    checks.push({
      ok: elsewhere.every((ev) => ev.tag === TransactionEventTag.Updated && ev.amount.microCcdAmount === 0n && ev.instigator.type === 'AddressContract' && isBureau(ev.instigator.address)),
      what: `${label}: other contracts were only read by the bureau, with 0 CCD (${elsewhere.length} calls)`,
    });
  }
  checks.push({ ok: !events.some((ev) => ev.tag === TransactionEventTag.Transferred), what: `${label}: no CCD transferred` });
  return checks;
}

/** One view call of a snapshot: its label, entrypoint and parameter. */
export interface ViewCall {
  key: string;
  method: string;
  param: Uint8Array;
}

/** The `upgrade` parameter of a migrate probe: upgrade to `newRef`, then call the view on the instance. */
export function probeParam(newRef: string, call: ViewCall): Uint8Array {
  return encodeUpgradeParams({ module: fromHex(newRef, 32), migrate: { entrypoint: call.method, parameter: call.param } });
}

/**
 * docs/deployments/testnet.json after an upgrade: the new module and the upgrade's transactions
 * at the top level, the old module appended to previousModuleRefs, and the upgrade appended to
 * `upgrades` once (a rerun with the same upgradeTx adds nothing). A record from before `upgrades`
 * existed keeps its one earlier upgrade as the first entry. Every other field is kept.
 */
export function recordAfterUpgrade(record: DeploymentRecord, entry: UpgradeEntry, buildRecord: BuildRecord, explorer = EXPLORER, buildRecordFile = DEFAULT_BUILD_RECORD): DeploymentRecord {
  const previous = Array.isArray(record.previousModuleRefs) ? record.previousModuleRefs : [];
  const earlier: UpgradeEntry[] = Array.isArray(record.upgrades)
    ? record.upgrades
    : typeof record.upgradeTx === 'string' && previous.length > 0
      ? [
          {
            from: previous[0] as string,
            to: entry.from,
            upgradeDeployModuleTx: typeof record.upgradeDeployModuleTx === 'string' ? record.upgradeDeployModuleTx : null,
            upgradeTx: record.upgradeTx,
            upgradedAt: typeof record.upgradedAt === 'string' ? record.upgradedAt : '',
          },
        ]
      : [];
  const upgrades = earlier.some((u) => u.upgradeTx === entry.upgradeTx) ? earlier : [...earlier, entry];
  const explorerLinks: Record<string, string> = { ...(record.explorer ?? {}), module: `${explorer}/module/${entry.to}` };
  if (entry.upgradeDeployModuleTx !== null) explorerLinks.upgradeDeployModuleTx = `${explorer}/transaction/${entry.upgradeDeployModuleTx}`;
  else delete explorerLinks.upgradeDeployModuleTx;
  explorerLinks.upgradeTx = `${explorer}/transaction/${entry.upgradeTx}`;
  return {
    ...record,
    moduleRef: entry.to,
    verifiableBuild: true,
    explorer: explorerLinks,
    previousModuleRefs: previous.includes(entry.from) ? previous : [...previous, entry.from],
    upgradeDeployModuleTx: entry.upgradeDeployModuleTx,
    upgradeTx: entry.upgradeTx,
    upgradedAt: entry.upgradedAt,
    upgrades,
    verifiableBuildImage: buildRecord.image.reference,
    verifiableBuildImageDigest: buildRecord.image.digest,
    verifiableBuildSourceArchiveSha256: buildRecord.sourceArchive.sha256,
    verifiableBuildRecord: buildRecordFile,
  };
}

/**
 * The least height in [lo, hi] where `pred` holds, for a predicate that is false and then true
 * (a module that exists, an instance that runs a module); null when it does not hold at `hi`.
 */
export async function firstHeightWhere(lo: bigint, hi: bigint, pred: (height: bigint) => Promise<boolean>): Promise<bigint | null> {
  if (hi < lo || !(await pred(hi))) return null;
  let low = lo;
  let high = hi;
  while (low < high) {
    const mid = low + (high - low) / 2n;
    if (await pred(mid)) high = mid;
    else low = mid + 1n;
  }
  return low;
}

type MaybeSummary = BlockItemSummary | null | undefined;

/** The account transaction in `summaries` whose trace upgrades `bureau` from -> to, or null. */
export function findUpgradeTx(summaries: readonly MaybeSummary[], e: { bureau: ContractAddress.Type; from: string; to: string }): { hash: string; sender: string } | null {
  for (const s of summaries) {
    if (s?.type !== TransactionSummaryType.AccountTransaction || s.transactionType !== TransactionKindString.Update) continue;
    const hit = s.events.some(
      (ev) => ev?.tag === TransactionEventTag.Upgraded && ContractAddress.equals(ev.address, e.bureau) && ev.from === e.from && ev.to === e.to,
    );
    if (hit) return { hash: TransactionHash.toHexString(s.hash), sender: AccountAddress.toBase58(s.sender) };
  }
  return null;
}

/** The account transaction in `summaries` that deployed module `ref`, or null. */
export function findModuleDeployTx(summaries: readonly MaybeSummary[], ref: string): { hash: string; sender: string } | null {
  for (const s of summaries) {
    if (s?.type !== TransactionSummaryType.AccountTransaction || s.transactionType !== TransactionKindString.DeployModule) continue;
    if (s.moduleDeployed.contents === ref) return { hash: TransactionHash.toHexString(s.hash), sender: AccountAddress.toBase58(s.sender) };
  }
  return null;
}

/** Chain reads by block height, for {@link rebuildUpgradeEntry}. */
export interface HeightReads {
  /** The module the instance runs at the end of block `height`, or null when it does not exist yet. */
  instanceModuleAt(height: bigint): Promise<string | null>;
  /** Whether module `ref` is on chain at the end of block `height`. */
  moduleExistsAt(ref: string, height: bigint): Promise<boolean>;
  /** The transaction summaries of block `height`. */
  summariesAt(height: bigint): Promise<MaybeSummary[]>;
  /** The slot time of block `height`, as an ISO 8601 string. */
  slotTimeAt(height: bigint): Promise<string>;
  /** The height of the block holding the finalized transaction `hash`, or null when there is none. */
  heightOfTx(hash: string): Promise<bigint | null>;
}

export interface RebuiltUpgrade {
  entry: UpgradeEntry;
  /** The upgrade's block height and sender. */
  height: bigint;
  sender: string;
  /** The deployment of `to` after the newest recorded upgrade, whoever sent it, or null. */
  deploy: { hash: string; sender: string } | null;
}

/**
 * Rebuilds the record entry of an upgrade from -> to that finalized without being recorded. The
 * searches start at the newest recorded upgrade (`record.upgradeTx`; height 0 when there is
 * none): before it the instance may have run `to` already (a rollback, as under "The way back" in
 * docs/runbooks/bureau-upgrade.md), so "the instance runs `to`" is false and then true only from
 * there on. A deployment of `to` at or before that upgrade belongs to an earlier upgrade and is
 * not recorded, as a normal --execute run records none for a module already on chain; neither is
 * a deployment sent by anyone but the admin. Throws when the upgrade cannot be found.
 */
export async function rebuildUpgradeEntry(
  record: Readonly<Record<string, unknown>>,
  e: { bureau: ContractAddress.Type; from: string; to: string; admin: string },
  top: bigint,
  reads: HeightReads,
): Promise<RebuiltUpgrade> {
  let floor = 0n;
  if (typeof record.upgradeTx === 'string') {
    const h = await reads.heightOfTx(record.upgradeTx);
    if (h === null) throw new Error(`the recorded upgradeTx ${record.upgradeTx} is not finalized on this chain`);
    floor = h;
  }
  const lo = typeof record.upgradeTx === 'string' ? floor + 1n : 0n;
  const height = await firstHeightWhere(lo, top, async (h) => (await reads.instanceModuleAt(h)) === e.to);
  if (height === null) throw new Error(`no block in [${lo}, ${top}] where the instance runs ${e.to}`);
  const found = findUpgradeTx(await reads.summariesAt(height), e);
  if (found === null) {
    throw new Error(`block ${height} has no Upgraded ${e.from.slice(0, 8)}… -> ${e.to.slice(0, 8)}… for <${e.bureau.index},${e.bureau.subindex}>`);
  }
  // From the newest recorded upgrade's block: a module already there was deployed before it.
  const deployHeight = await firstHeightWhere(floor, height, (h) => reads.moduleExistsAt(e.to, h));
  const deployedBefore = lo > 0n && deployHeight === floor;
  const deploy = deployHeight === null || deployedBefore ? null : findModuleDeployTx(await reads.summariesAt(deployHeight), e.to);
  return {
    entry: {
      from: e.from,
      to: e.to,
      upgradeDeployModuleTx: deploy !== null && deploy.sender === e.admin ? deploy.hash : null,
      upgradeTx: found.hash,
      upgradedAt: await reads.slotTimeAt(height),
    },
    height,
    sender: found.sender,
    deploy,
  };
}

/** The energy limit of the upgrade: twice the dry run, and at least 10,000 NRG above it. */
export function maxEnergyFor(used: bigint): bigint {
  return used * 2n > used + 10_000n ? used * 2n : used + 10_000n;
}

/** What is left to do by hand after the upgrade (docs/runbooks/bureau-upgrade.md, after the upgrade). */
export function followUps(newRef: string, buildRecordFile = DEFAULT_BUILD_RECORD): string[] {
  return [
    `commit docs/deployments/testnet.json and ${buildRecordFile} (module ${newRef.slice(0, 8)}…)`,
    `pin the module in infra/railway/topology.ts (BUREAU_MODULE / EXPECTED_BUREAU_MODULE) and redeploy the indexer, which reports degraded until then`,
    `publish the source archive at the module's source link (release asset), then check CCDExplorer shows the module as verified`,
    `run the nightly testnet suite once by hand`,
  ];
}

// ---------------------------------------------------------------------------
// The run

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const arrayBuffer = (b: Uint8Array): ArrayBuffer => {
  const copy = new Uint8Array(b.length);
  copy.set(b);
  return copy.buffer;
};
const errorText = (e: unknown): string => `${(e as { code?: unknown } | null)?.code ?? ''} ${e instanceof Error ? e.message : String(e)}`;
const isNotFound = (e: unknown): boolean => /NOT_FOUND|not found/i.test(errorText(e));

/** Read-only node calls are asked again after a transport error; sends never are. */
async function read<T>(fn: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      const transient = /UNAVAILABLE|DEADLINE_EXCEEDED|RESOURCE_EXHAUSTED|No connection established|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up|RST_STREAM/i.test(errorText(e));
      if (!transient || attempt >= 6) throw e;
      await sleep(2_000 * attempt);
    }
  }
}

/** The module `ref` at the end of `block` (default: the last finalized block), or null when it is not on chain there. */
async function moduleSourceAt(client: ConcordiumGRPCNodeClient, ref: string, block?: BlockHash.Type): Promise<Uint8Array | null> {
  try {
    const source = await read(() => client.getModuleSource(ModuleReference.fromHexString(ref), block));
    if (source.version !== 1) throw new Error(`module ${ref} is version ${source.version}`);
    return new Uint8Array(source.source);
  } catch (e) {
    if (isNotFound(e)) return null;
    throw e;
  }
}

async function blockAtHeight(client: ConcordiumGRPCNodeClient, height: bigint): Promise<BlockHash.Type | null> {
  const blocks = await read(() => client.getBlocksAtHeight(height));
  return blocks[0] ?? null;
}

async function blockSummariesOf(client: ConcordiumGRPCNodeClient, block: BlockHash.Type): Promise<MaybeSummary[]> {
  return read(async () => {
    const out: MaybeSummary[] = [];
    for await (const s of client.getBlockTransactionEvents(block)) out.push(s);
    return out;
  });
}

/** {@link HeightReads} from a node (read-only calls, asked again after a transport error). */
export function nodeHeightReads(client: ConcordiumGRPCNodeClient, bureau: ContractAddress.Type): HeightReads {
  const mustBlockAt = async (h: bigint): Promise<BlockHash.Type> => {
    const b = await blockAtHeight(client, h);
    if (b === null) throw new Error(`no block at height ${h}`);
    return b;
  };
  return {
    instanceModuleAt: async (h) => {
      const b = await blockAtHeight(client, h);
      if (b === null) return null;
      try {
        return ModuleReference.toHexString((await read(() => client.getInstanceInfo(bureau, b))).sourceModule);
      } catch (e) {
        if (isNotFound(e)) return null;
        throw e;
      }
    },
    moduleExistsAt: async (ref, h) => {
      const b = await blockAtHeight(client, h);
      return b !== null && (await moduleSourceAt(client, ref, b)) !== null;
    },
    summariesAt: async (h) => blockSummariesOf(client, await mustBlockAt(h)),
    slotTimeAt: async (h) => {
      const b = await mustBlockAt(h);
      return (await read(() => client.getBlockInfo(b))).blockSlotTime.toISOString();
    },
    heightOfTx: async (hash) => {
      const st = await read(() => client.getBlockItemStatus(TransactionHash.fromHexString(hash)));
      if (st.status !== TransactionStatusEnum.Finalized) return null;
      return (await read(() => client.getBlockInfo(st.outcome.blockHash))).blockHeight;
    },
  };
}

async function main(argv: string[]): Promise<number> {
  let cli: CliOptions;
  try {
    cli = parseCli(argv);
  } catch (e) {
    if (e instanceof UsageError) {
      console.error(e.message);
      return 2;
    }
    throw e;
  }
  const { execute } = cli;

  const record = JSON.parse(readFileSync(RECORD_PATH, 'utf8')) as DeploymentRecord;
  const buildRecordFile = cli.buildRecord === undefined ? DEFAULT_BUILD_RECORD : relative(REPO, resolve(cli.buildRecord));
  const buildRecord = JSON.parse(readFileSync(join(REPO, buildRecordFile), 'utf8')) as BuildRecord;
  const ciRecord = JSON.parse(readFileSync(CI_RECORD_PATH, 'utf8')) as { sellers?: { tokenId: string }[] };

  if (cli.module === undefined && buildRecord.module.path === undefined) throw new Error(`${buildRecordFile} names no module.path: pass the module file`);
  const modulePath = resolve(cli.module ?? join(REPO, buildRecord.module.path as string));
  if (!existsSync(modulePath)) {
    throw new Error(`module file ${modulePath} is missing: run the build of ${buildRecordFile} (reproduce), copy the saved build there, or pass the module's path as the first argument`);
  }
  const fileBytes = new Uint8Array(readFileSync(modulePath));
  const local = checkModuleFile(fileBytes, buildRecord, modulePath, buildRecordFile);
  const newRef = local.ref;
  /** The module the instance runs before the upgrade (after it, the record names the new one). */
  const oldRef = record.moduleRef === newRef ? (record.previousModuleRefs?.at(-1) ?? record.moduleRef) : record.moduleRef;

  const failures: string[] = [];
  const check = (ok: boolean, what: string): void => {
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`);
    if (!ok) failures.push(what);
  };
  const checkAll = (checks: Check[]): void => checks.forEach((c) => check(c.ok, c.what));

  // The build evidence: the source archive and a recorded verify-build of this module.
  const archivePath = cli.source !== undefined ? resolve(cli.source) : buildRecord.sourceArchive.path !== undefined ? join(REPO, buildRecord.sourceArchive.path) : null;
  if (archivePath === null || !existsSync(archivePath)) {
    check(false, `source archive ${archivePath ?? '(no sourceArchive.path recorded)'} is present (download it from the module's source link, or pass --source)`);
  } else {
    check(archiveMatches(new Uint8Array(readFileSync(archivePath)), buildRecord), `source archive ${archivePath} hashes to ${buildRecord.sourceArchive.sha256}`);
  }
  const verified = verifyBuildFor(buildRecord, newRef);
  check(
    verified !== null,
    verified !== null
      ? `verify-build recorded with exit code 0 for this module and archive (${verified.ranAt ?? 'no date'})`
      : `verify-build recorded with exit code 0 for ${recordedModulePath(buildRecord, newRef) ?? 'this module'} and ${buildRecord.sourceArchive.path ?? 'the archive'} in ${buildRecordFile}`,
  );

  const client = new ConcordiumGRPCNodeClient('grpc.testnet.concordium.com', 20000, credentials.createSsl(), { timeout: 60_000 });
  const BUREAU = ContractAddress.create(BigInt(record.instance.index), BigInt(record.instance.subindex));
  const bureauText = `<${record.instance.index},${record.instance.subindex}>`;
  // The dry run invokes as the recorded admin; no key is read before --execute.
  const adminBase58 = record.admin;
  const admin = AccountAddress.fromBase58(adminBase58);

  const genesis = BlockHash.toHexString((await read(() => client.getConsensusStatus())).genesisBlock);
  if (genesis !== TESTNET_GENESIS_HEX) throw new Error(`not testnet: genesis ${genesis}`);
  console.log(`node genesis is testnet (${genesis.slice(0, 8)}…)`);

  async function invoke(method: string, param: Uint8Array, block: BlockHash.Type, energy?: bigint): Promise<InvokeContractResult> {
    return read(() =>
      client.invokeContract(
        {
          contract: BUREAU,
          method: ReceiveName.fromString(`${BUREAU_CONTRACT_NAME}.${method}`),
          parameter: Parameter.fromBuffer(arrayBuffer(param)),
          invoker: admin,
          ...(energy === undefined ? {} : { energy: Energy.create(energy) }),
        },
        block,
      ),
    );
  }

  async function view(method: string, param: Uint8Array, block: BlockHash.Type): Promise<string> {
    const r = await invoke(method, param, block);
    if (r.tag !== 'success' || r.returnValue === undefined) throw new Error(`${method} failed at ${BlockHash.toHexString(block)}: ${json(r)}`);
    return toHex(new Uint8Array(r.returnValue.buffer));
  }

  /** Every view's raw return value at the end of `block`, keyed by the call, and the calls made. */
  async function snapshot(block: BlockHash.Type): Promise<{ values: Map<string, string>; calls: ViewCall[] }> {
    const values = new Map<string, string>();
    const calls: ViewCall[] = [];
    const take = async (key: string, method: string, param: Uint8Array): Promise<string> => {
      const hex = await view(method, param, block);
      values.set(key, hex);
      calls.push({ key, method, param });
      return hex;
    };
    await take('config()', 'config', new Uint8Array());
    const standingKeys = new Map<string, { key: StandingKey; tiers: Set<number> }>();
    const addKey = (key: StandingKey, tier: number): void => {
      const id = toHex(encodeStandingKey(key));
      const entry = standingKeys.get(id) ?? { key, tiers: new Set<number>([0, 1, 2]) };
      entry.tiers.add(tier);
      standingKeys.set(id, entry);
    };
    for (let id = 0n; id < MAX_IDS; id++) {
      const line = decodeLineOfResult(fromHex(await take(`lineOf(${id})`, 'lineOf', encodeLineOfParams(id))));
      if (line === null) break;
      addKey(line.standingKey, line.tier);
      addKey({ kind: 'account', account: line.owner }, line.tier);
    }
    const sellers = new Set<bigint>((ciRecord.sellers ?? []).map((s) => BigInt(s.tokenId)));
    for (let id = 0n; id < MAX_IDS; id++) {
      const tab = decodeTabOfResult(fromHex(await take(`tabOf(${id})`, 'tabOf', encodeTabOfParams(id))));
      if (tab === null) break;
      sellers.add(tab.sellerToken);
      await take(`check_spend(${id}, ${tab.settledTotal})`, 'check_spend', encodeCheckSpendParams({ tabId: id, amountAfter: tab.settledTotal }));
    }
    for (const token of [...sellers].sort((a, b) => (a < b ? -1 : 1))) {
      await take(`sellerOf(${token})`, 'sellerOf', encodeSellerOfParams(token));
    }
    for (const [id, { key, tiers }] of standingKeys) {
      await take(`standingOf(${id})`, 'standingOf', encodeStandingOfParams(key));
      for (const tier of [...tiers].sort()) {
        await take(`capOf(${id}, ${tier})`, 'capOf', encodeCapOfParams({ key, tier }));
      }
    }
    return { values, calls };
  }

  const moduleOnChain = (ref: string, block?: BlockHash.Type): Promise<Uint8Array | null> => moduleSourceAt(client, ref, block);

  const traceEvents = (events: readonly (ContractTraceEvent | null | undefined)[]): ContractTraceEvent[] =>
    events.filter((e): e is ContractTraceEvent => e !== null && e !== undefined);

  const writeRecord = (entry: UpgradeEntry): void => {
    const updated = recordAfterUpgrade(record, entry, buildRecord, EXPLORER, buildRecordFile);
    writeFileSync(RECORD_PATH, JSON.stringify(updated, null, 2) + '\n');
    console.log(`wrote ${RECORD_PATH} (moduleRef ${entry.to.slice(0, 8)}…, upgradeTx ${entry.upgradeTx.slice(0, 8)}…)`);
  };

  // -------------------------------------------------------------------------
  // 1. Preconditions

  console.log(`mode: ${execute ? 'EXECUTE (sends transactions)' : 'dry run (reads no key, sends nothing; --execute to send)'}`);
  console.log(`instance ${bureauText}; module before the upgrade ${oldRef}; record names ${record.moduleRef}`);
  console.log(`local module ${modulePath}: ${newRef} (${fileBytes.length} bytes, build info: image ${buildRecord.image.reference}, archive ${buildRecord.sourceArchive.sha256})`);

  const status = await read(() => client.getConsensusStatus());
  const startBlock = status.lastFinalizedBlock;
  const infoBefore = await read(() => client.getInstanceInfo(BUREAU, startBlock));
  const runningRef = ModuleReference.toHexString(infoBefore.sourceModule);

  if (cli.saveOnchainModule !== undefined) {
    const running = await moduleOnChain(runningRef, startBlock);
    if (running === null) throw new Error(`getModuleSource has no module ${runningRef}`);
    const file = versionedModule(running);
    if (sha256Hex(file) !== runningRef) throw new Error(`the saved module hashes to ${sha256Hex(file)}, not ${runningRef}`);
    writeFileSync(resolve(cli.saveOnchainModule), file);
    console.log(`wrote the running module ${runningRef.slice(0, 8)}… to ${resolve(cli.saveOnchainModule)} (for TAB_BUREAU_UPGRADE_FROM)`);
  }

  if (runningRef === newRef) {
    const source = await moduleOnChain(newRef, startBlock);
    const same = source !== null && bytesEqual(source, local.wasm);
    console.log(`the instance already runs ${newRef}; on-chain module bytes ${same ? 'equal' : 'DIFFER FROM'} the local module; nothing to send`);
    if (!same) return 1;
    if (record.moduleRef === newRef) return failures.length === 0 ? 0 : 1;
    // The upgrade finalized, but the record was not written: rebuild the entry from the chain.
    console.log(`the record still names ${record.moduleRef}: finding the upgrade on chain`);
    const rebuilt = await rebuildUpgradeEntry(record, { bureau: BUREAU, from: oldRef, to: newRef, admin: adminBase58 }, status.lastFinalizedBlockHeight, nodeHeightReads(client, BUREAU));
    check(rebuilt.sender === adminBase58, `the upgrade ${rebuilt.entry.upgradeTx} was sent by the record's admin (${rebuilt.sender})`);
    console.log(
      `upgrade ${rebuilt.entry.upgradeTx} at height ${rebuilt.height} (${rebuilt.entry.upgradedAt}); module deployed ${
        rebuilt.deploy === null ? 'before the newest recorded upgrade, or not found' : `by ${rebuilt.deploy.hash} from ${rebuilt.deploy.sender}`
      }`,
    );
    writeRecord(rebuilt.entry);
    return failures.length === 0 ? 0 : 1;
  }
  if (runningRef !== oldRef) throw new Error(`the instance runs ${runningRef}, the record says ${oldRef}`);
  check(infoBefore.amount.microCcdAmount === 0n, `instance balance before: ${infoBefore.amount.microCcdAmount} microCCD`);
  const configHex = await view('config', new Uint8Array(), startBlock);
  check(configHex === record.config.initParameterHex, 'config view equals the recorded init parameter bytes (before)');
  if (!bytesEqual(decodeConfigResult(fromHex(configHex)).admin, accountAddressFromBase58(adminBase58))) throw new Error(`the bureau admin is not the record's admin ${adminBase58}`);
  console.log(`admin is ${adminBase58} (the record's admin)`);

  const before = await snapshot(startBlock);
  console.log(`read ${before.values.size} views at ${BlockHash.toHexString(startBlock)}`);
  for (const [k, v] of before.values) console.log(`  ${k} = ${v.length > 80 ? `${v.slice(0, 80)}… (${v.length / 2} bytes)` : v}`);

  const chainParameters = await read(() => client.getBlockChainParameters());
  const deployEnergy = getEnergyCost(AccountTransactionType.DeployModule, { source: fileBytes });
  console.log(`deploying the module costs ${deployEnergy.value} NRG = ${Number(convertEnergyToMicroCcd(deployEnergy, chainParameters).microCcdAmount) / 1e6} CCD`);

  const upgradeParam = encodeUpgradeParams({ module: fromHex(newRef, 32), migrate: null });
  console.log(`upgrade parameter ${toHex(upgradeParam)}`);
  const expectation = { bureau: BUREAU, from: oldRef, to: newRef, admin: adminBase58 };

  async function dryRun(block: BlockHash.Type): Promise<bigint> {
    const r = await invoke('upgrade', upgradeParam, block, 500_000n);
    if (r.tag !== 'success') throw new Error(`upgrade dry run failed: ${json(r)}`);
    checkAll(upgradeTraceChecks(traceEvents(r.events), expectation, 'dry run'));
    console.log(`upgrade dry run: success, ${r.usedEnergy.value} NRG`);
    return r.usedEnergy.value;
  }

  /** One dry-run upgrade per view call, each migrating into that view on the new module. */
  async function probes(block: BlockHash.Type, calls: readonly ViewCall[]): Promise<void> {
    let passed = 0;
    for (const call of calls) {
      const r = await invoke('upgrade', probeParam(newRef, call), block, 500_000n);
      if (r.tag !== 'success') {
        check(false, `migrate probe ${call.key}: the new module cannot run it on the live state (${json(r.reason ?? r)})`);
        continue;
      }
      const bad = upgradeTraceChecks(traceEvents(r.events), { ...expectation, migrate: call.method }, `migrate probe ${call.key}`).filter((c) => !c.ok);
      bad.forEach((c) => check(false, c.what));
      if (bad.length === 0) passed++;
    }
    check(passed === calls.length, `migrate probes: the new module read the live state in ${passed} of ${calls.length} views`);
  }

  let onChain = await moduleOnChain(newRef);
  if (!execute) {
    if (onChain === null) {
      console.log(`module ${newRef} is not on chain yet: --execute deploys it, then dry-runs upgrade and every migrate probe before sending`);
      console.log(
        'before that, run the state test: pnpm exec tsx scripts/testnet/upgrade-bureau.ts --save-onchain-module <file>, then in contracts/tab_bureau_props ' +
          `TAB_BUREAU_UPGRADE_FROM=<file> TAB_BUREAU_UPGRADE_TO=${modulePath} cargo test --locked --test upgrade_state`,
      );
    } else {
      check(bytesEqual(onChain, local.wasm), 'on-chain module bytes equal the local module');
      await dryRun(startBlock);
      await probes(startBlock, before.calls);
    }
    console.log(failures.length === 0 ? 'dry run: all checks passed; nothing was sent' : `dry run: ${failures.length} check(s) failed`);
    return failures.length === 0 ? 0 : 1;
  }

  if (failures.length > 0) throw new Error(`preconditions failed: ${failures.join('; ')}`);

  // Only now: DEPLOYER's key, which must be the record's admin.
  const wallet = parseWallet(readFileSync(join(KEYS, 'DEPLOYER.export'), 'utf8'));
  if (wallet.value.address !== adminBase58) throw new Error(`DEPLOYER.export is ${wallet.value.address}, the record's admin is ${adminBase58}`);
  const signer: AccountSigner = buildAccountSigner(wallet);
  const balance = (await read(() => client.getAccountInfo(admin))).accountAmount.microCcdAmount;
  console.log(`DEPLOYER balance ${Number(balance) / 1e6} CCD`);
  const meta = (nonce: SequenceNumber.Type) => ({ sender: admin, nonce, expiry: TransactionExpiry.futureMinutes(10) });

  interface Sent {
    hash: string;
    blockHash: BlockHash.Type;
    summary: BlockItemSummary;
  }

  async function submit(label: string, build: (nonce: SequenceNumber.Type) => Transaction.Signable): Promise<Sent> {
    const { nonce } = await read(() => client.getNextAccountNonce(admin));
    const finalized = await Transaction.signAndFinalize(build(nonce), signer);
    const localHash = toHex(sha256(Transaction.serializeBlockItem(finalized)));
    const hash = TransactionHash.toHexString(await client.sendTransaction(finalized));
    console.log(`${label}: sent ${hash}`);
    check(hash === localHash, `${label}: node hash equals SHA-256 of the serialized block item (${localHash.slice(0, 8)}…)`);
    const outcome = await read(() => client.waitForTransactionFinalization(TransactionHash.fromHexString(hash), 600_000));
    console.log(`${label}: finalized in block ${BlockHash.toHexString(outcome.blockHash)}`);
    return { hash, blockHash: outcome.blockHash, summary: outcome.summary as BlockItemSummary };
  }

  // -------------------------------------------------------------------------
  // 2. Deploy the module (skipped when already on chain)

  let deployTx: string | null = null;
  let deployFee: { energy: string; microCcd: string } | null = null;
  if (onChain === null) {
    const sent = await submit('deployModule', (nonce) => Transaction.deployModule({ source: fileBytes }).addMetadata(meta(nonce)).build());
    const s = sent.summary;
    if (s.type !== TransactionSummaryType.AccountTransaction) throw new Error(`deployModule: unexpected summary ${json(s)}`);
    if (s.transactionType === TransactionKindString.Failed) {
      if (!/moduleHashAlreadyExists/i.test(json(s.rejectReason))) throw new Error(`deployModule rejected: ${json(s.rejectReason)}`);
      console.log('deployModule: moduleHashAlreadyExists (deployed by someone else meanwhile)');
    } else if (s.transactionType === TransactionKindString.DeployModule) {
      check(s.moduleDeployed.contents === newRef, `deployModule logged module ${s.moduleDeployed.contents}`);
      deployTx = sent.hash;
    } else {
      throw new Error(`deployModule: unexpected transaction type ${s.transactionType}`);
    }
    deployFee = { energy: s.energyCost.value.toString(), microCcd: s.cost.toString() };
    console.log(`deployModule: ${s.energyCost.value} NRG, fee ${Number(s.cost) / 1e6} CCD`);
    onChain = await moduleOnChain(newRef);
  }
  if (onChain === null) throw new Error(`module ${newRef} is still not on chain`);
  check(bytesEqual(onChain, local.wasm), 'on-chain module bytes equal the local module (after deploy)');
  if (failures.length > 0) throw new Error(`stopping before the upgrade: ${failures.join('; ')}`);

  // -------------------------------------------------------------------------
  // 3. Dry run and migrate probes against the live state, then send `upgrade`

  // Read the views again: lines, tabs and standing keys created since the first read (while the
  // module deploy finalized) are probed too.
  const preBlock = (await read(() => client.getConsensusStatus())).lastFinalizedBlock;
  const pre = await snapshot(preBlock);
  console.log(`read ${pre.values.size} views at ${BlockHash.toHexString(preBlock)} (${pre.values.size - before.values.size} more than the first read)`);
  const used = await dryRun(preBlock);
  await probes(preBlock, pre.calls);
  if (failures.length > 0) throw new Error(`stopping before the upgrade: ${failures.join('; ')}`);
  const upgrade = await submit('upgrade', (nonce) =>
    Transaction.updateContract(
      {
        amount: CcdAmount.zero(),
        address: BUREAU,
        receiveName: ReceiveName.fromString(`${BUREAU_CONTRACT_NAME}.upgrade`),
        message: Parameter.fromBuffer(arrayBuffer(upgradeParam)),
      },
      Energy.create(maxEnergyFor(used)),
    )
      .addMetadata(meta(nonce))
      .build(),
  );
  const us = upgrade.summary;
  if (us.type !== TransactionSummaryType.AccountTransaction) throw new Error(`upgrade: unexpected summary ${json(us)}`);
  if (us.transactionType !== TransactionKindString.Update) throw new Error(`upgrade failed: ${json(us)}`);
  console.log(`upgrade: ${us.energyCost.value} NRG, fee ${Number(us.cost) / 1e6} CCD`);
  checkAll(upgradeTraceChecks(traceEvents(us.events), expectation, 'upgrade'));

  // -------------------------------------------------------------------------
  // 4. The record, as soon as the instance runs the new module

  const block = await read(() => client.getBlockInfo(upgrade.blockHash));
  const infoAfter = await read(() => client.getInstanceInfo(BUREAU, upgrade.blockHash));
  const upgraded = ModuleReference.toHexString(infoAfter.sourceModule) === newRef;
  check(upgraded, `getInstanceInfo at the upgrade block: sourceModule ${ModuleReference.toHexString(infoAfter.sourceModule)}`);
  if (upgraded) {
    writeRecord({ from: oldRef, to: newRef, upgradeDeployModuleTx: deployTx, upgradeTx: upgrade.hash, upgradedAt: block.blockSlotTime.toISOString() });
  }

  // -------------------------------------------------------------------------
  // 5. After the upgrade

  const atParent = await snapshot(block.blockParent);
  const atUpgrade = await snapshot(upgrade.blockHash);
  const changed = differences(atParent.values, atUpgrade.values);
  check(
    changed.length === 0,
    `all ${atUpgrade.values.size} views return the same bytes after the upgrade (block ${BlockHash.toHexString(upgrade.blockHash).slice(0, 8)}…) as before it (block ${BlockHash.toHexString(block.blockParent).slice(0, 8)}…)`,
  );
  for (const d of changed) console.log(`  changed: ${d}`);
  const meanwhile = differences(before.values, atParent.values);
  console.log(meanwhile.length === 0 ? 'no view changed between the first read and the upgrade' : `views changed between the first read and the upgrade (other transactions): ${meanwhile.length}`);
  for (const d of meanwhile) console.log(`  meanwhile: ${d}`);

  const latest = (await read(() => client.getConsensusStatus())).lastFinalizedBlock;
  check((await view('config', new Uint8Array(), latest)) === record.config.initParameterHex, 'config view equals the recorded init parameter bytes (after)');
  const infoLatest = await read(() => client.getInstanceInfo(BUREAU, latest));
  check(ModuleReference.toHexString(infoLatest.sourceModule) === newRef, `getInstanceInfo (last finalized): sourceModule ${ModuleReference.toHexString(infoLatest.sourceModule)}`);
  check(infoAfter.amount.microCcdAmount === 0n && infoLatest.amount.microCcdAmount === 0n, `instance balance 0 (upgrade block ${infoAfter.amount.microCcdAmount}, last finalized ${infoLatest.amount.microCcdAmount})`);
  const methods = (i: typeof infoBefore): string => i.methods.map((m) => ReceiveName.toString(m)).sort().join(',');
  check(methods(infoLatest) === methods(infoBefore) && infoLatest.name.value === infoBefore.name.value, `same contract name and ${infoLatest.methods.length} entrypoints`);
  const sourceAfter = await moduleOnChain(newRef, latest);
  check(sourceAfter !== null && bytesEqual(sourceAfter, local.wasm), 'getModuleSource of the new module equals the local module bytes');

  console.log(
    json({
      instance: bureauText,
      from: oldRef,
      to: newRef,
      deployModuleTx: deployTx,
      deployFee,
      upgradeTx: upgrade.hash,
      upgradeBlock: BlockHash.toHexString(upgrade.blockHash),
      upgradeBlockHeight: block.blockHeight,
      upgradedAt: block.blockSlotTime.toISOString(),
      upgradeEnergy: us.energyCost.value,
      upgradeFeeMicroCcd: us.cost,
      viewsCompared: atUpgrade.values.size,
      failures,
    }),
  );
  console.log('follow-ups (docs/runbooks/bureau-upgrade.md):');
  for (const f of followUps(newRef, buildRecordFile)) console.log(`  - ${f}`);
  return failures.length === 0 ? 0 : 1;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  process.exit(await main(process.argv.slice(2)));
}
