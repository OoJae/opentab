/**
 * The admin side of a human review (docs/runbooks/review.md): `clearFlag(StandingKey,
 * evidence_hash)` or `resolveDefault(tab_id, evidence_hash)` on tab_bureau, sent by the bureau's
 * admin (DEPLOYER) once an operator has decided a review request.
 *
 * Every run checks, before anything is signed:
 * - the node is testnet, and the bureau's `config` names an admin;
 * - the decision record (decision.ts) is for this bureau, this action and this key or tab; its
 *   SHA-256 becomes the on-chain `evidence_hash`;
 * - clearFlag: the key has a record and is flagged now (clearing an unflagged key changes nothing
 *   worth a transaction); resolveDefault: the tab is Defaulted and its line's standing key is the
 *   one the decision names;
 * - a dry run (InvokeInstance as the admin, no key needed) succeeds.
 *
 * The dry-run mode stops there. `--execute` then loads the admin's key file by path, refuses a key
 * that is not the admin's, sends the call (onboard's `submitUpdate`: a second dry run, energy +20 %,
 * sign, send, wait for finalization), and checks the events (`FlagCleared` with the evidence hash,
 * after `DefaultCured` for resolveDefault) and the state after (the key no longer flagged; the tab
 * Active). Nothing here prints or logs key material.
 */
import {
  accountAddressFromBase58,
  accountAddressToBase58,
  type BureauEvent,
  bureauErrorName,
  bytesEqual,
  type ContractAddress,
  encodeClearFlagParams,
  encodeResolveDefaultParams,
  fromHex,
  isAccountAddress,
  isFlagged,
  type LineView,
  type Standing,
  type StandingKey,
  type TabView,
  toHex,
} from '../../../packages/codec/src/index.js';
import { type Decision, evidenceHash, parseDecision } from './decision.js';

export type ReviewAction = { readonly kind: 'clearFlag'; readonly key: StandingKey } | { readonly kind: 'resolveDefault'; readonly tabId: bigint };

/** A standing key as text: the owner account (base58) or the subject key (64 lowercase hex). */
export function parseStandingKey(text: string): StandingKey | null {
  if (/^[0-9a-f]{64}$/.test(text)) return { kind: 'subject', subjectKey: fromHex(text, 32) };
  if (isAccountAddress(text)) return { kind: 'account', account: accountAddressFromBase58(text) };
  return null;
}

export function standingKeyText(key: StandingKey): string {
  return key.kind === 'account' ? accountAddressToBase58(key.account) : toHex(key.subjectKey);
}

/** One bureau call (the shape @opentab/onboard's chain and submitUpdate take). */
export interface BureauUpdate {
  readonly sender: string;
  readonly contract: ContractAddress;
  readonly receiveName: string;
  readonly parameter: Uint8Array;
  readonly amount: bigint;
}

export function reviewUpdate(action: ReviewAction, evidence: Uint8Array, admin: string, bureau: ContractAddress): BureauUpdate {
  const parameter =
    action.kind === 'clearFlag'
      ? encodeClearFlagParams({ key: action.key, evidenceHash: evidence })
      : encodeResolveDefaultParams({ tabId: action.tabId, evidenceHash: evidence });
  return { sender: admin, contract: bureau, receiveName: `tab_bureau.${action.kind}`, parameter, amount: 0n };
}

/** Why the decision record does not authorize `action` on `bureauText`; empty when it does. */
export function decisionProblems(d: Decision, action: ReviewAction, bureauText: string): string[] {
  const problems: string[] = [];
  if (d.bureau !== bureauText) problems.push(`the decision is for bureau ${d.bureau}, not ${bureauText}`);
  if (action.kind === 'clearFlag') {
    if (d.action !== 'clear_flag') problems.push(`the decision is ${d.action}, not clear_flag`);
    if (d.standingKey !== standingKeyText(action.key)) problems.push(`the decision names standing key ${d.standingKey}, not ${standingKeyText(action.key)}`);
  } else {
    if (d.action !== 'resolve_default') problems.push(`the decision is ${d.action}, not resolve_default`);
    if (d.tabId !== action.tabId.toString()) problems.push(`the decision names tab ${d.tabId ?? 'none'}, not ${action.tabId}`);
  }
  return problems;
}

/** What the chain says about the call's subject, read before anything is signed. */
export interface ReviewState {
  readonly nowMs: bigint;
  /** clearFlag: `standingOf(key)` (all zero for a key the bureau does not know). */
  readonly standing?: Standing;
  /** resolveDefault: `tabOf(tab)` and its line. */
  readonly tab?: TabView | null;
  readonly line?: LineView | null;
}

const isZero = (s: Standing): boolean => s.k === 0 && s.openLimits === 0n && s.openDefaults === 0 && s.flagUntil === 0n && s.defaultsTotal === 0 && s.onTimeCycles === 0;

/** Why the call should not be sent now; empty when it may. */
export function preconditionProblems(action: ReviewAction, state: ReviewState, d: Decision): string[] {
  if (action.kind === 'clearFlag') {
    const s = state.standing;
    if (s === undefined || isZero(s)) return [`standing key ${standingKeyText(action.key)} has no record (clearFlag would be rejected NotFound)`];
    if (!isFlagged(s, state.nowMs)) {
      return [`standing key ${standingKeyText(action.key)} is not flagged (open defaults ${s.openDefaults}, flag until ${new Date(Number(s.flagUntil)).toISOString()}): nothing to clear`];
    }
    return [];
  }
  const tab = state.tab ?? null;
  if (tab === null) return [`tab ${action.tabId} does not exist`];
  const problems: string[] = [];
  if (tab.status !== 'Defaulted') problems.push(`tab ${action.tabId} is ${tab.status}, not Defaulted`);
  const line = state.line ?? null;
  if (line === null) problems.push(`line ${tab.lineId} of tab ${action.tabId} does not exist`);
  else if (standingKeyText(line.standingKey) !== d.standingKey) {
    problems.push(`tab ${action.tabId}'s line ${tab.lineId} has standing key ${standingKeyText(line.standingKey)}, the decision names ${d.standingKey}`);
  }
  return problems;
}

/** Why the finalized call's events are not the ones it must log; empty when they are. */
export function eventProblems(action: ReviewAction, evidence: Uint8Array, events: readonly BureauEvent[]): string[] {
  const flagCleared = (e: BureauEvent | undefined): boolean => e?.type === 'FlagCleared' && bytesEqual(e.evidenceHash, evidence);
  if (action.kind === 'clearFlag') {
    return events.length === 1 && flagCleared(events[0]) ? [] : [`expected exactly FlagCleared(${toHex(evidence)}), got ${events.map((e) => e.type).join(', ') || 'no event'}`];
  }
  const cured = events[0];
  return events.length === 2 && cured?.type === 'DefaultCured' && cured.tabId === action.tabId && flagCleared(events[1])
    ? []
    : [`expected DefaultCured(${action.tabId}) then FlagCleared(${toHex(evidence)}), got ${events.map((e) => e.type).join(', ') || 'no event'}`];
}

/** Why the state after the call is not what it must be; empty when it is. */
export function afterProblems(action: ReviewAction, after: ReviewState): string[] {
  if (action.kind === 'clearFlag') {
    return after.standing !== undefined && !isFlagged(after.standing, after.nowMs) ? [] : [`standing key ${standingKeyText(action.key)} is still flagged`];
  }
  return after.tab?.status === 'Active' ? [] : [`tab ${action.tabId} is ${after.tab?.status ?? 'missing'}, not Active`];
}

/** Read-only chain access the review needs (gRPC adapter in adapters.ts; fakes in tests). */
export interface ReviewChain {
  /** Throws unless the node is on testnet. */
  assertTestnet(): Promise<void>;
  /** The bureau's admin (`config` view), base58. */
  admin(): Promise<string>;
  standingOf(key: StandingKey): Promise<Standing>;
  tabOf(tabId: bigint): Promise<TabView | null>;
  lineOf(lineId: bigint): Promise<LineView | null>;
  /** InvokeInstance as `update.sender`. */
  dryRun(update: BureauUpdate): Promise<{ readonly ok: true; readonly usedEnergy: bigint } | { readonly ok: false; readonly rejectCode: number | null; readonly reason: string }>;
}

/** The admin's account, from its key file: sends one update and waits for finalization. */
export interface AdminSender {
  readonly address: string;
  send(update: BureauUpdate): Promise<{ readonly txHash: string; readonly events: readonly BureauEvent[] }>;
  /** Wipes the key from memory. */
  close(): void;
}

export interface ReviewOptions {
  readonly action: ReviewAction;
  /** The exact bytes of the decision record file. */
  readonly decisionBytes: Uint8Array;
  readonly execute: boolean;
  readonly bureau: ContractAddress;
  readonly bureauText: string;
  readonly chain: ReviewChain;
  /** Loads the admin key; called only with `execute`. */
  readonly openSender: () => Promise<AdminSender>;
  readonly now?: () => number;
  readonly log?: (msg: string, fields?: Record<string, unknown>) => void;
}

export interface ReviewResult {
  readonly ok: boolean;
  readonly mode: 'dry-run' | 'execute';
  readonly action: 'clearFlag' | 'resolveDefault';
  readonly subject: string;
  readonly reviewId: string | null;
  readonly evidenceHash: string;
  readonly admin: string | null;
  readonly dryRunEnergy: bigint | null;
  readonly txHash: string | null;
  readonly problems: readonly string[];
}

const subjectOf = (a: ReviewAction): string => (a.kind === 'clearFlag' ? `standing key ${standingKeyText(a.key)}` : `tab ${a.tabId}`);

async function readState(chain: ReviewChain, action: ReviewAction, nowMs: bigint): Promise<ReviewState> {
  if (action.kind === 'clearFlag') return { nowMs, standing: await chain.standingOf(action.key) };
  const tab = await chain.tabOf(action.tabId);
  return { nowMs, tab, line: tab === null ? null : await chain.lineOf(tab.lineId) };
}

/** Checks, dry-runs and (with `execute`) sends one review call. Never throws for a refused precondition. */
export async function runReview(o: ReviewOptions): Promise<ReviewResult> {
  const log = o.log ?? (() => undefined);
  const now = o.now ?? Date.now;
  const evidence = evidenceHash(o.decisionBytes);
  const base = { mode: o.execute ? ('execute' as const) : ('dry-run' as const), action: o.action.kind, subject: subjectOf(o.action), evidenceHash: toHex(evidence) };
  const fail = (problems: string[], extra: Partial<ReviewResult> = {}): ReviewResult => ({
    ok: false,
    ...base,
    reviewId: null,
    admin: null,
    dryRunEnergy: null,
    txHash: null,
    problems,
    ...extra,
  });

  let decision: Decision;
  try {
    decision = parseDecision(o.decisionBytes);
  } catch (e) {
    return fail([e instanceof Error ? e.message : String(e)]);
  }
  const reviewId = decision.reviewId;
  const mismatch = decisionProblems(decision, o.action, o.bureauText);
  if (mismatch.length > 0) return fail(mismatch, { reviewId });

  await o.chain.assertTestnet();
  const admin = await o.chain.admin();
  const before = await readState(o.chain, o.action, BigInt(now()));
  const pre = preconditionProblems(o.action, before, decision);
  if (pre.length > 0) return fail(pre, { reviewId, admin });

  const update = reviewUpdate(o.action, evidence, admin, o.bureau);
  const dry = await o.chain.dryRun(update);
  if (!dry.ok) {
    const name = dry.rejectCode === null ? null : bureauErrorName(dry.rejectCode);
    return fail([`the dry run as the admin was rejected: ${dry.reason}${dry.rejectCode === null ? '' : ` ${dry.rejectCode}`}${name === null ? '' : ` (${name})`}`], { reviewId, admin });
  }
  log('dry run passed', { action: o.action.kind, subject: base.subject, usedEnergy: dry.usedEnergy, evidenceHash: base.evidenceHash });
  if (!o.execute) return { ok: true, ...base, reviewId, admin, dryRunEnergy: dry.usedEnergy, txHash: null, problems: [] };

  const sender = await o.openSender();
  let sent: { readonly txHash: string; readonly events: readonly BureauEvent[] };
  try {
    if (sender.address !== admin) return fail([`the key file is ${sender.address}, the bureau's admin is ${admin}`], { reviewId, admin, dryRunEnergy: dry.usedEnergy });
    sent = await sender.send(update);
  } finally {
    sender.close();
  }
  log('sent', { action: o.action.kind, txHash: sent.txHash });
  const after = await readState(o.chain, o.action, BigInt(now()));
  const problems = [...eventProblems(o.action, evidence, sent.events), ...afterProblems(o.action, after)];
  return { ok: problems.length === 0, ...base, reviewId, admin, dryRunEnergy: dry.usedEnergy, txHash: sent.txHash, problems };
}
