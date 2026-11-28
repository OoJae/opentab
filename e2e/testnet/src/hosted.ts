/**
 * Evidence of the hosted agents' activity on testnet, as opposed to the CI golden path: transactions
 * the team's deployed agents and their owners sent, gathered afterwards from their hashes. Everything
 * the bundle states is read from the chain: each transaction's kind (the verify kit's own
 * `inferKind`), sender, fee and energy, the lines and tabs it opened, every settlement of each tab
 * with the calls its close voucher proved, and the CCDVRA/CCDVAA anchors an openLine's attestation
 * names (added without being listed). The spec ({@link hostedSpecSchema}) only lists the hashes,
 * the agents' display names and optional notes.
 *
 * A hosted bundle is never a CI record: `run.ci` is false, its id is `YYYY-MM-DD-hosted-HHMMSSZ`
 * (the block time of its newest transaction, so building it again names the same file) and its
 * label starts with "HOSTED (not CI)". Building one fails when a line it touches was opened with the
 * flagged CI attestor.
 *
 * A spec may add what the chain cannot show, each labelled as the operator's own record: receipt
 * logs of a tab the record opens (`receipts`, files the agent's run wrote; they go into the bundle,
 * and `verify demo` re-checks every voucher and receipt against the line and tab on chain), a burst
 * measurement (`burst`: the buyer wallet's next account nonce before and after, which the run read),
 * and refusals at sellers' public gates (`refusals`: the request sent and the answer, with a curl).
 * The burst and the refusals are in the label and the Markdown only: the bundle has no field for
 * them, and the seller's refusal is not signed.
 *
 * Pure functions: scripts/evidence/hosted-bundle.ts reads the chain and writes the files.
 */
import {
  accountAddressToBase58,
  ascii,
  type BureauEvent,
  bytesEqual,
  type ContractAddress,
  contractAddressEqual,
  decodeOpenLineParams,
  decodeReportDefaultParams,
  decodeSettleTabParams,
  formatContractAddress,
  type LineView,
  type TabView,
  toHex,
} from '@opentab/codec';
import type { EvidenceBundle, ReceiptLog, TxKind } from '@useopentab/cli/bundle';
import { z } from 'zod';
import type { TxFacts } from './chain.js';
import { clip, evidenceBundle, explorerAccount, explorerInstance, explorerTx, type TxMeasure } from './evidence.js';

export const HOSTED_SPEC_FORMAT = 'opentab-hosted-evidence-spec/v1';

const hex32 = z.string().regex(/^[0-9a-f]{64}$/, '32 bytes of lowercase hex');
const u64 = z.string().regex(/^(0|[1-9][0-9]{0,19})$/);
const iso = z.string().datetime({ offset: false });

/** A burst of paid calls on one tab, as the run measured it. */
const burstSchema = z.strictObject({
  tabId: u64,
  /** The buyer agent's display name. */
  buyer: z.string().min(1).max(48),
  /** The buyer wallet whose next account nonce was read (base58). */
  wallet: z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{50}$/),
  calls: z.number().int().min(1).max(100_000),
  lanes: z.number().int().min(1).max(16),
  durationMs: z.number().int().min(0),
  nonceBefore: u64,
  nonceAfter: u64,
  /** Where the buyer process ran and what it dialled, in a sentence. */
  where: z.string().min(1).max(240),
});

/** A seller's public gate refusing a buyer, as the buyer's process sent and recorded it. */
const refusalSchema = z.strictObject({
  at: iso,
  /** The refused buyer agent and the refusing seller agent (display names). */
  buyer: z.string().min(1).max(48),
  seller: z.string().min(1).max(48),
  url: z.string().url().max(256),
  status: z.number().int().min(100).max(599),
  code: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
  requestBody: z.string().min(1).max(8192),
  responseBody: z.string().max(4096),
  curl: z.string().min(1).max(16_384),
  note: z.string().min(1).max(240).optional(),
});

/** What to gather: the transactions (hashes) and how to name what they touch. */
export const hostedSpecSchema = z.strictObject({
  format: z.literal(HOSTED_SPEC_FORMAT),
  /** What the activity was, in a few words; it follows "HOSTED (not CI): " in the bundle label. */
  title: z.string().min(1).max(120),
  /** Display names of CIS-8004 agents by token id; a staged agent's name says STAGED. */
  agents: z.record(z.string().regex(/^(0|[1-9][0-9]{0,19})$/), z.string().min(1).max(48)),
  transactions: z
    .array(z.strictObject({ hash: hex32, note: z.string().min(1).max(120).optional() }))
    .min(1)
    .max(1000)
    .refine((txs) => new Set(txs.map((t) => t.hash)).size === txs.length, 'a transaction is listed twice'),
  /** Receipt-log files (repository-relative), each of a tab whose openTab the record lists. */
  receipts: z.array(z.string().min(1).max(256)).max(16).optional(),
  burst: burstSchema.optional(),
  refusals: z.array(refusalSchema).max(8).optional(),
});
export type HostedSpec = z.infer<typeof hostedSpecSchema>;
export type HostedBurst = z.infer<typeof burstSchema>;
export type HostedRefusal = z.infer<typeof refusalSchema>;

/** The kind of a transaction, as the verify kit infers it (`inferKind` of @useopentab/cli). */
export type KindOf = (tx: TxFacts) => TxKind;

/** `YYYY-MM-DD-hosted-HHMMSSZ` for the newest transaction's block time. */
export function hostedRunId(at: Date): string {
  const iso = at.toISOString();
  return `${iso.slice(0, 10)}-hosted-${iso.slice(11, 19).replace(/:/g, '')}Z`;
}

/** A CCD amount without trailing zeros: `6 CCD`, `6.495 CCD`. */
export function ccdText(micro: bigint): string {
  const whole = micro / 1_000_000n;
  const frac = (micro % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '');
  return `${whole}${frac === '' ? '' : `.${frac}`} CCD`;
}

/** A count with thousands separators: 3,573. */
export function countText(n: bigint | number): string {
  return n.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/** A cycle or grace length in words: `2 min`, `30 min`, `12 s`, `1 h`. */
export function durationText(ms: bigint): string {
  if (ms % 3_600_000n === 0n) return `${ms / 3_600_000n} h`;
  if (ms % 60_000n === 0n) return `${ms / 60_000n} min`;
  if (ms % 1_000n === 0n) return `${ms / 1_000n} s`;
  return `${ms} ms`;
}

function bureauCall(tx: TxFacts, bureau: ContractAddress, entrypoint: string) {
  return tx.calls.findLast((c) => contractAddressEqual(c.contract, bureau) && c.receiveName === `tab_bureau.${entrypoint}`);
}

const ZERO32 = new Uint8Array(32);

/**
 * The CCDVRA and CCDVAA anchors an openLine's attestation names, or null when the transaction is no
 * openLine or names none (a CI line opened without an identity proof).
 */
export function lineAnchors(tx: TxFacts, bureau: ContractAddress): { readonly vra: string; readonly vaa: string } | null {
  const call = bureauCall(tx, bureau, 'openLine');
  if (call === undefined) return null;
  const { attestation } = decodeOpenLineParams(call.parameter);
  if (bytesEqual(attestation.vraTx, ZERO32) && bytesEqual(attestation.vaaTx, ZERO32)) return null;
  return { vra: toHex(attestation.vraTx), vaa: toHex(attestation.vaaTx) };
}

/** The line and tab ids the transactions' bureau events name (the script reads their views). */
export function referencedIds(txs: Iterable<TxFacts>): { readonly lineIds: bigint[]; readonly tabIds: bigint[] } {
  const lines = new Set<bigint>();
  const tabs = new Set<bigint>();
  for (const tx of txs) {
    for (const e of tx.bureauEvents) {
      if ('lineId' in e) lines.add(e.lineId);
      if ('tabId' in e) tabs.add(e.tabId);
    }
  }
  const order = (a: bigint, b: bigint): number => (a < b ? -1 : a > b ? 1 : 0);
  return { lineIds: [...lines].sort(order), tabIds: [...tabs].sort(order) };
}

/** Scout's report anchors: RegisterData `"OTRPT1" ‖ sha256(report)` (agents/scout/src/report/anchor.ts). */
const REPORT_ANCHOR_TAG = ascii('OTRPT1');

/** The report hash a Scout report anchor carries, or null for any other payload. */
export function reportAnchorHash(data: Uint8Array | null): string | null {
  if (data === null || data.length !== REPORT_ANCHOR_TAG.length + 32) return null;
  if (!bytesEqual(data.subarray(0, REPORT_ANCHOR_TAG.length), REPORT_ANCHOR_TAG)) return null;
  return toHex(data.subarray(REPORT_ANCHOR_TAG.length));
}

/** One settleTab of the bundle, decoded. */
export interface SettlementFacts {
  readonly hash: string;
  readonly tabId: bigint;
  readonly cycle: number;
  /** The close voucher's total (cumulative). */
  readonly total: bigint;
  /** CCD attached to the call, forwarded to the seller's wallet. */
  readonly amount: bigint;
  readonly onTime: boolean;
  readonly acked: boolean;
  readonly cured: boolean;
  /**
   * Calls the close voucher proved: per lane, the seq increase over the tab's previous settlement.
   * Null when the bundle's settlements of the tab do not chain from zero (one is missing), so the
   * previous lanes are unknown.
   */
  readonly calls: bigint | null;
}

/** The chain's order of two transactions: by block height, then by index in the block. */
export function chainOrder(a: Pick<TxFacts, 'blockHeight' | 'txIndex'>, b: Pick<TxFacts, 'blockHeight' | 'txIndex'>): number {
  if (a.blockHeight !== b.blockHeight) return a.blockHeight < b.blockHeight ? -1 : 1;
  return a.txIndex < b.txIndex ? -1 : a.txIndex > b.txIndex ? 1 : 0;
}

/**
 * Every settlement of the transactions, per tab, in chain order, with the calls each proved. The
 * settlements of a tab chain when each attached amount is its close total minus the previous
 * close's total (zero for the first): the bureau only accepts `total − settled_total`, so a gap
 * would show. Calls are counted while they chain and are unknown from the first gap on.
 */
export function settlementsByTab(txs: readonly TxFacts[], bureau: ContractAddress): Map<bigint, SettlementFacts[]> {
  const out = new Map<bigint, SettlementFacts[]>();
  const state = new Map<bigint, { lanes: Map<number, bigint>; total: bigint; chained: boolean }>();
  // Two settlements of one tab can share a block: their order there is the order they chain in.
  for (const tx of [...txs].sort(chainOrder)) {
    const call = bureauCall(tx, bureau, 'settleTab');
    if (call === undefined || !tx.ok) continue;
    const { close } = decodeSettleTabParams(call.parameter);
    const settled = tx.bureauEvents.find((e): e is Extract<BureauEvent, { type: 'TabSettled' }> => e.type === 'TabSettled' && e.tabId === close.tabId);
    const s = state.get(close.tabId) ?? { lanes: new Map<number, bigint>(), total: 0n, chained: true };
    s.chained &&= call.amount === close.total - s.total;
    let calls: bigint | null = null;
    if (s.chained) {
      calls = 0n;
      for (const l of close.lanes) {
        const before = s.lanes.get(l.lane) ?? 0n;
        if (l.seq > before) calls += l.seq - before;
      }
    }
    for (const l of close.lanes) s.lanes.set(l.lane, l.seq > (s.lanes.get(l.lane) ?? 0n) ? l.seq : (s.lanes.get(l.lane) ?? 0n));
    s.total = close.total;
    state.set(close.tabId, s);
    const list = out.get(close.tabId) ?? [];
    list.push({
      hash: tx.hash,
      tabId: close.tabId,
      cycle: close.cycle,
      total: close.total,
      amount: call.amount,
      onTime: settled?.onTime ?? false,
      acked: settled?.acked ?? false,
      cured: tx.bureauEvents.some((e) => e.type === 'DefaultCured' && e.tabId === close.tabId),
      calls,
    });
    out.set(close.tabId, list);
  }
  return out;
}

export interface HostedInput {
  readonly spec: HostedSpec;
  /** Every listed transaction and every anchor their openLines name, by hash. */
  readonly txs: ReadonlyMap<string, TxFacts>;
  /** lineOf of every line the transactions name, and of every line of their tabs. */
  readonly lines: ReadonlyMap<bigint, LineView>;
  /** tabOf of every tab the transactions name. */
  readonly tabs: ReadonlyMap<bigint, TabView>;
  /** Team account labels by address (docs/provenance.md). */
  readonly accountNames: ReadonlyMap<string, string>;
  readonly genesis: Uint8Array;
  readonly bureau: ContractAddress;
  readonly generatedAt: string;
  readonly kindOf: KindOf;
  /** The spec's receipt logs, read and parsed (`parseReceiptLog`), in the spec's order. */
  readonly receipts?: readonly ReceiptLog[];
}

export interface HostedSummary {
  readonly runId: string;
  readonly title: string;
  readonly lines: readonly { readonly lineId: bigint; readonly openTx: string; readonly view: LineView; readonly anchors: { readonly vra: string; readonly vaa: string } | null }[];
  readonly tabs: readonly { readonly tabId: bigint; readonly openTx: string | null; readonly view: TabView; readonly settlements: readonly SettlementFacts[] }[];
  /** Calls the bundle's settlements proved, or null when a tab's settlements do not chain. */
  readonly settledCalls: bigint | null;
  readonly settledMicroCcd: bigint;
  readonly settlementCount: number;
  readonly defaults: number;
  readonly cures: number;
  readonly first: Date;
  readonly last: Date;
  readonly burst: HostedBurst | null;
  /** Each refusal with the time since the newest DefaultReported before it, when the record has one. */
  readonly refusals: readonly (HostedRefusal & { readonly afterDefaultMs: number | null; readonly defaultTx: string | null })[];
}

export interface HostedEvidence {
  readonly bundle: EvidenceBundle;
  readonly measures: readonly TxMeasure[];
  readonly summary: HostedSummary;
  /** RegisterData payloads by transaction hash (for the Markdown companion's report anchors). */
  readonly registeredData: ReadonlyMap<string, Uint8Array>;
}

export class HostedEvidenceError extends Error {
  override readonly name = 'HostedEvidenceError';
}

/** Builds the bundle. Throws {@link HostedEvidenceError} for anything that is not hosted, finalized evidence. */
export function hostedEvidence(input: HostedInput): HostedEvidence {
  const { spec, bureau } = input;
  const account = (address: string): string => input.accountNames.get(address) ?? `${address.slice(0, 8)}…`;
  // Labels hold about 100 characters of description next to the fee and the explorer link, so
  // agents go by name here; the Markdown companion's tables give their token ids.
  const agent = (token: bigint): string => spec.agents[token.toString()] ?? `agent ${token}`;
  const notes = new Map(spec.transactions.map((t) => [t.hash, t.note]));

  const listed = spec.transactions.map((t) => {
    const tx = input.txs.get(t.hash);
    if (tx === undefined) throw new HostedEvidenceError(`transaction ${t.hash} was not read`);
    if (!tx.ok) throw new HostedEvidenceError(`transaction ${t.hash} failed on chain (${tx.rejectReason ?? 'rejected'}); a hosted bundle lists successful transactions only`);
    return tx;
  });

  // Lines opened here, with the anchors their attestations name (added in front of the openLine).
  const anchorOf = new Map<string, { lineId: bigint }>();
  const openedLines: HostedSummary['lines'][number][] = [];
  for (const tx of listed) {
    const opened = tx.bureauEvents.find((e) => e.type === 'LineOpened');
    if (opened?.type !== 'LineOpened') continue;
    const view = input.lines.get(opened.lineId);
    if (view === undefined) throw new HostedEvidenceError(`line ${opened.lineId} was not read`);
    const anchors = lineAnchors(tx, bureau);
    if (anchors !== null) {
      anchorOf.set(anchors.vra, { lineId: opened.lineId });
      anchorOf.set(anchors.vaa, { lineId: opened.lineId });
    }
    openedLines.push({ lineId: opened.lineId, openTx: tx.hash, view, anchors });
  }
  const all = [...listed];
  for (const hash of anchorOf.keys()) {
    if (notes.has(hash)) continue;
    const tx = input.txs.get(hash);
    if (tx === undefined) throw new HostedEvidenceError(`anchor ${hash} was not read`);
    all.push(tx);
  }
  all.sort(chainOrder);

  // Never a CI record: every line the bundle touches must carry the production attestor's ci = false.
  for (const [lineId, view] of input.lines) {
    if (view.ci) throw new HostedEvidenceError(`line ${lineId} was opened with the flagged CI attestor; CI activity belongs in a golden-path record`);
  }

  const settlements = settlementsByTab(all, bureau);
  const tabs: HostedSummary['tabs'][number][] = [];
  for (const tabId of referencedIds(all).tabIds) {
    const view = input.tabs.get(tabId);
    if (view === undefined) throw new HostedEvidenceError(`tab ${tabId} was not read`);
    if (!input.lines.has(view.lineId)) throw new HostedEvidenceError(`line ${view.lineId} of tab ${tabId} was not read`);
    const open = all.find((tx) => tx.bureauEvents.some((e) => e.type === 'TabOpened' && e.tabId === tabId));
    tabs.push({ tabId, openTx: open?.hash ?? null, view, settlements: settlements.get(tabId) ?? [] });
  }

  /** `<buyer agent> with <seller agent>`, or null when the views are missing. */
  const parties = (tabId: bigint): string | null => {
    const view = input.tabs.get(tabId);
    const line = view === undefined ? undefined : input.lines.get(view.lineId);
    return view === undefined || line === undefined ? null : `${agent(line.buyerToken)} with ${agent(view.sellerToken)}`;
  };

  const describe = (tx: TxFacts, kind: TxKind): { what: string; expect: TxMeasure['expect'] } => {
    const sender = { sender: tx.sender };
    switch (kind) {
      case 'anchorVRA':
      case 'anchorVAA': {
        const a = anchorOf.get(tx.hash);
        return { what: `${kind === 'anchorVRA' ? 'CCDVRA' : 'CCDVAA'} anchor of ${a === undefined ? 'an identity proof' : `line ${a.lineId}'s identity proof`}`, expect: sender };
      }
      case 'openLine': {
        const opened = tx.bureauEvents.find((e) => e.type === 'LineOpened');
        const view = opened?.type === 'LineOpened' ? input.lines.get(opened.lineId) : undefined;
        if (opened?.type !== 'LineOpened' || view === undefined) return { what: 'openLine', expect: sender };
        return {
          what: `openLine ${opened.lineId}: ${agent(view.buyerToken)}, owner ${account(accountAddressToBase58(view.owner))}, T${view.tier}, ${ccdText(view.lineLimit)}, ${ccdText(view.perSellerMax)} a seller`,
          expect: { ...sender, lineId: opened.lineId.toString() },
        };
      }
      case 'openTab': {
        const opened = tx.bureauEvents.find((e) => e.type === 'TabOpened');
        if (opened?.type !== 'TabOpened') return { what: 'openTab', expect: sender };
        const view = input.tabs.get(opened.tabId);
        const terms = view === undefined ? '' : `, ${ccdText(view.limit)}, ${durationText(view.cycleMs)} cycle, ${durationText(view.graceMs)} grace`;
        const p = parties(opened.tabId);
        return { what: `openTab ${opened.tabId}, line ${opened.lineId}${p === null ? '' : `: ${p}`}${terms}`, expect: { ...sender, tabId: opened.tabId.toString() } };
      }
      case 'settleTab': {
        const s = [...settlements.values()].flat().find((x) => x.hash === tx.hash);
        if (s === undefined) return { what: 'settleTab', expect: sender };
        const view = input.tabs.get(s.tabId);
        const to = view === undefined ? 'the seller' : account(accountAddressToBase58(view.sellerWallet));
        const parts = [
          `settleTab ${s.tabId} cycle ${s.cycle}: ${ccdText(s.amount)} to ${to}`,
          s.onTime ? 'on time' : 'late',
          ...(s.acked ? ['acked'] : []),
          ...(s.cured ? ['DefaultCured'] : []),
          ...(s.calls === null ? [] : [`${countText(s.calls)} calls`]),
        ];
        return { what: parts.join(', '), expect: { ...sender, tabId: s.tabId.toString(), amountMicroCcd: s.amount.toString() } };
      }
      case 'reportDefault': {
        const call = bureauCall(tx, bureau, 'reportDefault');
        if (call === undefined) return { what: 'reportDefault', expect: sender };
        const p = decodeReportDefaultParams(call.parameter);
        const proven = p.vouchers.reduce((a, v) => a + v.voucher.ackedCumulative, 0n);
        return {
          what: `reportDefault tab ${p.tabId} cycle ${p.cycle}: ${ccdText(proven)} proven by ${p.vouchers.length} buyer voucher${p.vouchers.length === 1 ? '' : 's'}, sent by ${account(tx.sender)}`,
          expect: { ...sender, tabId: p.tabId.toString() },
        };
      }
      case 'closeTab': {
        const closed = tx.bureauEvents.find((e) => e.type === 'TabClosed');
        if (closed?.type !== 'TabClosed') return { what: 'closeTab', expect: sender };
        const p = parties(closed.tabId);
        return { what: `closeTab ${closed.tabId}${p === null ? '' : ` (${p})`}, sent by ${account(tx.sender)}`, expect: { ...sender, tabId: closed.tabId.toString() } };
      }
      case 'registerSeller': {
        const reg = tx.bureauEvents.find((e) => e.type === 'SellerRegistered');
        if (reg?.type !== 'SellerRegistered') return { what: 'registerSeller', expect: sender };
        return { what: `registerSeller: ${agent(reg.tokenId)}, policy ${toHex(reg.policyHash).slice(0, 12)}…`, expect: sender };
      }
      default: {
        const report = reportAnchorHash(tx.registeredData);
        if (report !== null) return { what: `report anchor: "OTRPT1" ‖ report hash ${report.slice(0, 16)}…`, expect: sender };
        return { what: `${kind} sent by ${account(tx.sender)}`, expect: sender };
      }
    }
  };

  const measures: TxMeasure[] = all.map((tx) => {
    const kind = input.kindOf(tx);
    const { what, expect } = describe(tx, kind);
    const note = notes.get(tx.hash);
    return {
      hash: tx.hash,
      kind,
      what: note === undefined ? what : `${note}: ${what}`,
      energy: tx.energy,
      feeMicroCcd: tx.costMicroCcd,
      feePayer: account(tx.sponsor ?? tx.sender),
      ...(expect === undefined ? {} : { expect }),
    };
  });

  const receipts = input.receipts ?? [];
  for (const log of receipts) {
    const tab = tabs.find((t) => t.tabId.toString() === log.tabId);
    if (tab === undefined || tab.openTx === null) throw new HostedEvidenceError(`a receipt log names tab ${log.tabId}, whose openTab the record does not list`);
    if (log.bureau !== formatContractAddress(bureau)) throw new HostedEvidenceError(`the receipt log of tab ${log.tabId} names bureau ${log.bureau}`);
    if (log.genesis !== toHex(input.genesis)) throw new HostedEvidenceError(`the receipt log of tab ${log.tabId} names another network`);
  }
  if (new Set(receipts.map((r) => r.tabId)).size !== receipts.length) throw new HostedEvidenceError('two receipt logs name the same tab');
  const burst = spec.burst ?? null;
  if (burst !== null) {
    const tab = tabs.find((t) => t.tabId.toString() === burst.tabId);
    if (tab === undefined || tab.openTx === null) throw new HostedEvidenceError(`the burst names tab ${burst.tabId}, whose openTab the record does not list`);
    if (!receipts.some((r) => r.tabId === burst.tabId)) throw new HostedEvidenceError(`the burst on tab ${burst.tabId} has no receipt log`);
  }
  const defaultsAt = all
    .filter((tx) => tx.bureauEvents.some((e) => e.type === 'DefaultReported'))
    .map((tx) => ({ hash: tx.hash, at: Number(tx.blockTime) }));
  const refusals = (spec.refusals ?? []).map((r) => {
    const at = Date.parse(r.at);
    const before = defaultsAt.filter((d) => d.at <= at).at(-1);
    return { ...r, afterDefaultMs: before === undefined ? null : at - before.at, defaultTx: before?.hash ?? null };
  });

  const allSettlements = tabs.flatMap((t) => t.settlements);
  const settledCalls = allSettlements.every((s) => s.calls !== null) ? allSettlements.reduce((a, s) => a + (s.calls ?? 0n), 0n) : null;
  const events = all.flatMap((tx) => tx.bureauEvents);
  const first = all[0];
  const last = all.at(-1);
  if (first === undefined || last === undefined) throw new HostedEvidenceError('no transaction');
  const summary: HostedSummary = {
    runId: hostedRunId(new Date(Number(last.blockTime))),
    title: spec.title,
    lines: openedLines,
    tabs,
    settledCalls,
    settledMicroCcd: allSettlements.reduce((a, s) => a + s.amount, 0n),
    settlementCount: allSettlements.length,
    defaults: events.filter((e) => e.type === 'DefaultReported').length,
    cures: events.filter((e) => e.type === 'DefaultCured').length,
    first: new Date(Number(first.blockTime)),
    last: new Date(Number(last.blockTime)),
    burst,
    refusals,
  };

  const bundle = evidenceBundle({
    runId: summary.runId,
    label: hostedLabel(summary),
    ci: false,
    genesis: input.genesis,
    bureau,
    generatedAt: input.generatedAt,
    transactions: measures,
    lines: openedLines.map((l) => ({ lineId: l.lineId, openTx: l.openTx })),
    tabs: tabs.flatMap((t) => (t.openTx === null ? [] : [{ tabId: t.tabId, openTx: t.openTx, settlements: t.settlements.map((s) => s.hash) }])),
    receipts,
  });
  const registeredData = new Map(all.flatMap((tx) => (tx.registeredData === null ? [] : [[tx.hash, tx.registeredData] as const])));
  return { bundle, measures, summary, registeredData };
}

const list = (ids: readonly bigint[]): string => ids.map(String).join(', ');

/** Why a hosted record may not count its calls: a tab's settlements chain only from its first. */
const UNCOUNTED = "paid calls not counted: a tab's earlier settlement is not in the record";

/**
 * The settlements in the label: their calls when they chain, else that the calls are not counted.
 * The label says so in a few words, no longer than the counted wording, so that clipping at the
 * label limit never drops it or what follows; the Markdown companion gives the reason ({@link UNCOUNTED}).
 */
function settledText(s: Pick<HostedSummary, 'settledCalls' | 'settlementCount' | 'settledMicroCcd'>): string {
  const settlements = `${s.settlementCount} settlement${s.settlementCount === 1 ? '' : 's'} (${ccdText(s.settledMicroCcd)})`;
  return s.settledCalls === null ? `${settlements}; paid calls not counted` : `${countText(s.settledCalls)} paid calls settled in ${settlements}`;
}

/** `400 calls on 16 lanes in 5.5 s, W_scout nonce unchanged`: what the run measured, in a few words. */
function burstText(b: HostedBurst): string {
  const nonce = b.nonceBefore === b.nonceAfter ? 'buyer wallet nonce unchanged' : `buyer wallet nonce ${b.nonceBefore} to ${b.nonceAfter}`;
  return `${countText(b.calls)} calls on ${b.lanes} lanes in ${(b.durationMs / 1000).toFixed(1)} s, ${nonce}`;
}

/** `run.label`: hosted, not CI, and the headline figures, within the bundle's label limit. */
export function hostedLabel(s: HostedSummary): string {
  const parts = [
    `HOSTED (not CI): ${s.title}`,
    ...(s.burst === null ? [] : [burstText(s.burst)]),
    ...(s.lines.length === 0 ? [] : [`line${s.lines.length === 1 ? '' : 's'} ${list(s.lines.map((l) => l.lineId))} (production attestor)`]),
    ...(s.tabs.length === 0 ? [] : [`tab${s.tabs.length === 1 ? '' : 's'} ${list(s.tabs.map((t) => t.tabId))}`]),
    settledText(s),
    ...(s.defaults === 0 && s.cures === 0 ? [] : [`${s.defaults} default${s.defaults === 1 ? '' : 's'} reported, ${s.cures} cured`]),
  ];
  return clip(parts.join('; '));
}

const shortHash = (h: string): string => `${h.slice(0, 8)}…`;
const txLink = (h: string): string => `[${shortHash(h)}](${explorerTx(h)})`;
const cell = (text: string): string => text.replace(/\|/g, '\\|');

/** The Markdown companion of a hosted bundle (e2e/runs/<id>.md). */
export function hostedMarkdown(e: HostedEvidence, o: { readonly bureau: ContractAddress; readonly accountNames: ReadonlyMap<string, string>; readonly agents: Readonly<Record<string, string>> }): string {
  const { summary: s, bundle, measures } = e;
  const id = s.runId;
  const name = (address: string): string => {
    const label = o.accountNames.get(address);
    return `${label === undefined ? '' : `${label} `}[${address.slice(0, 8)}…](${explorerAccount(address)})`;
  };
  const agentName = (token: bigint): string => o.agents[token.toString()] ?? `agent ${token}`;
  const out: string[] = [
    `# Hosted activity ${id} (not CI)`,
    '',
    `The team's hosted agents on Concordium **testnet**, against \`tab_bureau\` [${formatContractAddress(o.bureau)}](${explorerInstance(o.bureau)}): ${s.title}.`,
    'This is not a CI run: every line here was attested by the production attestor (`ci = false` on chain) and is counted under "ours" in the',
    'usage metrics, as every team account is (docs/provenance.md). An agent named STAGED is a staged defaulter the team runs; its default',
    'and cure are a rehearsal of the protocol, not a customer\'s default.',
    `Machine-readable record: \`${id}.json\` (\`opentab-evidence/v1\`, \`run.ci = false\`), built from the transaction hashes by`,
    '`scripts/evidence/hosted-bundle.ts`; `opentab verify demo --bundle` re-checks it.',
    bundle.receipts.length === 0
      ? 'It holds no receipt logs: the vouchers and receipts stay with the agents.'
      : `It holds the receipt log${bundle.receipts.length === 1 ? '' : 's'} of tab${bundle.receipts.length === 1 ? '' : 's'} ${bundle.receipts.map((r) => r.tabId).join(', ')}, which \`verify demo\` re-checks voucher by voucher against the line and tab on chain.`,
    '',
    `- Transactions: ${measures.length}, finalized ${s.first.toISOString()} to ${s.last.toISOString()}`,
    s.settledCalls === null
      ? `- Settled: ${s.settlementCount} settlements, ${ccdText(s.settledMicroCcd)} to sellers; ${UNCOUNTED}`
      : `- Settled: ${countText(s.settledCalls)} paid calls in ${s.settlementCount} settlements, ${ccdText(s.settledMicroCcd)} to sellers`,
    `- Defaults reported: ${s.defaults}; cured: ${s.cures}`,
    `- Generated: ${bundle.generatedAt}`,
  ];
  if (s.lines.length > 0) {
    out.push('', '## Lines', '', '| Line | Buyer agent | Owner | Tier | Limit (a seller) | openLine | CCDVRA | CCDVAA |', '|---|---|---|---|---|---|---|---|');
    for (const l of s.lines) {
      out.push(
        `| ${l.lineId} | ${cell(agentName(l.view.buyerToken))} (${l.view.buyerToken}) | ${name(accountAddressToBase58(l.view.owner))} | T${l.view.tier} | ${ccdText(l.view.lineLimit)} (${ccdText(l.view.perSellerMax)}) | ${txLink(l.openTx)} | ${l.anchors === null ? 'none' : txLink(l.anchors.vra)} | ${l.anchors === null ? 'none' : txLink(l.anchors.vaa)} |`,
      );
    }
  }
  if (s.tabs.length > 0) {
    out.push('', '## Tabs', '', '| Tab | Line | Buyer → seller | Limit, cycle, grace | Settlements (calls, CCD) | Status when generated |', '|---|---|---|---|---|---|');
    for (const t of s.tabs) {
      const line = s.lines.find((l) => l.lineId === t.view.lineId);
      const buyer = line === undefined ? `line ${t.view.lineId}` : agentName(line.view.buyerToken);
      const settled = t.settlements.map((x) => `${txLink(x.hash)} (${x.calls === null ? '?' : countText(x.calls)}, ${ccdText(x.amount)}${x.onTime ? '' : ', late'}${x.cured ? ', cure' : ''})`).join('<br>');
      out.push(
        `| ${t.tabId} | ${t.view.lineId} | ${cell(buyer)} → ${cell(agentName(t.view.sellerToken))} | ${ccdText(t.view.limit)}, ${durationText(t.view.cycleMs)}, ${durationText(t.view.graceMs)} | ${settled === '' ? 'none' : settled} | ${t.view.status} |`,
      );
    }
  }
  if (s.burst !== null) {
    const b = s.burst;
    const log = bundle.receipts.find((r) => r.tabId === b.tabId);
    out.push(
      '',
      '## Burst: paid calls with no chain transaction',
      '',
      `${b.where}`,
      '',
      '| What | Value |',
      '|---|---|',
      `| Tab | ${b.tabId} (${cell(b.buyer)}) |`,
      `| Calls | ${countText(b.calls)} on ${b.lanes} lanes in ${(b.durationMs / 1000).toFixed(2)} s |`,
      `| Receipt log in this record | ${log === undefined ? 'none' : `${countText(log.calls.length)} calls, every voucher and receipt signed`} |`,
      `| ${name(b.wallet)} next account nonce before / after the burst | ${b.nonceBefore} / ${b.nonceAfter} |`,
      '',
      'The nonce figures are the run\'s own reads (`getNextAccountNonce`), not re-checked by `verify demo`; the tab\'s openTab and settleTab',
      'in the transactions below are the wallet\'s transactions around the burst.',
    );
  }
  if (s.refusals.length > 0) {
    out.push('', "## Refusals at sellers' public gates", '');
    for (const r of s.refusals) {
      const after = r.afterDefaultMs === null || r.defaultTx === null ? '' : `, ${(r.afterDefaultMs / 1000).toFixed(1)} s after the block of DefaultReported ${txLink(r.defaultTx)}`;
      out.push(
        `- ${r.at}: ${cell(r.seller)} refused ${cell(r.buyer)} at \`${r.url}\` with **${r.status} ${r.code}**${after}.${r.note === undefined ? '' : ` ${r.note}`}`,
        '',
        '  The request as sent, and the seller\'s answer (the answer is the seller\'s own; it is not signed):',
        '',
        '  ```sh',
        `  ${r.curl}`,
        '  ```',
        '',
        '  ```json',
        `  ${r.responseBody}`,
        '  ```',
        '',
        '  Sent again, the hello is refused as a replay while it is fresh and as expired after (30 s): what the bytes still show is the',
        "  hello's signature under the line's pinned session key, the seller and URL it names, and its time.",
        '',
      );
    }
  }
  const reports = measures.flatMap((m) => {
    const data = e.registeredData.get(m.hash);
    const report = data === undefined ? null : reportAnchorHash(data);
    return report === null ? [] : [{ hash: m.hash, report }];
  });
  if (reports.length > 0) {
    out.push('', '## Report anchors', '', 'RegisterData `"OTRPT1" ‖ SHA-256 of the canonical public report` (agents/scout/src/report/anchor.ts).', '', '| Anchor | Report hash |', '|---|---|');
    for (const r of reports) out.push(`| ${txLink(r.hash)} | \`${r.report}\` |`);
  }
  out.push('', '## Transactions', '', '| Kind | What | Transaction | Energy (NRG) | Fee (CCD) | Fee paid by |', '|---|---|---|---|---|---|');
  for (const m of measures) {
    out.push(`| ${m.kind} | ${cell(m.what)} | ${txLink(m.hash)} | ${m.energy} | ${ccdText(m.feeMicroCcd).replace(/ CCD$/, '')} | ${m.feePayer} |`);
  }
  out.push('', '## Re-check', '', '```sh', `pnpm --dir packages/cli opentab verify demo --bundle "$PWD/e2e/runs/${id}.json"`, '```', '');
  return out.join('\n');
}
