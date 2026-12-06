/**
 * The per-agent readiness checks. Each is a pure function of facts Scout gathered (chain reads, the
 * fetched card, the hosted badge cross-check, data bought from a seller) and returns a status plus
 * short facts in Scout's own words. Verdicts come only from here, never from a model.
 */
import { jsonRpcInterface, type CardParse } from '@opentab/agent-kit';
import type { AgentDetail, Cis8Key, WalletHistory } from '@opentab/indexer-client';
import {
  type AccountEvidence,
  type AgentView,
  type BadgeVerdict,
  type Cis8Registration,
  externalKeyIdEquals,
  isKeyBoundTo,
  yearMonthBounds,
} from '@opentab/registry';
import { CHECK_IDS, type CheckId, type CheckResult, type CheckStatus } from './types.js';
import { checkAgentUri } from './uri.js';

const DAY_MS = 86_400_000;
const MAX_FACT_CHARS = 160;

/** Everything Scout knows about one agent when it runs the checks. */
export interface AgentFacts {
  readonly token: bigint;
  /** `agentOf` on chain; null when there is no such agent. */
  readonly agent: AgentView | null;
  /** True when the chain could not be read (then `agent` is null and most checks are unknown). */
  readonly chainUnavailable: boolean;
  /** Local badge recomputation over the fetched card; null when the agent could not be read. */
  readonly verdict: BadgeVerdict | null;
  /** The hosted check-badge verdict, or null when it could not be read. */
  readonly hostedValid: boolean | null;
  /** The card parsed as an A2A v1.0 Agent Card; null when no card bytes were fetched. */
  readonly cardParse: CardParse | null;
  /** CIS-8 `ownerOfKey` for the agent's external reference; null when it was not read. */
  readonly binding: { readonly registration: Cis8Registration | null } | 'unavailable' | null;
  /** Bought from a seller; null when not purchased. */
  readonly detail: AgentDetail | null;
  readonly walletHistory: WalletHistory | null;
  /** The owner's CIS-8 keys, bought from a seller; null when not purchased. */
  readonly ownerKeys: readonly Cis8Key[] | null;
  /** The owner's credentials from getAccountInfo, or 'unavailable'. */
  readonly credentials: AccountEvidence | 'unavailable';
}

export interface CheckOptions {
  readonly now: number;
  readonly recentDays: number;
}

function short(s: string): string {
  return s.length <= MAX_FACT_CHARS ? s : `${s.slice(0, MAX_FACT_CHARS - 1)}…`;
}

function result(id: CheckId, status: CheckStatus, facts: readonly string[]): CheckResult {
  return { id, status, facts: facts.map(short) };
}

export function checkBadge(f: AgentFacts): CheckResult {
  const id = 'badge_valid';
  if (f.verdict === null) return result(id, 'unknown', [f.chainUnavailable ? 'the chain could not be read' : 'the agent was not found on chain']);
  const local = f.verdict.badgeValid;
  const localFact = local ? 'local recomputation: badge valid' : `local recomputation: badge invalid (${f.verdict.issues.slice(0, 2).join('; ') || 'no detail'})`;
  if (f.hostedValid === null) return result(id, local ? 'pass' : 'fail', [localFact, 'hosted check-badge: unavailable']);
  const hostedFact = `hosted check-badge: ${f.hostedValid ? 'valid' : 'invalid'}`;
  if (f.hostedValid !== local) return result(id, 'warn', [localFact, hostedFact, 'the two verdicts disagree']);
  return result(id, local ? 'pass' : 'fail', [localFact, hostedFact]);
}

export function checkPayTo(f: AgentFacts): CheckResult {
  const id = 'pay_to_wallet';
  const a = f.agent;
  if (a === null) return result(id, 'unknown', ['the agent could not be read']);
  if (a.agentWallet === null) return result(id, 'fail', ['no agentWallet is set in the registry']);
  if (a.agentWallet === a.ownerAccount) return result(id, 'fail', ['the agentWallet is the owner account']);
  const notOwner = 'the agentWallet is not the owner account';
  if (f.verdict === null || f.verdict.card === null || !f.verdict.checks.card_fetched) return result(id, 'unknown', [notOwner, 'card not fetched; its payTo was not compared']);
  if (f.verdict.card.wallet === null) return result(id, 'fail', [notOwner, 'the card declares no testnet agentWallet']);
  if (!f.verdict.walletMatches) return result(id, 'fail', [notOwner, 'the card agentWallet differs from the registry agentWallet']);
  return result(id, 'pass', [notOwner, 'the card agentWallet equals the registry agentWallet']);
}

export function checkCis8Binding(f: AgentFacts): CheckResult {
  const id = 'cis8_binding';
  const a = f.agent;
  if (a === null) return result(id, 'unknown', ['the agent could not be read']);
  const ownerKeys = f.ownerKeys === null ? [] : [`the owner has ${f.ownerKeys.filter((k) => k.status === 'Active').length} Active CIS-8 key(s)`];
  const ref = a.externalReference;
  if (ref === null) return result(id, 'n/a', ['the agent references no CIS-8 key', ...ownerKeys]);
  if (f.binding === null || f.binding === 'unavailable') return result(id, 'unknown', ['CIS-8 ownerOfKey could not be read', ...ownerKeys]);
  const reg = f.binding.registration;
  if (reg === null) return result(id, 'fail', ['the referenced key is not registered in CIS-8', ...ownerKeys]);
  if (isKeyBoundTo(reg, a.ownerAccount, ref.key)) return result(id, 'pass', [`the referenced ${ref.key.namespace} key is Active and owned by the agent owner`, ...ownerKeys]);
  if (reg.status !== 'Active') return result(id, 'fail', ['the referenced key is revoked', ...ownerKeys]);
  if (!externalKeyIdEquals(reg.externalKey, ref.key)) return result(id, 'fail', ['the registration is for another encoding of the key', ...ownerKeys]);
  return result(id, 'fail', ['the referenced key is registered to another account', ...ownerKeys]);
}

/** An agent's registration: its transaction(s) and its block time (ms), as far as Scout knows them. */
export interface Registration {
  readonly txHashes: ReadonlySet<string>;
  readonly atMs: number | null;
}

/**
 * Whether a wallet set (a `walletChanged` event or a wallet-history item) belongs to the agent's
 * registration: the registration transaction sets the agent's first wallet and emits
 * `walletChanged` with it, which is not a change. It belongs when it came in the registration
 * transaction, or at the registration's block time (`registered_at`) when the transaction is not known.
 */
export function registrationWalletSet(reg: Registration, item: { readonly txHash: string; readonly at: string }): boolean {
  return reg.txHashes.has(item.txHash.toLowerCase()) || (reg.atMs !== null && Date.parse(item.at) === reg.atMs);
}

/** The registration of an agent as the bought detail and the chain record give it. */
export function registrationOf(detail: AgentDetail | null, agent: AgentView | null): Registration {
  const txHashes = new Set((detail?.history ?? []).filter((e) => e.kind === 'registered').map((e) => e.txHash.toLowerCase()));
  const fromDetail = detail === null ? Number.NaN : Date.parse(detail.registeredAt);
  const atMs = Number.isFinite(fromDetail) ? fromDetail : agent === null ? null : Number(agent.registeredAt);
  return { txHashes, atMs };
}

export function checkRecentChanges(f: AgentFacts, o: CheckOptions): CheckResult {
  const id = 'recent_changes';
  if (f.detail === null && f.walletHistory === null) return result(id, 'unknown', ['registry history was not purchased']);
  const since = o.now - o.recentDays * DAY_MS;
  const recent = (at: string): boolean => Date.parse(at) >= since;
  const reg = registrationOf(f.detail, f.agent);
  const transfers = f.detail?.history.filter((e) => e.kind === 'transferred' && recent(e.at)).length ?? 0;
  const fromDetail = f.detail?.history.filter((e) => e.kind === 'walletChanged' && recent(e.at) && !registrationWalletSet(reg, e)).length ?? 0;
  const fromHistory = f.walletHistory?.items.filter((i) => recent(i.at) && !registrationWalletSet(reg, i)).length ?? 0;
  const walletChanges = Math.max(fromDetail, fromHistory);
  if (transfers === 0 && walletChanges === 0) return result(id, 'pass', [`no transfers or wallet changes in the last ${o.recentDays} days`]);
  return result(id, 'warn', [
    `${transfers} transfer(s) of the agent token in the last ${o.recentDays} days`,
    `${walletChanges} agentWallet change(s) in the last ${o.recentDays} days`,
  ]);
}

export function checkUri(f: AgentFacts): CheckResult {
  if (f.agent === null) return result('agent_uri_safety', 'unknown', ['the agent could not be read']);
  return checkAgentUri(f.agent.agentUri);
}

export function checkA2a(f: AgentFacts): CheckResult {
  const id = 'a2a_conformance';
  if (f.cardParse === null) return result(id, 'unknown', ['no card bytes were fetched']);
  if (!f.cardParse.ok) return result(id, 'fail', ['the card is not an A2A v1.0 Agent Card', ...f.cardParse.issues.slice(0, 3)]);
  const card = f.cardParse.card;
  const v1 = card.supportedInterfaces.filter((i) => i.protocolVersion.split('.')[0] === '1');
  if (v1.length === 0) return result(id, 'warn', ['the card parses but declares no A2A 1.x interface']);
  return result(id, 'pass', [`A2A v1.0 card with ${v1.length} 1.x interface(s)`, jsonRpcInterface(card) === undefined ? 'no JSON-RPC interface' : 'JSON-RPC interface declared']);
}

export function checkCredentials(f: AgentFacts, o: CheckOptions): CheckResult {
  const id = 'credential_valid_to';
  if (f.credentials === 'unavailable') return result(id, 'unknown', ['the owner account could not be read']);
  const ends = f.credentials.credentials.map((c) => ({ ym: c.policy.validTo, end: yearMonthBounds(c.policy.validTo).endExclusive }));
  if (ends.length === 0) return result(id, 'unknown', ['the owner account lists no credentials']);
  const earliest = ends.reduce((a, b) => (b.end < a.end ? b : a));
  const month = `${earliest.ym.slice(0, 4)}-${earliest.ym.slice(4)}`;
  if (earliest.end <= o.now) return result(id, 'fail', [`an owner credential expired at the end of ${month}`]);
  if (earliest.end <= o.now + 30 * DAY_MS) return result(id, 'warn', [`an owner credential expires at the end of ${month}`]);
  return result(id, 'pass', [`owner credentials are valid through ${month} at least`]);
}

/** All checks for one agent, in {@link CHECK_IDS} order. */
export function runChecks(f: AgentFacts, o: CheckOptions): CheckResult[] {
  const out = [checkBadge(f), checkPayTo(f), checkCis8Binding(f), checkRecentChanges(f, o), checkUri(f), checkA2a(f), checkCredentials(f, o)];
  return CHECK_IDS.map((id) => out.find((r) => r.id === id) as CheckResult);
}

export type CheckCounts = Record<CheckId, Record<CheckStatus, number>>;

/** Status counts per check over many agents. */
export function countChecks(all: readonly (readonly CheckResult[])[]): CheckCounts {
  const counts = Object.fromEntries(CHECK_IDS.map((id) => [id, { pass: 0, warn: 0, fail: 0, unknown: 0, 'n/a': 0 }])) as CheckCounts;
  for (const results of all) for (const r of results) counts[r.id][r.status] += 1;
  return counts;
}
