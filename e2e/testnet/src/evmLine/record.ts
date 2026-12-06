/**
 * The EVM line run's record: the `opentab-evidence/v1` bundle (evidence.ts, as the golden path
 * writes it, CI-flagged) with a receipt log per tab that names the line's whole key id
 * (`buyerKeyId`, required for a 33-byte key), its `run.label`, and the Markdown companion: the key,
 * its binding and line, the two tabs, who signed what in which scheme, every transaction, and how
 * to re-check the record. Pure: tests feed it values.
 */
import { encodeExternalKeyId, type ExternalKeyId, toHex } from '@opentab/codec';
import type { EvidenceBundle, ReceiptLog } from '@useopentab/cli/bundle';
import { BUREAU, BUYER } from '../config.js';
import { ccd, clip, evidenceBundle, explorerTx, originTag, originText, type RunOrigin, type TxMeasure } from '../evidence.js';
import { EVM_CI, EVM_DEFAULT_TAB, EVM_LINE_TERMS, EVM_TAB, short } from './plan.js';

/** What the run did, for the label and the companion. */
export interface EvmRunFacts {
  readonly runId: string;
  readonly startedAt: Date;
  readonly origin: RunOrigin;
  readonly keyId: ExternalKeyId;
  readonly address: string;
  /** The registerExternalKey of the binding: sent by this run, reused from an earlier one, or not known (bound before this machine kept the state). */
  readonly binding: { readonly txHash: string; readonly reused: boolean } | null;
  readonly line: { readonly lineId: bigint; readonly openTx: string | null; readonly reused: boolean; readonly validUntil: bigint };
  readonly tabE: { readonly tabId: bigint; readonly openTx: string; readonly settleTx: string; readonly calls: number; readonly settled: bigint; readonly acked: boolean };
  readonly tabF: {
    readonly tabId: bigint;
    readonly openTx: string;
    readonly calls: number;
    readonly reportTx: string;
    readonly reportCycle: number;
    readonly proven: bigint;
    readonly reportVouchers: number;
    readonly cureTx: string;
    readonly cured: bigint;
    readonly cureAcked: boolean;
  };
  readonly txs: readonly TxMeasure[];
}

/** `run.label`: what produced the record, CI-flagged, the key and what each tab did (at most 256 characters). */
export function evmRunLabel(f: Pick<EvmRunFacts, 'origin' | 'address' | 'line' | 'tabE' | 'tabF'>): string {
  return clip(
    `CI EVM line (${originTag(f.origin)}; CI-flagged): EVM-CI ${EVM_CI.namespace} ${f.address}; line ${f.line.lineId}; ` +
      `tab ${f.tabE.tabId}: ${f.tabE.calls} calls with EVM vouchers, settled${f.tabE.acked ? ' and acked' : ''}; ` +
      `tab ${f.tabF.tabId}: unpaid, reported with ${f.tabF.reportVouchers} EVM voucher${f.tabF.reportVouchers === 1 ? '' : 's'}, cured`,
  );
}

/** The bundle: every measured transaction, the line when its openLine is known, both tabs and their receipt logs. */
export function evmBundle(f: EvmRunFacts, o: { readonly genesis: Uint8Array; readonly generatedAt: string; readonly receipts: readonly ReceiptLog[] }): EvidenceBundle {
  return evidenceBundle({
    runId: f.runId,
    label: evmRunLabel(f),
    genesis: o.genesis,
    bureau: BUREAU,
    generatedAt: o.generatedAt,
    transactions: f.txs,
    lines: f.line.openTx === null ? [] : [{ lineId: f.line.lineId, openTx: f.line.openTx }],
    tabs: [
      { tabId: f.tabE.tabId, openTx: f.tabE.openTx, settlements: [f.tabE.settleTx] },
      { tabId: f.tabF.tabId, openTx: f.tabF.openTx, settlements: [f.tabF.cureTx] },
    ],
    receipts: o.receipts,
  });
}

const link = (hash: string): string => `[\`${hash.slice(0, 8)}…\`](${explorerTx(hash)})`;

/** What `opentab verify demo` does not re-check in this record. */
export const EVM_NOT_RECHECKED =
  'Not re-checked by `opentab verify demo`: the fee, energy and payer figures in the transaction table are the runner\'s own reads. `verify demo` re-checks ' +
  'the transactions, the line, the tabs and their settlements, the reported default from the buyer\'s vouchers, and the receipt logs from the chain, each buyer ' +
  'signature in the scheme the line\'s pinned key names (EIP-191 for this key); `opentab verify tx <hash>` shows the chain\'s fee and energy.';

/** The Markdown companion `<runId>.md`. */
export function evmLineMarkdown(f: EvmRunFacts): string {
  const keyHex = toHex(f.keyId.publicKey);
  const out: string[] = [
    `# ${f.runId}: CI EVM line on testnet`,
    '',
    `Produced by: ${originText(f.origin)}.`,
    '',
    `Started ${f.startedAt.toISOString()} by \`e2e/testnet/evm-line.ts --execute\`. Every account is a team CI account (docs/provenance.md), and the line`,
    'is a CI line attested by the flagged CI attestor, so it is `ci = true` on chain and left out of the usage figures. The default is a CI',
    'exercise of the protocol, not a customer\'s.',
    '',
    '## The key',
    '',
    `EVM-CI is a keyd secp256k1 buyer session key: \`${f.keyId.namespace}\` / \`${f.keyId.keyType}\`, public key \`${keyHex}\`, address \`${f.address}\`,`,
    `CIS-8 key id \`${toHex(encodeExternalKeyId(f.keyId))}\`.`,
    f.binding === null
      ? `It is bound Active to CI_OWNER in CIS-8 (\`${EVM_CI.proofScheme}\`), by a transaction this machine's run state does not hold, so the record does not list it.`
      : `CI_OWNER bound it in CIS-8 with an \`${EVM_CI.proofScheme}\` proof (65 bytes \`r‖s‖v\`) ${link(f.binding.txHash)}${f.binding.reused ? ', in an earlier run' : ''}.`,
    '',
    '## The line',
    '',
    `Line ${f.line.lineId} of agent ${BUYER.token} (owner CI_OWNER, agentWallet CI_WALLET) pins EVM-CI: ${ccd(EVM_LINE_TERMS.lineLimit)} CCD, ${ccd(EVM_LINE_TERMS.perSellerMax)} CCD per seller,`,
    `valid until ${new Date(Number(f.line.validUntil)).toISOString()}. ${
      f.line.openTx === null
        ? 'It was opened by a transaction this machine\'s run state does not hold, so the record names its tabs but not the line.'
        : `${f.line.reused ? 'Opened by an earlier run' : 'Opened by this run'} (${link(f.line.openTx)}), attested by the CI attestor; no identity proof is anchored for a CI line.`
    }`,
    '',
    '## Tabs',
    '',
    '| Tab | With | Calls | Settled | Outcome |',
    '|---|---|---|---|---|',
    `| ${f.tabE.tabId} (E, ${ccd(EVM_TAB.limit)} CCD, one-hour cycle) | CI seller 1 | ${f.tabE.calls} | ${ccd(f.tabE.settled)} CCD ${link(f.tabE.settleTx)} | cycle 0, OnTime${f.tabE.acked ? ', acked' : ', not acked'} |`,
    `| ${f.tabF.tabId} (F, ${ccd(EVM_DEFAULT_TAB.limit)} CCD, one-minute cycle) | CI seller 1 | ${f.tabF.calls} | ${ccd(f.tabF.cured)} CCD ${link(f.tabF.cureTx)} | unpaid; reported for cycle ${f.tabF.reportCycle} (${ccd(f.tabF.proven)} CCD proven) ${link(f.tabF.reportTx)}; DefaultCured${f.tabF.cureAcked ? ', acked' : ''} |`,
    '',
    'Seller 1\'s wallet closed both tabs.',
    '',
    '## Who signed what',
    '',
    `- **EVM-CI**, EIP-191 \`personal_sign\` over the exact ccd-tab/v1 bytes (64-byte \`r‖s\`, low S): each handshake hello (naming the key by \`iss.sessionKeyId\`),`,
    `  both TabAgreementV1s, every VoucherV1 (${f.tabE.calls + f.tabF.calls}), and both CloseVoucherV1s. The ${f.tabF.reportVouchers} voucher${f.tabF.reportVouchers === 1 ? '' : 's'} of the reportDefault are EVM-CI's own.`,
    '- **CI seller 1\'s key**, ed25519: the accepts, the agreements, every ReceiptV1, the CloseAckV1s and the ReportV1.',
    `- **The CI attestor**, ed25519: the line's ConsentAttestationV1.`,
    '',
    'The runner checked each buyer signature in the key\'s scheme from the openTab, settleTab and reportDefault parameters on chain and from the',
    'receipt logs, which name the line\'s whole key id (`buyerKeyId`).',
    '',
    '## Transactions',
    '',
    '| Kind | What | Transaction | Energy (NRG) | Fee (CCD) | Paid by |',
    '|---|---|---|---|---|---|',
    ...f.txs.map((t) => `| ${t.kind}${t.reused === true ? ' (reused)' : ''} | ${t.what.replace(/\|/g, '/')} | ${link(t.hash)} | ${t.energy} | ${ccd(t.feeMicroCcd)} | ${t.feePayer} |`),
    '',
    EVM_NOT_RECHECKED,
    '',
    '## Re-check',
    '',
    '```sh',
    `pnpm --dir packages/cli opentab verify demo --bundle "$PWD/e2e/runs/${f.runId}.json"`,
    '```',
    '',
  ];
  return out.join('\n');
}

/** A note for logs: the key in a few words. */
export const keyText = (keyId: ExternalKeyId, address: string): string => `${keyId.namespace} / ${keyId.keyType} ${short(toHex(keyId.publicKey))} (${address})`;
