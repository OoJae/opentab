/**
 * The Markdown companion of a contract-ops run record: what each leg did and why, every transaction
 * with its energy, fee and payer, and how to re-check the record. A partial record's companion says
 * so first, where the run stopped, and lists the transactions that went out without a recorded
 * outcome. Pure: tests feed it values.
 */
import type { Standing } from '@opentab/codec';
import type { PruneEffect, RaiseCeiling } from '@opentab/seller';
import type { AccountName } from '../config.js';
import { ccd, explorerTx, type TxMeasure } from '../evidence.js';
import { type PartialRun, recordFiles, type SentTx } from './record.js';

export interface OpsLegsDone {
  close: { readonly lineId: bigint; readonly purpose: string | null; readonly owner: AccountName; readonly released: bigint; readonly txHash: string } | null;
  /** Each key's effect is the rule's at the prune's block time (`pruneOutcomes`), not the local clock's. */
  prune: { readonly sender: AccountName; readonly results: readonly { readonly owner: AccountName; readonly effect: PruneEffect; readonly before: Standing }[]; readonly txHash: string } | null;
  raise: {
    readonly tabId: bigint;
    readonly lineId: bigint;
    readonly sellerToken: string;
    readonly from: bigint;
    readonly to: bigint;
    readonly bounds: RaiseCeiling;
    readonly nonce: bigint;
    readonly expiry: bigint;
    readonly sellerKey: string;
  } | null;
}

const iso = (ms: bigint): string => new Date(Number(ms)).toISOString();

const PRUNE_EFFECT_TEXT: Record<PruneEffect, string> = {
  delete: 'record deleted',
  clear_default: 'flag_until and defaults_total zeroed',
  skip: "skipped: not expired at the block's time",
};

export function opsMarkdown(o: {
  readonly runId: string;
  readonly startedAt: Date;
  readonly txs: readonly TxMeasure[];
  readonly legs: OpsLegsDone;
  /** Set for a partial record: where the run stopped, and every transaction it sent. */
  readonly partial?: PartialRun & { readonly sent: readonly SentTx[] };
}): string {
  const file = recordFiles(o.runId, o.partial !== undefined).json;
  const out: string[] = [`# ${o.runId}: CI contract operations on testnet${o.partial === undefined ? '' : ' (PARTIAL RECORD)'}`, ''];
  if (o.partial !== undefined) {
    out.push(
      `**Partial record.** The run stopped in \`${o.partial.stoppedIn}\`: ${o.partial.reason}`,
      '',
      'It lists every transaction the run sent before it stopped, so none is lost: closeLine and pruneExpired cannot be',
      'repeated. Legs after the one it stopped in did not run, and the one it stopped in may be incomplete.',
      '',
    );
  }
  out.push(
    `Started ${o.startedAt.toISOString()} by \`e2e/testnet/contract-ops.ts --execute\`. Every account is a team CI account`,
    '(docs/provenance.md) and every line a CI line attested by the flagged CI attestor; nothing here is customer activity.',
    '',
  );
  const { close, prune, raise } = o.legs;
  if (close !== null) {
    out.push(
      '## closeLine',
      '',
      `Line ${close.lineId} (${close.purpose === null ? 'named on the command line' : `the golden path's \`${close.purpose}\` line`}) was Active with no open tab.`,
      `${close.owner} closed it ([\`${close.txHash.slice(0, 8)}…\`](${explorerTx(close.txHash)})): \`LineClosed\`, and ${ccd(close.released)} CCD of unused limit`,
      `released from ${close.owner}'s standing key. The golden path's optional legs open a new line when they next run.`,
      '',
    );
  }
  if (prune !== null) {
    out.push('## pruneExpired', '', `Sent by ${prune.sender} ([\`${prune.txHash.slice(0, 8)}…\`](${explorerTx(prune.txHash)})); it logs no event.`, '', '| Key | Before | Effect |', '|---|---|---|');
    for (const r of prune.results) {
      out.push(`| ${r.owner} | open limits ${ccd(r.before.openLimits)}, open defaults ${r.before.openDefaults}, defaults ${r.before.defaultsTotal}, k ${r.before.k}, on-time cycles ${r.before.onTimeCycles}, flag until ${iso(r.before.flagUntil)} | ${PRUNE_EFFECT_TEXT[r.effect]} |`);
    }
    out.push('');
  }
  if (raise !== null) {
    out.push(
      '## openTab, raiseLimit, closeTab',
      '',
      `Tab ${raise.tabId} on CI line ${raise.lineId} with CI seller token ${raise.sellerToken}: its agreement was signed in keyd by the line's session key`,
      'and the seller key (no handshake; the agreement carries placeholder terms and handshake hashes, which the contract does not check).',
      `Seller key \`${raise.sellerKey.slice(0, 8)}…\` signed a LimitV1 in keyd (\`signLimit\`, nonce ${raise.nonce}, expiry ${iso(raise.expiry)}), and`,
      `\`raiseLimit\` moved the limit from ${ccd(raise.from)} to ${ccd(raise.to)} CCD, within the ceiling of ${ccd(raise.bounds.ceiling)} CCD`,
      `(seller policy ${ccd(raise.bounds.policyMax)}, line headroom ${ccd(raise.bounds.lineHeadroom)}, per-seller room ${ccd(raise.bounds.perSellerRoom)}).`,
      'The seller SDK raises only a tab with an on-time, acked settlement by default; this fresh CI tab had none, and the run waived that',
      "seller-side rule to exercise the entrypoint (the contract does not check payment history). The seller's wallet closed the tab right after.",
      '',
    );
  }
  out.push('## Transactions', '', '| Kind | What | Transaction | Energy (NRG) | Fee (CCD) | Paid by |', '|---|---|---|---|---|---|');
  for (const t of o.txs) out.push(`| ${t.kind} | ${t.what.replace(/\|/g, '/')} | [${t.hash.slice(0, 8)}…](${explorerTx(t.hash)}) | ${t.energy} | ${ccd(t.feeMicroCcd)} | ${t.feePayer} |`);
  const measured = new Set(o.txs.map((t) => t.hash));
  const unrecorded = o.partial?.sent.filter((t) => !measured.has(t.hash)) ?? [];
  if (unrecorded.length > 0) {
    out.push('', '### Sent, outcome not recorded', '', 'The run sent these and stopped before it recorded their outcome.', '', '| Kind | What | Transaction | Sent by |', '|---|---|---|---|');
    for (const t of unrecorded) out.push(`| ${t.kind} | ${t.what.replace(/\|/g, '/')} | [${t.hash.slice(0, 8)}…](${explorerTx(t.hash)}) | ${t.sender} |`);
  }
  out.push('', '## Re-check', '', '```sh', `pnpm --dir packages/cli opentab verify demo --bundle "$PWD/e2e/runs/${file}"`);
  if (o.partial !== undefined) for (const t of o.partial.sent) out.push(`pnpm --dir packages/cli opentab verify tx ${t.hash}`);
  out.push('```', '');
  out.push(
    o.partial === undefined
      ? 'The verify kit re-derives each call from its parameter and the views around its block (docs/verify-kit.md).'
      : '`verify demo` checks every transaction listed and then refuses the record as a whole (`run.partial`); `verify tx` checks one.',
    '',
  );
  return out.join('\n');
}
