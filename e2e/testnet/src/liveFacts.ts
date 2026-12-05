/**
 * What the LIVE rejection dry-runs (test/rejections.live.test.ts) expect, derived from the chain at
 * the block they run against instead of fixed in the test: the state of the CI line and of its
 * owner changes (the line runs out, a nightly that stops can leave the owner flagged), so an
 * expectation written down once expires. Pure: the test reads the views and passes them in.
 */
import type { BureauErrorName, LineView, Standing, StandingKey } from '@opentab/codec';

/** `Standing::is_flagged`. */
export function flaggedAt(s: Standing, nowMs: bigint): boolean {
  return s.openDefaults > 0 && nowMs < s.flagUntil;
}

/**
 * The standing keys contract.rs `owner_flagged` reads for `line`: its own standing key and, for a
 * line whose key is a subject (T1/T2), the owner's account key (`linked_key`). A T0 line has one.
 */
export function standingKeysOf(line: LineView): StandingKey[] {
  return line.standingKey.kind === 'subject' ? [line.standingKey, { kind: 'account', account: line.owner }] : [line.standingKey];
}

/** `owner_flagged`: any of the standings of {@link standingKeysOf} is flagged at `nowMs`. */
export function ownerFlaggedAt(standings: readonly Standing[], nowMs: bigint): boolean {
  return standings.some((s) => flaggedAt(s, nowMs));
}

/**
 * The code `openTab` answers on `line` at `nowMs` for a fresh agreement whose signatures do not
 * verify, in the order contract.rs `open_tab` checks: the line exists, is Active, has not run out,
 * its owner is not flagged (`standings`: those of {@link standingKeysOf}); then the buyer's
 * signature (BadSignature).
 */
export function junkOpenTabReject(line: LineView | null, standings: readonly Standing[], nowMs: bigint): BureauErrorName {
  if (line === null) return 'NotFound';
  if (line.status !== 'Active') return 'LineNotActive';
  if (nowMs >= line.validUntil) return 'Expired';
  if (ownerFlaggedAt(standings, nowMs)) return 'Flagged';
  return 'BadSignature';
}

/** The first tab of `tabs` (id and status at the block) that is Closed, or null. A Closed tab stays Closed. */
export function closedTab(tabs: readonly { readonly tabId: bigint; readonly status: string | null }[]): bigint | null {
  return tabs.find((t) => t.status === 'Closed')?.tabId ?? null;
}

/** One line for the results table: what the block showed, so a changed expectation explains itself. */
export function factsText(lineId: bigint, line: LineView | null, standings: readonly Standing[], nowMs: bigint): string {
  if (line === null) return `line ${lineId} missing`;
  const left = line.validUntil > nowMs ? `${(Number(line.validUntil - nowMs) / 86_400_000) | 0} days left` : 'run out';
  const openDefaults = standings.map((s) => s.openDefaults).join('/');
  return `line ${lineId} ${line.status}, ${left}; owner ${ownerFlaggedAt(standings, nowMs) ? 'flagged' : 'not flagged'} (open defaults ${openDefaults})`;
}
