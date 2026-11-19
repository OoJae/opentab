/**
 * Deterministic explanations of a standing key's record (GDPR Art. 22 transparency): every sentence
 * is a fixed template filled with facts read from tab_bureau events and views, so the same record
 * always gives the same text. No model writes or edits any of it (`generatedBy: 'template'`).
 */
import type { Explain } from '@opentab/indexer-client';
import { iso } from '../ingest/eventData.js';

export interface StandingFacts {
  readonly key: string;
  readonly kind: 'account' | 'subject';
  readonly tier: number | null;
  readonly k: number;
  readonly openLimits: bigint;
  readonly openDefaults: number;
  /** ms since the epoch; 0 when no flag was ever set. */
  readonly flagUntil: bigint;
  readonly defaultsTotal: bigint;
  readonly onTimeCycles: bigint;
  readonly cap: bigint | null;
  readonly lines: bigint;
  readonly openLines: bigint;
  readonly tabs: bigint;
  readonly lateCycles: bigint;
  readonly cures: bigint;
  readonly lastSettlement: { readonly tabId: string; readonly cycle: string; readonly onTime: boolean; readonly at: number } | null;
  readonly lastDefault: { readonly tabId: string; readonly at: number } | null;
  readonly asOfHeight: bigint;
  readonly bureau: string;
}

/** microCCD as CCD with up to 6 decimals, e.g. 500000000 → "500", 1500000 → "1.5". */
export function formatCcd(micro: bigint): string {
  const whole = micro / 1_000_000n;
  const frac = (micro % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '');
  return frac === '' ? whole.toString() : `${whole}.${frac}`;
}

const plural = (n: bigint, one: string, many: string): string => `${n} ${n === 1n ? one : many}`;

export function explainFacts(f: StandingFacts, nowMs: number): string[] {
  const facts: string[] = [];
  facts.push(
    f.kind === 'account'
      ? `This standing key is the owner account ${f.key}: it records the owner's T0 lines and is the linked key of the owner's T1 and T2 lines.`
      : `This standing key is a verified-subject key${f.tier === null ? '' : ` for tier T${f.tier}`}: a keyed hash of the attested document details, not the details themselves.`,
  );
  facts.push(
    f.cap === null || f.tier === null
      ? `Ladder step k = ${f.k}.`
      : `Ladder step k = ${f.k}; at tier T${f.tier} the bureau caps the line limits open under this key at ${formatCcd(f.cap)} CCD.`,
  );
  facts.push(`Line limits open under this key: ${formatCcd(f.openLimits)} CCD${f.cap === null ? '' : ` of ${formatCcd(f.cap)} CCD`}.`);
  facts.push(`Lines: ${f.lines} opened, ${f.openLines} still open; ${plural(f.tabs, 'tab', 'tabs')} opened with sellers.`);
  facts.push(`Cycles settled on time: ${f.onTimeCycles}.${f.lateCycles > 0n ? ` Cycles settled late: ${f.lateCycles}.` : ''}`);
  if (f.lastSettlement !== null) {
    const s = f.lastSettlement;
    facts.push(`Last settlement: tab ${s.tabId}, cycle ${s.cycle}, ${s.onTime ? 'on time' : 'late'}, at ${iso(s.at)}.`);
  }
  if (f.defaultsTotal === 0n && f.openDefaults === 0) {
    facts.push('No default has been reported against this key.');
  } else {
    facts.push(
      `Defaults reported: ${f.defaultsTotal} in total, ${f.openDefaults} still open${f.cures > 0n ? `; ${plural(f.cures, 'cure', 'cures')} recorded` : ''}.`,
    );
    if (f.lastDefault !== null) facts.push(`Last default report: tab ${f.lastDefault.tabId}, at ${iso(f.lastDefault.at)}.`);
  }
  const until = Number(f.flagUntil);
  if (f.openDefaults > 0 && until > nowMs) {
    facts.push(
      `Flagged until ${iso(until)}: until then, or until the default is cured, every seller that reads the bureau refuses new tabs and calls under this key.`,
    );
  } else if (f.openDefaults > 0 && until > 0) {
    facts.push(`The flag ran until ${iso(until)} and no longer affects decisions; the default stays in the permanent chain history.`);
  } else {
    facts.push('Not flagged.');
  }
  facts.push(`Read from tab_bureau ${f.bureau} as of block ${f.asOfHeight}.`);
  facts.push('To ask for a human review, send POST /v1/review with this key and a reason. A person decides every review.');
  return facts;
}

export function explain(f: StandingFacts, nowMs: number): Explain {
  const facts = explainFacts(f, nowMs);
  return {
    key: f.key,
    facts,
    explanation: `This is the payment standing that tab_bureau records for this key, which sellers reading the bureau check before they extend a tab. ${facts.join(' ')}`,
    generatedBy: 'template',
  };
}
