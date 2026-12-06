/**
 * The kill switch run's record: the `opentab-evidence/v1` bundle (evidence.ts, as the golden path
 * writes it, CI-flagged) with the line, the tab, its settlement after the close and its receipt
 * log; its `run.label`; and the Markdown companion: the sequence with each transaction, the exact
 * refusal the gate answered once the line was closed, the refusal of a new tab, what `opentab
 * watch` printed, the verify results, and how to re-check the record. Pure: tests feed it values.
 */
import { type SpendDecision } from '@opentab/codec';
import type { EvidenceBundle, ReceiptLog } from '@useopentab/cli/bundle';
import { BUREAU, BUYER } from '../config.js';
import { ccd, clip, evidenceBundle, explorerTx, originTag, originText, type RunOrigin, type TxMeasure } from '../evidence.js';
import { KS_LINE_TERMS, KS_SELLER, KS_TAB } from './plan.js';

/** One `opentab verify` command the run ran on its record, and what it reported. */
export interface VerifyOutcome {
  /** The command as a person types it (`opentab verify tx <hash>`). */
  readonly command: string;
  readonly exitCode: number;
  /** Checks passed and failed, over the report and every nested report. */
  readonly passed: number;
  readonly failed: number;
}

/** What the run did and saw, for the label and the companion. */
export interface KillSwitchFacts {
  readonly runId: string;
  readonly startedAt: Date;
  readonly origin: RunOrigin;
  readonly line: { readonly lineId: bigint; readonly openTx: string; readonly validUntil: bigint };
  readonly tab: { readonly tabId: bigint; readonly openTx: string; readonly calls: number; readonly receipted: bigint };
  readonly close: {
    readonly txHash: string;
    /** The sponsor the facilitator named and the chain recorded. */
    readonly sponsor: string;
    readonly blockHeight: bigint;
    /** The closeLine block's slot time, ms. */
    readonly blockTime: bigint;
    /** What the facilitator's build said, as the web app's check read it. */
    readonly build: { readonly nonce: bigint; readonly expiry: number; readonly executionEnergy: bigint };
    /** The tab's `close_requested_at` after the close (the block's time), ms. */
    readonly closeRequestedAt: bigint;
    /** CI_OWNER's open limits released by closeLine (line_limit - open_total). */
    readonly released: bigint;
  };
  /** `check_spend` on chain for the tab, before and after the close. */
  readonly spend: { readonly before: SpendDecision; readonly after: SpendDecision };
  readonly refusal: {
    readonly status: number;
    /** The body as received. */
    readonly body: string;
    /** When the gate answered (ISO). */
    readonly at: string;
    /** From the closeLine block's slot time to the answer, ms (the runner's clock against the block's). */
    readonly afterBlockMs: number;
    /** From the runner's read of the closeLine as finalized to the gate's watcher having applied its block, ms. */
    readonly gateLagMs: number;
    /** The voucher's issued_at, ms. */
    readonly issuedAt: bigint | null;
    readonly upstreamReached: boolean;
  };
  /** A new tab on the closed line: what the buyer SDK said before dialling, and what the gate answered a hello sent anyway. */
  readonly newTab: { readonly sdkCode: string | null; readonly gateStatus: number | null; readonly gateBody: string | null };
  readonly settle: { readonly txHash: string; readonly amount: bigint; readonly cycle: number; readonly onTime: boolean; readonly acked: boolean };
  readonly closeTab: { readonly txHash: string };
  /** CI_OWNER's open limits (standingOf), microCCD: before openLine, after closeLine, at the end. */
  readonly openLimits: { readonly before: bigint; readonly afterClose: bigint; readonly after: bigint };
  /** What `opentab watch --owner CI_OWNER` printed about the line and tab. */
  readonly watch: { readonly events: readonly string[]; readonly lineClosed: string | null; readonly note: string | null };
  readonly verify: readonly VerifyOutcome[];
  readonly txs: readonly TxMeasure[];
}

/** The refusal's error code, from its JSON body, or null. */
export function errorCodeOf(body: string): string | null {
  try {
    const v = JSON.parse(body) as { error?: unknown };
    return typeof v.error === 'string' ? v.error : null;
  } catch {
    return null;
  }
}

const decisionText = (d: SpendDecision): string => (d.go ? 'Go' : `NoGo ${d.reason} (${d.code})`);

/** `run.label`: what produced the record, CI-flagged, and the sequence in one line (at most 256 characters). */
export function killSwitchLabel(f: Pick<KillSwitchFacts, 'origin' | 'line' | 'tab' | 'refusal' | 'settle'>): string {
  const code = errorCodeOf(f.refusal.body) ?? 'no code';
  return clip(
    `CI kill switch (${originTag(f.origin)}; CI-flagged): line ${f.line.lineId}, tab ${f.tab.tabId} with seller 1: ${f.tab.calls} paid calls; ` +
      `sponsored closeLine; next call ${f.refusal.status} ${code}; tab settled after the close (${ccd(f.settle.amount)} CCD${f.settle.onTime ? ', on time' : ', late'}${f.settle.acked ? ', acked' : ''})`,
  );
}

/** The bundle: every transaction, the line, the tab with its settlement after the close, and its receipt log. */
export function killSwitchBundle(f: KillSwitchFacts, o: { readonly genesis: Uint8Array; readonly generatedAt: string; readonly receipts: readonly ReceiptLog[] }): EvidenceBundle {
  return evidenceBundle({
    runId: f.runId,
    label: killSwitchLabel(f),
    genesis: o.genesis,
    bureau: BUREAU,
    generatedAt: o.generatedAt,
    transactions: f.txs,
    lines: [{ lineId: f.line.lineId, openTx: f.line.openTx }],
    tabs: [{ tabId: f.tab.tabId, openTx: f.tab.openTx, settlements: [f.settle.txHash] }],
    receipts: o.receipts,
  });
}

const link = (hash: string): string => `[\`${hash.slice(0, 8)}…\`](${explorerTx(hash)})`;
const iso = (ms: bigint): string => new Date(Number(ms)).toISOString();

/** What `opentab verify demo` does not re-check in this record. */
export const KS_NOT_RECHECKED =
  'Not re-checked by `opentab verify demo`: the HTTP answers (the refusal and the refused hello), the timings, `check_spend` before and after the close, ' +
  'CI_OWNER\'s open limits, the watch output, and the fee, energy and payer figures in the transaction table are the runner\'s own reads and clocks. ' +
  '`verify demo` re-checks the line, the tab and its settlement, the receipt log, and each transaction from the chain; `opentab verify tx <closeLine>` ' +
  're-derives the close (sent by the line\'s owner, `LineClosed`, the line Closed, the limit released, the tab left open with a close request).';

/** The Markdown companion `<runId>.md`. */
export function killSwitchMarkdown(f: KillSwitchFacts): string {
  const code = errorCodeOf(f.refusal.body);
  const lineClosedSeen = f.watch.lineClosed !== null;
  const out: string[] = [
    `# ${f.runId}: CI kill switch on testnet`,
    '',
    `Produced by: ${originText(f.origin)}.`,
    '',
    `Started ${f.startedAt.toISOString()} by \`e2e/testnet/kill-switch.ts --execute\`. Every account is a team CI account (docs/provenance.md), and the line`,
    'is a CI line attested by the flagged CI attestor, so it is `ci = true` on chain and left out of the usage figures. The owner\'s kill switch is',
    '`closeLine`: it stops new spending on the line, and the tabs open on it still settle what was used.',
    '',
    '## The sequence',
    '',
    `1. **Line ${f.line.lineId}** for agent ${BUYER.token}, opened by CI_OWNER (${link(f.line.openTx)}): ${ccd(KS_LINE_TERMS.lineLimit)} CCD, ${ccd(KS_LINE_TERMS.perSellerMax)} CCD per seller,`,
    `   valid until ${iso(f.line.validUntil)}, attested by the CI attestor; it pins the \`ci-probe\` session key, as line 0 does.`,
    `2. **Tab ${f.tab.tabId}** with ${KS_SELLER.slug} (${ccd(KS_TAB.limit)} CCD, one-hour cycle), agreed over the handshake with a local tab-gate and opened by CI_WALLET,`,
    `   sponsored (${link(f.tab.openTx)}).`,
    `3. **${f.tab.calls} paid calls** through seller 1's tab-gate, each answered 200 with a receipt: ${ccd(f.tab.receipted)} CCD receipted.`,
    `   \`check_spend\` for the tab: ${decisionText(f.spend.before)}.`,
    `4. **closeLine ${f.line.lineId}** (${link(f.close.txHash)}), block ${f.close.blockHeight} at ${iso(f.close.blockTime)}. Built by the facilitator's`,
    `   \`POST /sponsor/build\` (sponsor ${f.close.sponsor === '' ? 'none' : f.close.sponsor}, nonce ${f.close.build.nonce}, ${f.close.build.executionEnergy} NRG), checked byte for byte`,
    '   by the web app\'s own `closeLine` (apps/web/src/lib/closeLine.ts, what `/close/<lineId>` runs), then signed by CI_OWNER as sender and sent,',
    '   as Browser Wallet does on that page. `LineClosed`; the line is Closed; the tab stays open with a close request at',
    `   ${iso(f.close.closeRequestedAt)}; ${ccd(f.close.released)} CCD of unused limit released from CI_OWNER's standing key.`,
    `   \`check_spend\` for the tab: ${decisionText(f.spend.after)}.`,
    `5. **The next paid call** on the tab, at ${f.refusal.at} (${(f.refusal.afterBlockMs / 1000).toFixed(1)} s after the closeLine block's time; the gate's`,
    `   finalized-block watcher had applied that block ${(f.refusal.gateLagMs / 1000).toFixed(1)} s after the runner read it as finalized), was refused:`,
    '',
    '   ```',
    `   HTTP ${f.refusal.status}`,
    `   ${f.refusal.body}`,
    '   ```',
    '',
    `   ${f.refusal.upstreamReached ? 'The upstream API was reached.' : 'The upstream API never saw it, and nothing was receipted.'}${f.refusal.issuedAt === null ? '' : ` The voucher was issued at ${iso(f.refusal.issuedAt)}.`}`,
    `6. **A new tab on the closed line.** The buyer SDK refuses before it dials (${f.newTab.sdkCode === null ? 'it did not refuse' : `\`${f.newTab.sdkCode}\``}). A hello sent anyway, by a buyer`,
    `   whose own line check was skipped, was answered by the gate: ${f.newTab.gateStatus === null ? 'no answer was recorded' : `HTTP ${f.newTab.gateStatus} \`${f.newTab.gateBody ?? ''}\``}.`,
    `7. **settleTab ${f.tab.tabId} after the close** (${link(f.settle.txHash)}): cycle ${f.settle.cycle}, ${ccd(f.settle.amount)} CCD to seller 1's wallet,`,
    `   ${f.settle.onTime ? 'OnTime' : 'Late'}${f.settle.acked ? ', acked by seller 1' : ', not acked'}: the open tab settled what was used.`,
    `8. **closeTab ${f.tab.tabId}** by seller 1's wallet (${link(f.closeTab.txHash)}). CI_OWNER's open limits: ${ccd(f.openLimits.before)} CCD before the line,`,
    `   ${ccd(f.openLimits.afterClose)} after closeLine, ${ccd(f.openLimits.after)} at the end.`,
    '',
    `## Why \`${code ?? 'this code'}\``,
    '',
    ...(code === 'tab_not_active'
      ? [
          'closeLine marks the line Closed and puts a close request on every tab it leaves open (it closes at once only tabs whose buyer-side close',
          'is already due). `check_spend` checks the tab before the line, so for an open tab of a closed line it answers TabNotActive (1), and',
          'the seller SDK refuses a voucher issued at or after the tab\'s `close_requested_at` with the same reason. LineNotActive (2) is what a',
          'new handshake on the closed line gets (step 6). Both are 403 refusals; neither reaches the upstream API.',
        ]
      : ['The gate\'s answer is the refusal `check_spend` gives for this tab on chain after the close (step 4); the runner checks that they agree.']),
    '',
    '## opentab watch',
    '',
    lineClosedSeen
      ? '`opentab watch --owner <CI_OWNER>`, run from the start of the run, printed these lines for the line and the tab (from the public indexer):'
      : `\`opentab watch --owner <CI_OWNER>\` printed no LineClosed line for line ${f.line.lineId}${f.watch.note === null ? '' : ` (${f.watch.note})`}.${f.watch.events.length === 0 ? '' : ' It printed:'}`,
    '',
    ...(f.watch.events.length === 0 ? [] : ['```', ...f.watch.events, '```', '']),
    '## Verify',
    '',
    'Run by the runner on this record, with the CLI of this commit, against the public node:',
    '',
    '| Command | Exit | Checks passed | Failed |',
    '|---|---|---|---|',
    ...f.verify.map((v) => `| \`${v.command}\` | ${v.exitCode} | ${v.passed} | ${v.failed} |`),
    '',
    '## Transactions',
    '',
    '| Kind | What | Transaction | Energy (NRG) | Fee (CCD) | Paid by |',
    '|---|---|---|---|---|---|',
    ...f.txs.map((t) => `| ${t.kind} | ${t.what.replace(/\|/g, '/')} | ${link(t.hash)} | ${t.energy} | ${ccd(t.feeMicroCcd)} | ${t.feePayer} |`),
    '',
    KS_NOT_RECHECKED,
    '',
    '## Re-check',
    '',
    '```sh',
    `pnpm --dir packages/cli opentab verify demo --bundle "$PWD/e2e/runs/${f.runId}.json"`,
    `pnpm --dir packages/cli opentab verify tx ${f.close.txHash}`,
    `pnpm --dir packages/cli opentab verify settlement ${f.settle.txHash}`,
    '```',
    '',
  ];
  return out.join('\n');
}
