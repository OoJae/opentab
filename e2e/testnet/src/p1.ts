/**
 * Whether the golden path's local tab-gates run the handshake's P1 checks (spec §5,
 * services/tab-gate src/handshake.ts), decided at the start of each run from what those checks would
 * find for the CI buyer, with the same adapters the deployed gates use (`registryAdapters` of
 * @opentab/handshake):
 *
 * - **badge**: the CI buyer's badge (agent 1307) must recompute valid: its card at `agent_uri` hashes
 *   to `metadata_hash` and carries the badge block. Until e2e/testnet/notary-repair.ts has repaired
 *   and pinned the card, 1307's `agent_uri` is a placeholder (`https://ci.opentab.invalid/...`) and
 *   the run falls back to the P0 handshake, as before, saying so in one log line;
 * - **credentials**: every identity credential of the line owner (CI_OWNER) must stay valid through
 *   the CI line's `valid_until`; otherwise a gate with this check would refuse the line with
 *   `owner_credential_expired`, so it stays off and the run says why. With no line to check against
 *   (a dry run before the first line is opened) it stays off too;
 * - **rate limits**: the deployed defaults (5 handshakes per badge, then one every 10 s; 30 per
 *   client, then one a second), on with the badge check. A refusal (`owner_defaulted`) is decided
 *   before the rate limit, so the run's refusal check is unaffected;
 * - **own card**: always off here. A local gate answers on a `http://127.0.0.1:<port>` URL that no
 *   registered card can declare, and the CI sellers' cards are placeholders.
 *
 * The CI sellers' policy admits invalid badges (`admitBadgeInvalid`), so a badge check that finds the
 * badge invalid, or cannot fetch the card, never refuses the CI buyer: the nightly stays green either
 * way. That is checked, not assumed: the probe reads each run seller's policy from the bureau
 * (`sellerOf`), and the badge check stays off unless every one of them admits invalid badges. The
 * run records what the gates' badge checks answered (each gate has adapters of its own, as a deployed
 * gate does, and reads the card over the network on its first handshake) and warns, without failing,
 * when seller 1's check differs from this decision.
 *
 * Pure: run.ts reads the probe; tests feed it values.
 */

/** What the P1 adapters answered for the CI buyer and the owners of the run's lines, or why they could not. */
export interface P1Probe {
  readonly badge: { readonly valid: boolean; readonly issues: readonly string[] } | { readonly error: string };
  /**
   * Each CI line the run's handshakes use (the default line, and the optional legs' lines when they
   * run): its `valid_until` and, for each credential of its owner, the first millisecond after it
   * expires.
   */
  readonly lines: readonly { readonly lineId: bigint; readonly validUntil: bigint; readonly expiries: readonly bigint[] | { readonly error: string } }[];
  /**
   * Each CI seller whose gate the run starts: whether its policy on the bureau admits invalid badges
   * (`sellerOf(token).policy.admitBadgeInvalid`), or why it could not be read.
   */
  readonly sellers: readonly { readonly token: bigint; readonly admitBadgeInvalid: boolean | { readonly error: string } }[];
}

export interface P1Decision {
  /** Turn the badge check (and the rate limits) on at the CI tab-gates. */
  readonly badge: boolean;
  /** Turn the line owner's credential check on. */
  readonly credentials: boolean;
  /** One line for the log and the record. */
  readonly reason: string;
}

const day = (ms: bigint): string => new Date(Number(ms)).toISOString().slice(0, 10);

/** Why line `l`'s owner would be refused by the credential check, or null when it would pass. */
function credentialProblem(l: P1Probe['lines'][number]): string | null {
  const c = l.expiries;
  if ('error' in c) return `line ${l.lineId}: the owner's credentials could not be read (${c.error})`;
  if (c.length === 0) return `line ${l.lineId}: the owner has no credential on chain`;
  const first = c.reduce((m, e) => (e < m ? e : m));
  return first <= l.validUntil ? `line ${l.lineId}: a credential of the owner expires (${day(first)}) before the line (${day(l.validUntil)})` : null;
}

/** Why seller `s`'s gate could refuse the CI buyer over its badge, or null when its policy admits invalid badges. */
function admitProblem(s: P1Probe['sellers'][number]): string | null {
  const a = s.admitBadgeInvalid;
  if (typeof a !== 'boolean') return `seller ${s.token}'s policy could not be read (${a.error})`;
  return a ? null : `seller ${s.token}'s policy refuses invalid badges`;
}

/** The decision for a run, from what the P1 adapters answered. */
export function decideP1(probe: P1Probe): P1Decision {
  const b = probe.badge;
  if ('error' in b) return { badge: false, credentials: false, reason: `the CI buyer's badge could not be checked (${b.error}): P0 handshake only, as before` };
  if (!b.valid) return { badge: false, credentials: false, reason: `the CI buyer's badge is not valid (${b.issues.slice(0, 2).join('; ') || 'no reason given'}): P0 handshake only, as before; e2e/testnet/notary-repair.ts repairs it` };
  // A gate that refuses invalid badges could fail the nightly on one flaky card fetch.
  const refusing = probe.sellers.map(admitProblem).filter((p): p is string => p !== null);
  if (refusing.length > 0) return { badge: false, credentials: false, reason: `the CI buyer's badge is valid, but ${refusing.join('; ')}, so a badge check could fail the run: P0 handshake only` };
  if (probe.lines.length === 0) return { badge: true, credentials: false, reason: "badge check on; the credential check stays off (no CI line to check the owner's credentials against yet)" };
  const problems = probe.lines.map(credentialProblem).filter((p): p is string => p !== null);
  if (problems.length > 0) return { badge: true, credentials: false, reason: `badge check on; the credential check stays off (${problems.join('; ')})` };
  const last = probe.lines.reduce((m, l) => (l.validUntil > m ? l.validUntil : m), 0n);
  return { badge: true, credentials: true, reason: `badge and credential checks on: the CI buyer's badge is valid and every line owner's credentials outlast the lines (to ${day(last)})` };
}

/** A badge verdict the gate's check returned during the run. */
export interface ObservedBadge {
  /** The gate that checked: `seller 1`, `seller 2`, `seller 3`. */
  readonly gate: string;
  readonly tokenId: bigint;
  readonly valid: boolean | null;
  /** Why the check failed, when it threw (an unreachable card host is reported, not cached). */
  readonly error: string | null;
  readonly ms: number;
}

/** The record's line about the gate's badge checks of the CI buyer during the run. */
export function observedLine(decision: P1Decision, observed: readonly ObservedBadge[], buyer: bigint): string {
  if (!decision.badge) return `off: ${decision.reason}`;
  const mine = observed.filter((o) => o.tokenId === buyer);
  if (mine.length === 0) return `on (${decision.reason}); no handshake reached the badge check`;
  const valid = mine.filter((o) => o.valid === true).length;
  const slowest = Math.max(...mine.map((o) => o.ms));
  return `on (${decision.reason}); the gates checked the CI buyer's badge ${mine.length} time(s), ${valid} valid, slowest ${slowest} ms`;
}
