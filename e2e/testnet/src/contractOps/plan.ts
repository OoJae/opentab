/**
 * The contract-ops run's pure parts: its command line, which CI line it closes, what closeLine and
 * pruneExpired will do to the CI owners' standing records, the tab it raises and by how much, and
 * its run id. Tests feed these recorded values; nothing here reads the chain or a key.
 *
 * The run (run.ts) sends, with CI accounts only and labelled CI:
 * - `closeLine` on a stale CI line: an extra line of the golden path's optional legs (never the
 *   default path's line, which the nightly run needs), Active, with no open tab. The legs open a new
 *   one when they next run;
 * - `pruneExpired` on the CI owners' standing keys that are expired once that line is closed;
 * - `openTab` on the default CI line with CI seller 1 (agreement signed in keyd by both session
 *   keys; no handshake), `raiseLimit` signed by seller 1's key in keyd, then `closeTab` by seller
 *   1's wallet, so the line is as before.
 */
import { parseArgs } from 'node:util';
import { accountAddressFromBase58, accountAddressToBase58, type LineView, type Standing, type StandingKey, type TabView } from '@opentab/codec';
import { pruneEffect, type PruneEffect } from '@opentab/seller';
import { type AccountName, ACCOUNTS, CCD } from '../config.js';
import type { CiRecord } from '../record.js';

export const USAGE =
  'usage: contract-ops.ts [--execute] [--legs close-line,prune,raise-limit] [--line <id>]   (without --execute: a dry run that sends nothing)';

/** The legs, in the order a run performs them. */
export const OPS_LEGS = ['close-line', 'prune', 'raise-limit'] as const;
export type OpsLeg = (typeof OPS_LEGS)[number];

export interface ContractOpsArgs {
  readonly execute: boolean;
  readonly legs: readonly OpsLeg[];
  /** The stale CI line to close instead of the one the run would pick. */
  readonly line: bigint | null;
}

/** The parsed arguments, or null when they are not valid. */
export function parseContractOpsArgs(argv: readonly string[]): ContractOpsArgs | null {
  let values: { execute?: boolean; legs?: string; line?: string };
  try {
    ({ values } = parseArgs({
      args: [...argv],
      options: { execute: { type: 'boolean', default: false }, legs: { type: 'string' }, line: { type: 'string' } },
      strict: true,
      allowPositionals: false,
    }));
  } catch {
    return null;
  }
  const chosen = new Set<OpsLeg>();
  for (const name of (values.legs ?? OPS_LEGS.join(',')).split(',')) {
    if (!(OPS_LEGS as readonly string[]).includes(name)) return null;
    chosen.add(name as OpsLeg);
  }
  let line: bigint | null = null;
  if (values.line !== undefined) {
    if (!/^(0|[1-9][0-9]{0,18})$/.test(values.line)) return null;
    line = BigInt(values.line);
  }
  return { execute: values.execute === true, legs: OPS_LEGS.filter((l) => chosen.has(l)), line };
}

/** The CI owner accounts whose lines the run may close and whose standing it may prune. */
export const CI_OWNERS: readonly AccountName[] = ['CI_OWNER', 'CI_OWNER2'];

export const accountName = (address: string): AccountName | null =>
  (Object.entries(ACCOUNTS) as [AccountName, string][]).find(([, a]) => a === address)?.[0] ?? null;

export interface LineCandidate {
  readonly lineId: bigint;
  readonly line: LineView | null;
  /** Why the record keeps it (`cap-step`, `drp-owner2`), or null when the record does not name it. */
  readonly purpose: string | null;
}

/** Why `c` may not be closed by this run, or null when it may. */
export function staleLineProblem(c: LineCandidate, record: Pick<CiRecord, 'line'>): string | null {
  if (record.line !== null && BigInt(record.line.lineId) === c.lineId) return `line ${c.lineId} is the golden path's default CI line, which the nightly run needs`;
  const l = c.line;
  if (l === null) return `line ${c.lineId} does not exist`;
  if (!l.ci) return `line ${c.lineId} is not a CI line`;
  const owner = accountName(accountAddressToBase58(l.owner));
  if (owner === null || !CI_OWNERS.includes(owner)) return `line ${c.lineId} is not owned by a CI owner account`;
  if (l.status !== 'Active') return `line ${c.lineId} is already ${l.status}`;
  if (l.openTabs.length > 0) return `line ${c.lineId} still has open tabs ${l.openTabs.join(', ')}`;
  return null;
}

/**
 * The line to close: the one named on the command line, else the recorded extra line of the DRP leg
 * (its owner, CI_OWNER2, has no other line, so pruneExpired can then expire its record), else the
 * cap-step line. Returns the problems of every candidate when none qualifies.
 */
export function pickStaleLine(candidates: readonly LineCandidate[], record: Pick<CiRecord, 'line'>, named: bigint | null): { readonly pick: LineCandidate | null; readonly problems: readonly string[] } {
  const order = (c: LineCandidate): number => (c.purpose === 'drp-owner2' ? 0 : c.purpose === 'cap-step' ? 1 : 2);
  const pool = named === null ? [...candidates].sort((a, b) => order(a) - order(b)) : candidates.filter((c) => c.lineId === named);
  if (named !== null && pool.length === 0) return { pick: null, problems: [`line ${named} was not read`] };
  const problems: string[] = [];
  for (const c of pool) {
    const p = staleLineProblem(c, record);
    if (p === null) return { pick: c, problems };
    problems.push(p);
  }
  return { pick: null, problems };
}

/** Field-by-field equality of two standing records. */
export function sameStanding(a: Standing, b: Standing): boolean {
  return a.k === b.k && a.openLimits === b.openLimits && a.openDefaults === b.openDefaults && a.flagUntil === b.flagUntil && a.defaultsTotal === b.defaultsTotal && a.onTimeCycles === b.onTimeCycles;
}

/** What closeLine releases from the owner's standing key: the line's unused limit (no tab is open). */
export function releasedByClose(line: LineView): bigint {
  return line.lineLimit > line.openTotal ? line.lineLimit - line.openTotal : 0n;
}

/** The owner's standing after closing `line`, which has no open tab. */
export function standingAfterClose(s: Standing, line: LineView): Standing {
  const released = releasedByClose(line);
  return { ...s, openLimits: s.openLimits > released ? s.openLimits - released : 0n };
}

export interface PruneTarget {
  readonly owner: AccountName;
  readonly key: StandingKey;
  /** The record now. */
  readonly before: Standing;
  /** The record the prune will see (after the closeLine of this run, when it closes the owner's line). */
  readonly atPrune: Standing;
  readonly effect: PruneEffect;
}

/** Each CI owner's account key and what pruneExpired will do to it at `nowMs`, after `closed` is closed. */
export function pruneTargets(standings: ReadonlyMap<AccountName, Standing>, closed: LineCandidate | null, nowMs: bigint): PruneTarget[] {
  return CI_OWNERS.flatMap((owner) => {
    const before = standings.get(owner);
    if (before === undefined) return [];
    const closedLine = closed?.line ?? null;
    const atPrune = closedLine !== null && accountAddressToBase58(closedLine.owner) === ACCOUNTS[owner] ? standingAfterClose(before, closedLine) : before;
    return [{ owner, key: { kind: 'account', account: accountAddressFromBase58(ACCOUNTS[owner]) }, before, atPrune, effect: pruneEffect(atPrune, nowMs) }];
  });
}

/**
 * What pruneExpired did to each target, by the rule at the block's time: the contract decides with
 * the block's slot time, so a key the local clock thought expired may have been skipped. `targets`
 * are the records read right before the prune (their `before`).
 */
export function pruneOutcomes(targets: readonly PruneTarget[], blockTimeMs: bigint): { readonly owner: AccountName; readonly effect: PruneEffect; readonly before: Standing }[] {
  return targets.map((t) => ({ owner: t.owner, effect: pruneEffect(t.before, blockTimeMs), before: t.before }));
}

/**
 * The raise leg's tab with CI seller 1 on the default CI line: 1 CCD, raised to 2 CCD (seller 1's
 * policy allows tabs up to 5 CCD; the line allows 10 CCD a seller). One lane, a one-hour cycle: no
 * call is made on it, and seller 1's wallet closes it right after the raise.
 */
export const RAISE_TAB = { limit: 1n * CCD, raisedTo: 2n * CCD, cycleMs: 3_600_000n, graceMs: 360_000n, maxLanes: 1 } as const;

/**
 * The facts `planLimitRaise` will see right after the raise leg's openTab: the new tab at
 * RAISE_TAB.limit on `line`, whose open total grows by it. The dry run checks the raise against
 * these before anything is sent.
 */
export function tabAfterOpen(
  lineId: bigint,
  line: LineView,
  sellerToken: bigint,
  seller: { readonly owner: Uint8Array; readonly wallet: Uint8Array; readonly key: Uint8Array },
  openedAt: bigint,
): { tab: TabView; line: LineView } {
  const tab: TabView = {
    lineId,
    sellerToken,
    sellerOwner: seller.owner,
    sellerWallet: seller.wallet,
    sellerKey: seller.key,
    limit: RAISE_TAB.limit,
    cycleMs: RAISE_TAB.cycleMs,
    graceMs: RAISE_TAB.graceMs,
    settleWindowMs: 600_000n,
    maxLanes: RAISE_TAB.maxLanes,
    openedAt,
    lanes: [{ seq: 0n, chargedCumulative: 0n }],
    settledTotal: 0n,
    lastSettledCycle: null,
    lastSettledAt: null,
    lastAcked: false,
    lastOnTime: false,
    reportedTotal: 0n,
    status: 'Active',
    closeRequestedAt: null,
    curedAt: null,
    agreementHash: new Uint8Array(32),
  };
  return { tab, line: { ...line, openTotal: line.openTotal + RAISE_TAB.limit } };
}

/** `YYYY-MM-DD-contract-ops-HHMMSSZ`: the date leads the file name. */
export function opsRunIdFor(at: Date): string {
  const iso = at.toISOString();
  return `${iso.slice(0, 10)}-contract-ops-${iso.slice(11, 19).replace(/:/g, '')}Z`;
}

/** Each sender should hold at least this much before a run (a bureau transaction costs about 15 to 50 CCD at testnet rates). */
export const MIN_SENDER_BALANCE = 60n * CCD;
