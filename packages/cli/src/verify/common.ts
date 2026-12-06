/**
 * Shared pieces of the verify kit: the context, finalized-transaction lookup, bureau calls and
 * events of a transaction, and the decoded tab_bureau views.
 */
import {
  type BureauConfig,
  type BureauEvent,
  type ContractAddress,
  contractAddressEqual,
  decodeBureauEvent,
  decodeConfigResult,
  decodeLineOfResult,
  decodeStandingOfResult,
  decodeTabOfResult,
  encodeLineOfParams,
  encodeStandingOfParams,
  encodeTabOfParams,
  evmAddress,
  type ExternalKeyId,
  type LineView,
  type Standing,
  type StandingKey,
  sessionKeyHash,
  sessionKeyScheme,
  type TabView,
  toHex,
} from '@opentab/codec';
import type { ReportBuilder } from '../report.js';
import type { ContractCall, TxRecord, VerifyChain } from './chain.js';

export interface VerifyContext {
  readonly chain: VerifyChain;
  readonly bureau: ContractAddress;
  /** The verifier's account, which must send every CCDVRA / CCDVAA anchor. */
  readonly anchorAccount: string;
  /** The accounts that may send a DRP-1 (`OTDRP1`) anchor; when absent, only `anchorAccount`. */
  readonly drpAnchorAccounts?: readonly string[];
  /** 32-byte testnet genesis. */
  readonly genesis: Uint8Array;
  /**
   * Checks the badge a setAgentURI pinned (`expect.badgeValid`). The CLI recomputes it (verifyTx
   * supplies pinnedBadge.ts when this is absent); the web app asks its indexer. Absent in a verifier
   * that can do neither, which then fails that expectation as unchecked.
   */
  readonly badges?: PinnedBadgeCheck;
  /**
   * Which module the bureau instance ran at each block, as its deployment record says
   * (moduleHistory.ts `TESTNET_BUREAU_HISTORY` for the testnet bureau). With it, and a chain that
   * reads instance modules, each bureau transaction is checked to have run, at the end of the block
   * before it and at the end of its own, exactly the module the record lists for that block
   * ({@link verifyBureauModule}): the kit trusts the bureau's own views, which answer with whatever
   * code the instance holds. It takes the place of `bureauModules`.
   */
  readonly bureauHistory?: BureauModuleHistory;
  /**
   * Modules the bureau instance may have run, at any block (expectRules.ts `TESTNET_BUREAU_MODULES`
   * for the testnet bureau): the check when no `bureauHistory` is given, which then accepts any of
   * them at any block. Neither given: not checked.
   */
  readonly bureauModules?: readonly PinnedModule[];
}

/** A module the bureau instance has run, by its reference (docs/deployments/testnet.json). */
export interface PinnedModule {
  /** Lowercase hex module reference. */
  readonly ref: string;
  /** What build it is and when the bureau ran it, for the report. */
  readonly note: string;
}

/** One module in a bureau's history, and the upgrade that installed it. */
export interface ModuleRun extends PinnedModule {
  /** The upgrade transaction that installed it; null for the module the instance was created with. */
  readonly upgradeTx: string | null;
}

/** The modules a bureau instance ran, in order: what its deployment record says (moduleHistory.ts). */
export interface BureauModuleHistory {
  /** The record, named in the report (`docs/deployments/testnet.json`). */
  readonly source: string;
  /** The module the instance was created with, then each upgrade's, oldest first. */
  readonly runs: readonly ModuleRun[];
}

/** The name of the module check, the same with a history or a set of modules. */
export const MODULE_CHECK = 'the bureau ran a pinned module in this block';

const shortRef = (ref: string): string => `${ref.slice(0, 8)}…${ref.slice(-4)}`;

/**
 * The bureau ran the modules the context pins in `tx`'s block. The kit reads, from the node, the
 * module the instance held at the end of the block before `tx`'s and at the end of `tx`'s block, so
 * the check covers the code that ran the transaction and the views the kit reads at either block
 * (the state before it, at the parent block, and after it).
 *
 * - With `ctx.bureauHistory`: each must be the module the record lists for that block. Each upgrade
 *   is placed at the block of its transaction, which must be a finalized `tab_bureau.upgrade` of this
 *   bureau to that module ({@link placeUpgrades}); a module rules from the end of its upgrade's
 *   block until the end of the block before the next upgrade's.
 * - Otherwise with `ctx.bureauModules`: each must be one of them.
 *
 * Left out when the context pins neither or its chain cannot read instance modules.
 */
export async function verifyBureauModule(ctx: VerifyContext, tx: TxRecord, rb: ReportBuilder): Promise<void> {
  const read = ctx.chain.instanceModule?.bind(ctx.chain);
  if (read === undefined) return;
  if (ctx.bureauHistory !== undefined) {
    await verifyModuleAtBlock(ctx, ctx.bureauHistory, read, tx, rb);
    return;
  }
  const pins = ctx.bureauModules;
  if (pins === undefined) return;
  const [before, after] = await Promise.all([read(ctx.bureau, tx.parentBlock), read(ctx.bureau, tx.blockHash)]);
  const describe = (ref: string): { ok: boolean; text: string } => {
    const pin = pins.find((p) => p.ref === ref);
    return pin === undefined
      ? { ok: false, text: `${ref}, not a module pinned for <${ctx.bureau.index},${ctx.bureau.subindex}>` }
      : { ok: true, text: `${shortRef(ref)}, ${pin.note}` };
  };
  const b = describe(before);
  const a = describe(after);
  rb.check(MODULE_CHECK, b.ok && a.ok, before === after ? a.text : `before the block ${b.text}; after it ${a.text}`);
}

/** The block of each run's upgrade (null for the first run), or why the record cannot be placed. */
export type UpgradePlacement = { readonly ok: true; readonly heights: readonly (bigint | null)[] } | { readonly ok: false; readonly why: string };

const placements = new WeakMap<VerifyChain, WeakMap<BureauModuleHistory, Promise<UpgradePlacement>>>();

/**
 * Finds the block of each upgrade in `history` on the chain: its transaction must be finalized,
 * have succeeded, and call `tab_bureau.upgrade` on `ctx.bureau` naming that run's module (the first
 * 32 bytes of `UpgradeParams`), and the upgrades must come in block order. Kept per chain and
 * history once placed, so a tab's settlements find the upgrades once.
 */
export function placeUpgrades(ctx: VerifyContext, history: BureauModuleHistory): Promise<UpgradePlacement> {
  let byHistory = placements.get(ctx.chain);
  if (byHistory === undefined) placements.set(ctx.chain, (byHistory = new WeakMap()));
  const known = byHistory.get(history);
  if (known !== undefined) return known;
  const placing = place(ctx, history);
  byHistory.set(history, placing);
  const forget = (): void => {
    if (byHistory.get(history) === placing) byHistory.delete(history);
  };
  placing.then((p) => {
    if (!p.ok) forget();
  }, forget);
  return placing;
}

async function place(ctx: VerifyContext, history: BureauModuleHistory): Promise<UpgradePlacement> {
  const where = `<${ctx.bureau.index},${ctx.bureau.subindex}>`;
  const heights = await Promise.all(
    history.runs.map(async (run): Promise<bigint | string | null> => {
      if (run.upgradeTx === null) return null;
      const lists = `${history.source} lists the upgrade to ${shortRef(run.ref)} as transaction ${run.upgradeTx}`;
      const found = await ctx.chain.transaction(run.upgradeTx);
      if (found.status !== 'finalized') return `${lists}, which is ${found.status} on this node`;
      if (!found.tx.ok) return `${lists}, which failed`;
      const call = bureauCall(ctx, found.tx, 'upgrade');
      const named = call !== undefined && call.parameter.length >= 32 ? toHex(call.parameter.subarray(0, 32)) : null;
      if (named !== run.ref) {
        return named === null ? `${lists}, which is no tab_bureau.upgrade of ${where}` : `${lists}, which upgrades ${where} to ${named} instead`;
      }
      return found.tx.blockHeight;
    }),
  );
  const why = heights.find((h): h is string => typeof h === 'string');
  if (why !== undefined) return { ok: false, why };
  const placed = heights as (bigint | null)[];
  for (let i = 2; i < placed.length; i++) {
    if (placed[i]! < placed[i - 1]!) return { ok: false, why: `the upgrades ${history.source} lists are not in block order (${placed.slice(1).join(', ')})` };
  }
  return { ok: true, heights: placed };
}

async function verifyModuleAtBlock(
  ctx: VerifyContext,
  history: BureauModuleHistory,
  read: (contract: ContractAddress, blockHash: string) => Promise<string>,
  tx: TxRecord,
  rb: ReportBuilder,
): Promise<void> {
  const placement = await placeUpgrades(ctx, history);
  if (!placement.ok) {
    rb.check(MODULE_CHECK, false, placement.why);
    return;
  }
  const { heights } = placement;
  const [before, after] = await Promise.all([read(ctx.bureau, tx.parentBlock), read(ctx.bureau, tx.blockHash)]);
  const where = `<${ctx.bureau.index},${ctx.bureau.subindex}>`;
  /** The run the record lists at the end of block `height`: the last one installed by then. */
  const runAt = (height: bigint): number => {
    let at = 0;
    heights.forEach((h, i) => {
      if (h !== null && h <= height) at = i;
    });
    return at;
  };
  const span = (i: number): string => {
    const from = heights[i];
    const next = heights[i + 1];
    if (from === null || from === undefined) return next === undefined || next === null ? 'at every block' : `until block ${next - 1n}`;
    return next === undefined || next === null ? `from block ${from} on` : `for blocks ${from} to ${next - 1n}`;
  };
  const named = (i: number): string => `${shortRef(history.runs[i]!.ref)} (${history.runs[i]!.note}) ${span(i)}`;
  const side = (ran: string, height: bigint): { ok: boolean; text: string; run: number } => {
    const i = runAt(height);
    const run = history.runs[i]!;
    if (ran === run.ref) return { ok: true, text: `${shortRef(ran)}, ${run.note}`, run: i };
    const listed = history.runs.some((r) => r.ref === ran);
    return {
      ok: false,
      text: listed
        ? `at the end of block ${height} ${where} ran ${shortRef(ran)}, but ${history.source} lists ${named(i)}`
        : `at the end of block ${height} ${where} ran ${ran}, a module ${history.source} does not list; it lists ${named(i)}`,
      run: i,
    };
  };
  const b = side(before, tx.blockHeight - 1n);
  const a = side(after, tx.blockHeight);
  const detail = !(b.ok && a.ok) ? [b, a].filter((s) => !s.ok).map((s) => s.text).join('; ') : b.run === a.run ? a.text : `before the block ${b.text}; after it ${a.text}`;
  rb.check(MODULE_CHECK, b.ok && a.ok, detail);
}

/** What a setAgentURI pinned: the agent, its URI and the card hash, at the transaction's block. */
export interface PinnedCard {
  readonly tokenId: bigint;
  readonly agentUri: string;
  /** Lowercase hex SHA-256. */
  readonly metadataHash: string;
  readonly txHash: string;
  readonly blockHash: string;
  /** Block slot time, ms. */
  readonly blockTime: bigint;
}

/** A badge verdict for a {@link PinnedCard}: whether it is valid, why, and who decided. */
export interface PinnedBadgeVerdict {
  readonly valid: boolean;
  /** The card's hash and URI, or the reasons it is not valid. */
  readonly detail: string;
  /** Who computed the verdict, e.g. `recomputed locally (card fetched now)`. */
  readonly source: string;
}

export type PinnedBadgeCheck = (pin: PinnedCard) => Promise<PinnedBadgeVerdict>;

export const HASH_RE = /^[0-9a-f]{64}$/;

/** Reads `hash` and records whether it is finalized and succeeded; null when it cannot be used. */
export async function finalizedTx(ctx: VerifyContext, hash: string, rb: ReportBuilder, label = 'transaction'): Promise<TxRecord | null> {
  if (!rb.check(`${label} hash is well formed`, HASH_RE.test(hash), hash)) return null;
  const found = await ctx.chain.transaction(hash);
  if (!rb.check(`${label} is finalized`, found.status === 'finalized', found.status)) return null;
  if (found.status !== 'finalized') return null;
  const tx = found.tx;
  rb.check(`${label} succeeded`, tx.ok, tx.ok ? `block ${tx.blockHeight}` : `${tx.rejectReason ?? 'rejected'}${tx.rejectCode === null ? '' : ` (code ${tx.rejectCode})`}`);
  return tx.ok ? tx : null;
}

/**
 * The call into tab_bureau's `entrypoint`, if any. Calls are in trace order with the outermost last
 * (nested registry reads come first), so the last matching call is the top-level one.
 */
export function bureauCall(ctx: VerifyContext, tx: TxRecord, entrypoint: string): ContractCall | undefined {
  return tx.calls.findLast((c) => contractAddressEqual(c.contract, ctx.bureau) && c.receiveName === `tab_bureau.${entrypoint}`);
}

/** Every tab_bureau event the transaction logged; undecodable events throw (the bureau's are all known). */
export function bureauEvents(ctx: VerifyContext, tx: TxRecord): BureauEvent[] {
  const logs = [...tx.calls, ...tx.interruptedEvents].filter((c) => contractAddressEqual(c.contract, ctx.bureau));
  return logs.flatMap((c) => c.events.map((e) => decodeBureauEvent(e)));
}

export async function tabOf(ctx: VerifyContext, tabId: bigint, blockHash?: string): Promise<TabView | null> {
  return decodeTabOfResult(await ctx.chain.bureauView('tabOf', encodeTabOfParams(tabId), blockHash));
}

export async function lineOf(ctx: VerifyContext, lineId: bigint, blockHash?: string): Promise<LineView | null> {
  return decodeLineOfResult(await ctx.chain.bureauView('lineOf', encodeLineOfParams(lineId), blockHash));
}

export async function standingOf(ctx: VerifyContext, key: StandingKey, blockHash?: string): Promise<Standing> {
  return decodeStandingOfResult(await ctx.chain.bureauView('standingOf', encodeStandingOfParams(key), blockHash));
}

export async function bureauConfig(ctx: VerifyContext, blockHash?: string): Promise<BureauConfig> {
  return decodeConfigResult(await ctx.chain.bureauView('config', new Uint8Array(), blockHash));
}

/**
 * The facts naming a line's session key: its id (namespace, key type and public key in hex), the
 * hash the terms pin (`session_key_hash`), and for an EVM key its EIP-55 address.
 */
export function sessionKeyFacts(key: ExternalKeyId): [string, string][] {
  const facts: [string, string][] = [
    ['session key', `${key.namespace} / ${key.keyType} / ${toHex(key.publicKey)}`],
    ['session key hash', toHex(sessionKeyHash(key))],
  ];
  if (sessionKeyScheme(key) === 'secp256k1') {
    try {
      facts.push(['session key address (EIP-55)', evmAddress(key.publicKey)]);
    } catch {
      facts.push(['session key address (EIP-55)', 'none: the key is not a point of secp256k1']);
    }
  }
  return facts;
}

/** Runs `f`; a thrown decode error becomes a failed check named `name`. */
export function attempt<T>(rb: ReportBuilder, name: string, f: () => T): T | null {
  try {
    return f();
  } catch (err) {
    rb.check(name, false, err instanceof Error ? err.message : String(err));
    return null;
  }
}

/** microCCD as CCD with six decimals. */
export function ccd(micro: bigint): string {
  const whole = micro / 1_000_000n;
  const frac = (micro % 1_000_000n).toString().padStart(6, '0');
  return `${whole}.${frac} CCD`;
}
