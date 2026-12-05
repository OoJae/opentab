/**
 * Deterministic standing explanations. The state is a pure function of the facts and the clock;
 * each state has one fixed template. No model is involved: these texts are the authoritative
 * explanation (GDPR Art 22 style "meaningful information about the logic involved").
 */
import type { HistoryEntry, StandingFacts } from './facts.js';

export const STANDING_STATES = ['no_record', 'clean', 'climbing', 'flagged', 'flag_expired', 'flag_cleared', 'cured'] as const;
export type StandingState = (typeof STANDING_STATES)[number];

export interface TemplateExplanation {
  readonly state: StandingState;
  /** Deterministic fact lines, in a fixed order. */
  readonly facts: readonly string[];
  readonly explanation: string;
}

/** microCCD as CCD with up to six decimals, without trailing zeros. */
export function formatCcd(micro: bigint): string {
  const whole = micro / 1_000_000n;
  const frac = (micro % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '');
  return frac === '' ? whole.toString() : `${whole}.${frac}`;
}

const iso = (ms: number): string => new Date(ms).toISOString();

function last(history: readonly HistoryEntry[], kind: HistoryEntry['kind']): HistoryEntry | undefined {
  for (let i = history.length - 1; i >= 0; i--) if (history[i]?.kind === kind) return history[i];
  return undefined;
}

/** Classifies the facts at `nowMs`. */
export function classify(f: StandingFacts, nowMs: number): StandingState {
  if (f.openDefaults > 0) {
    if (f.flagUntil !== null && nowMs < f.flagUntil) return 'flagged';
    const report = last(f.history, 'DefaultReported');
    const cleared = last(f.history, 'FlagCleared');
    return cleared !== undefined && (report === undefined || Date.parse(cleared.at) >= Date.parse(report.at)) ? 'flag_cleared' : 'flag_expired';
  }
  if (f.defaultsTotal > 0) return 'cured';
  if (f.tier === null && f.k === 0 && f.openLimits === 0n && f.onTimeCycles === 0 && f.history.length === 0) return 'no_record';
  return f.k > 0 ? 'climbing' : 'clean';
}

function keyLabel(f: StandingFacts): string {
  return f.kind === 'account' ? `owner account ${f.key}` : `verified subject key ${f.key}`;
}

function tabRef(e: HistoryEntry): string {
  return `${e.tabId === null ? 'a tab' : `tab ${e.tabId}`} at ${e.at} (transaction ${e.txHash})`;
}

/** A key is flagged while it has an open default and `now < flag_until` (spec §3.3). */
function flagLine(f: StandingFacts, nowMs: number): string {
  if (f.flagUntil === null) return 'Flag: none.';
  if (nowMs >= f.flagUntil) return `Flag: ended at ${iso(f.flagUntil)}.`;
  return f.openDefaults > 0 ? `Flag: in effect until ${iso(f.flagUntil)}.` : 'Flag: not in effect; no default is open.';
}

/** The fact lines, in a fixed order. */
export function factLines(f: StandingFacts, nowMs: number): string[] {
  const lines = [
    `Standing key: ${keyLabel(f)}.`,
    f.tier === null ? 'Tier: not set; no credit line names this key yet.' : `Tier: T${f.tier}.`,
    `Cap ladder step k: ${f.k}.`,
    `Open tab limits under this key: ${formatCcd(f.openLimits)} CCD.`,
    `Open defaults: ${f.openDefaults}.`,
    `Defaults recorded in total: ${f.defaultsTotal}.`,
    `Cycles counted as on time (the first settlement in the cycle was on time and acknowledged by the seller): ${f.onTimeCycles}.`,
    flagLine(f, nowMs),
  ];
  const report = last(f.history, 'DefaultReported');
  if (report !== undefined) lines.push(`Last default reported: ${tabRef(report)}.`);
  const cure = last(f.history, 'DefaultCured');
  if (cure !== undefined) {
    // resolveDefault logs DefaultCured then FlagCleared in one transaction: a resolution, not a cure by payment.
    const resolved = f.history.some((e) => e.kind === 'FlagCleared' && e.txHash === cure.txHash);
    lines.push(resolved ? `Last default resolved after a human review, without payment: ${tabRef(cure)}.` : `Last cure: ${tabRef(cure)}.`);
  }
  const cleared = last(f.history, 'FlagCleared');
  if (cleared !== undefined) {
    lines.push(`Last flag cleared after human review: ${cleared.at} (transaction ${cleared.txHash}${cleared.evidenceHash === null ? '' : `, evidence hash ${cleared.evidenceHash}`}).`);
  }
  return lines;
}

const HISTORY = 'Chain history is permanent; flags stop affecting decisions after the TTL.';
const PAY_AS_YOU_GO = 'Exact pay-as-you-go payments remain possible; no credit is extended.';
const REVIEW =
  "If you believe a report is wrong, request a human review: people decide every review. A decision that changes the record (a flag cleared or a default resolved) is sent on chain by the bureau's admin, carrying only the SHA-256 of the written decision as its evidence hash; the decision itself stays off chain, and a decision to change nothing sends no transaction.";
const RULES = 'Payment standing comes from deterministic rules applied to on-chain events; no AI scores it.';

function body(state: StandingState, f: StandingFacts, nowMs: number): string[] {
  const report = last(f.history, 'DefaultReported');
  const cleared = last(f.history, 'FlagCleared');
  switch (state) {
    case 'no_record':
      return [
        'No credit line names this standing key and the bureau has recorded nothing about it: no default and no flag.',
        'Each seller decides with its own policy whether to open a tab.',
      ];
    case 'clean':
      return [
        `No default is recorded under this key. Its open tab limits total ${formatCcd(f.openLimits)} CCD and it has ${f.onTimeCycles} cycle(s) counted as on time (settled on time and acknowledged by the seller).`,
        'Sellers that read the bureau see no flag.',
      ];
    case 'climbing':
      return [
        `No default is recorded under this key. It has climbed ${f.k} step(s) of the cap ladder through on-time settlements acknowledged by distinct sellers, which raises the limit its lines may hold.`,
        `Its open tab limits total ${formatCcd(f.openLimits)} CCD and it has ${f.onTimeCycles} cycle(s) counted as on time (settled on time and acknowledged by the seller).`,
      ];
    case 'flagged':
      return [
        `A seller proved a default on chain from the buyer's own signed vouchers${report === undefined ? '' : `, most recently on ${tabRef(report)}`}.`,
        `Until ${iso(f.flagUntil ?? nowMs)}, every seller that reads the bureau refuses new credit for this ${f.kind === 'account' ? 'owner account' : 'verified subject'}: check_spend answers NoGo (OwnerDefaulted) and new handshakes are refused with 403 owner_defaulted.`,
        PAY_AS_YOU_GO,
        'To cure it, settle the defaulted tab up to its reported total with one settleTab: the tab returns to Active and the open default is released.',
        REVIEW,
      ];
    case 'flag_expired':
      return [
        `An open default remains on record, but its flag ended at ${f.flagUntil === null ? 'an earlier time' : iso(f.flagUntil)}, so it no longer affects decisions at sellers that read the bureau.`,
        'The defaulted tab stays Defaulted until it is settled up to its reported total.',
        HISTORY,
        REVIEW,
      ];
    case 'flag_cleared':
      return [
        `An open default remains on record, but its flag was cleared${cleared === undefined ? '' : ` at ${cleared.at}`} after a human review.`,
        'The defaulted tab stays Defaulted until it is settled or the review resolves it.',
        HISTORY,
      ];
    case 'cured':
      return [
        `${f.defaultsTotal} default(s) were recorded under this key and none is open now: each was cured by settling the tab, or resolved after a human review.`,
        `After a default the cap ladder restarts from step 0; it is at step ${f.k} now.`,
        HISTORY,
      ];
  }
}

/** The deterministic explanation of `facts` at `nowMs`. */
export function explainStanding(f: StandingFacts, nowMs: number): TemplateExplanation {
  const state = classify(f, nowMs);
  const explanation = [`Payment standing of ${keyLabel(f)}.`, ...body(state, f, nowMs), RULES].join(' ');
  return { state, facts: factLines(f, nowMs), explanation };
}
