/**
 * The repair run's record: the `opentab-evidence/v1` bundle, built with contract-ops' record builder
 * so a partial record carries the same three marks (`-partial` file name, `run.partial`, a label
 * that starts with PARTIAL), and its Markdown companion. Pure: tests feed it values.
 */
import type { ContractAddress } from '@opentab/codec';
import type { EvidenceBundle } from '@useopentab/cli/bundle';
import { ACCOUNTS, CCD } from '../config.js';
import { opsBundle, type PartialRun, recordFiles, type SentTx } from '../contractOps/record.js';
import { ccd, explorerAccount, explorerTx, type TxMeasure } from '../evidence.js';
import { REPAIR, type RepairState } from './plan.js';

export const REPAIR_LABEL = `CI badge repair on testnet: agent ${REPAIR.token} (CI probe) bought from Notary (agent ${REPAIR.notaryToken}) by x402 exact and pinned with setAgentURI; CI accounts only`;

/** The run record: the measured payment and setAgentURI, or for a partial record every hash that went out. */
export function repairBundle(o: {
  readonly runId: string;
  readonly genesis: Uint8Array;
  readonly bureau: ContractAddress;
  readonly generatedAt: string;
  readonly txs: readonly TxMeasure[];
  readonly sent: readonly SentTx[];
  readonly partial: PartialRun | null;
}): EvidenceBundle {
  return opsBundle({ ...o, label: REPAIR_LABEL, tabs: [] });
}

/** What the run checked after the pin, each as one line of text (null: not reached). */
export interface RepairChecks {
  /** The hosted URL served the pinned bytes. */
  readonly served: string | null;
  /** The badge recomputed locally from the chain and the hosted card. */
  readonly localBadge: string | null;
  /** The Concordium Agent Registry's hosted check-badge. */
  readonly hostedBadge: string | null;
  /** The indexer's verdict and counts. */
  readonly indexer: { readonly paid: readonly [string, string]; readonly done: readonly [string, string]; readonly badge: string } | null;
}

const list = (xs: readonly string[]): string => (xs.length === 0 ? 'none' : xs.map((x) => `\`${x}\``).join(', '));

export function repairMarkdown(o: {
  readonly runId: string;
  readonly state: RepairState;
  readonly notaryWallet: string | null;
  readonly txs: readonly TxMeasure[];
  readonly checks: RepairChecks;
  readonly partial?: PartialRun & { readonly sent: readonly SentTx[] };
}): string {
  const s = o.state;
  const file = recordFiles(o.runId, o.partial !== undefined).json;
  const out: string[] = [`# ${o.runId}: CI badge repair on testnet${o.partial === undefined ? '' : ' (PARTIAL RECORD)'}`, ''];
  if (o.partial !== undefined) {
    out.push(
      `**Partial record.** The run stopped in \`${o.partial.stoppedIn}\`: ${o.partial.reason}`,
      '',
      'It lists every transaction that went out before it stopped, so none is lost. `notary-repair.ts --execute` resumes the',
      "run from where it stopped and never pays for this repair again: a settled payment goes on from Notary's answer, which",
      "the run kept before checking it. If that answer was not kept, the run stops each time with the payment's hash: Notary",
      `delivers one repair per payment, so only \`--new\` buys another (another ${REPAIR.priceMicroCcd / CCD} CCD).`,
      '',
    );
  }
  out.push(
    `Started ${s.startedAt} by \`e2e/testnet/notary-repair.ts --execute\`. **CI-labelled**: the agent (${REPAIR.token}, the golden`,
    `path's CI probe), the payer (${REPAIR.payer}, its agentWallet) and the owner (${REPAIR.owner}) are team CI accounts`,
    "(docs/provenance.md); Notary is OpenTab's own seller agent. Nothing here is customer activity.",
    '',
    '## Why',
    '',
    `Agent ${REPAIR.token} was registered with a placeholder \`agent_uri\` (\`https://ci.opentab.invalid/...\`) and no metadata hash, so its`,
    "badge could not verify, and a seller that refuses invalid badges (the handshake's P1 badge check) would refuse it. Its owner",
    'bought the repair the way any owner would and pinned the result.',
    '',
    '## The repair',
    '',
    `- Free lint of the registered card: ${s.lint.registered === null ? 'not run' : `${s.lint.registered.pass ? 'pass' : 'fail'}, failed ${list(s.lint.registered.failed)}`}.`,
    `- Free lint of the card sent inline (the owner's draft; the registered URI cannot be fetched): ${s.lint.draft === null ? 'not run' : `${s.lint.draft.pass ? 'pass' : 'fail'}, failed ${list(s.lint.draft.failed)}`}.`,
    `- Paid ${ccd(REPAIR.priceMicroCcd)} CCD by x402 exact from ${REPAIR.payer} to Notary's registry agentWallet${o.notaryWallet === null ? '' : ` [\`${o.notaryWallet.slice(0, 8)}…\`](${explorerAccount(o.notaryWallet)})`} (agent ${REPAIR.notaryToken}), the fee paid by the facilitator's sponsor${s.payment?.txHash ? `: [\`${s.payment.txHash.slice(0, 8)}…\`](${explorerTx(s.payment.txHash)})` : ''}.`,
  );
  const r = s.repair;
  if (r !== null) {
    out.push(
      `- Notary's answer: before ${list(r.before.failed)} failed, after ${r.after.pass ? 'every rule passes' : `${list(r.after.failed)} still fail`} (warnings ${list(r.after.warnings)}); ${r.notes.join('; ') || 'no notes'}; not fixable here: ${list(r.unfixable)}.`,
      `  Prose ${r.prose}, explanations by ${r.explanationsBy}; badge block from ${r.badgeSource}, setAgentURI parameter from ${r.paramSource}.`,
      '- Checked by the run, not trusted: the bytes hash to the stated SHA-256, they are hosted where the run asked, the setAgentURI',
      "  parameter is the local encoding of (token, URI, hash) for the owner's zero-amount call, and the badge recomputes valid over the bytes.",
      `- The card: \`${r.sha256}\`, ${r.size} bytes, committed as \`${s.cardFile}\` and hosted at ${s.hostAt}.`,
    );
  }
  out.push('');
  if (s.setAgentUri !== null) {
    out.push('## The pin', '', `${REPAIR.owner} sent setAgentURI for agent ${REPAIR.token} ([\`${s.setAgentUri.txHash.slice(0, 8)}…\`](${explorerTx(s.setAgentUri.txHash)})): \`URIUpdated\` with the hosted URL and the card's hash.`, '');
  }
  const c = o.checks;
  if (c.served !== null || c.localBadge !== null || c.hostedBadge !== null || c.indexer !== null) {
    out.push('## Checks', '');
    if (c.served !== null) out.push(`- Hosting: ${c.served}`);
    if (c.localBadge !== null) out.push(`- Local badge recomputation: ${c.localBadge}`);
    if (c.hostedBadge !== null) out.push(`- Hosted check-badge: ${c.hostedBadge}`);
    if (c.indexer !== null) out.push(`- Indexer: notaryPaidRepairs ${c.indexer.paid[0]} → ${c.indexer.paid[1]}, notaryRepairs ${c.indexer.done[0]} → ${c.indexer.done[1]}; ${c.indexer.badge}`);
    out.push('');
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
  out.push(`curl -s ${s.hostAt} | shasum -a 256`, '```', '');
  out.push(
    o.partial === undefined
      ? `\`verify demo\` checks that the payment went to agent ${REPAIR.notaryToken}'s registry agentWallet (as at the block before), that setAgentURI pinned this URI and hash for agent ${REPAIR.token}, and that the pinned badge recomputes valid from the card served now (docs/verify-kit.md). Sender ${ACCOUNTS[REPAIR.payer]} pays; ${ACCOUNTS[REPAIR.owner]} owns.`
      : '`verify demo` checks every transaction listed and then refuses the record as a whole (`run.partial`); `verify tx` checks one.',
    '',
  );
  return out.join('\n');
}
