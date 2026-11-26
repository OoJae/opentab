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
  type LineView,
  type Standing,
  type StandingKey,
  type TabView,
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
