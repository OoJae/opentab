/**
 * The published evidence bundle and its in-browser re-verification.
 *
 * The bundle format is the CLI's `opentab-evidence/v1` (`opentab/bundle`, docs/verify-kit.md), the
 * same file `opentab verify demo` checks. The page reads it into a small view: the run's labels,
 * each transaction with the bureau event it must have logged and the values the bundle expects of
 * it, each receipt log with the problems the CLI's offline receipt rules find in it, and each
 * signed message of every receipt log (the buyer's VoucherV1 and the seller's ReceiptV1 per call).
 * Every signed message is re-checked with @opentab/codec: it must decode as its kind (domain tag and
 * length), name this network and bureau, and carry a valid ed25519 signature by the log's key.
 *
 * A signature only shows that the log's own key signed the bytes. That the receipts follow the
 * protocol (each answers its voucher, charges at most its `max_price`, and the lanes chain) comes
 * from the receipt rules; that the log's keys are the line's and the tab's comes from
 * {@link checkLogKeys} against the indexer's decoded views.
 *
 * Some expectations need what only a node reports: a reject code (`expect.rejectCode`), views at a
 * block (`expect.capStepped`, the owner flagged before a `Flagged` openLine, and the registry
 * agentWallet a repair payment must pay, `expect.payeeAgent`), a RegisterData payload (`anchorDRP`,
 * `expect.drpRoot`) and the registry event of a setAgentURI with the badge it pinned
 * (`agentToken`, `agentUri`, `metadataHash`, `badgeValid`). {@link needsNode} marks those
 * transactions; the page checks them against a node with the verify kit's own rules
 * (lib/nodeChecks.ts). So is each line the bundle lists (`lines`): its attestation is only in the
 * openLine parameter, which the indexer does not decode.
 *
 * A record need not carry receipt logs: the repair and CI contract-operation records, and the hosted
 * records of 25 and 26 Nov 2026, list none, so no voucher or receipt of theirs is checked here, and
 * the page says so. The golden-path records and the hosted records from 28 Nov 2026 on carry them.
 *
 * The signatures are checked a chunk at a time ({@link checkSignaturesInChunks}), each chunk in its
 * own task, so a record near the browser limit does not hold the page still while it is checked.
 */
import {
  bytesEqual,
  contractAddressEqual,
  decodeExternalKeyId,
  ed25519Verify,
  type ExternalKeyId,
  formatContractAddress,
  fromHex,
  MESSAGE_CODECS,
  parseContractAddress,
  TESTNET_GENESIS_HEX,
  verifySessionSignature,
} from '@opentab/codec';
import { EVIDENCE_FORMAT, evidenceBundleSchema, MAX_BUNDLE_BYTES, type TxKind } from '@useopentab/cli/bundle';
import { checkReceiptLog } from '@useopentab/cli/receipts';
import type { LineRecord, TabRecord, TxDetail } from '../api/indexer.js';
import { describeFields } from './fields.js';

/** Message kinds the page verifies (the receipt logs carry vouchers and receipts). */
export const SIGNED_KINDS = ['VoucherV1', 'ReceiptV1'] as const;
export type SignedKind = (typeof SIGNED_KINDS)[number];

/** Largest bundle file accepted (characters of JSON; the CLI's byte limit). */
export const MAX_BUNDLE_CHARS = MAX_BUNDLE_BYTES;
/** Signed messages checked in the browser; the rest are counted and left to `opentab verify receipts`. */
export const MAX_BROWSER_SIGNATURES = 2_000;
/** Signed messages checked per task on the page (about 25 ms of ed25519 on a laptop). */
export const SIGNATURE_CHUNK = 50;

/** Values a bundle says a transaction must show (`expect` of opentab-evidence/v1). */
export interface TxExpectation {
  readonly sender?: string | undefined;
  readonly amountMicroCcd?: string | undefined;
  readonly tabId?: string | undefined;
  readonly lineId?: string | undefined;
  /** The transaction failed on chain, rejected by its kind's entrypoint with this code. */
  readonly rejectCode?: number | undefined;
  /** settleTab: whether it logged CapStepped for the tab's line. */
  readonly capStepped?: boolean | undefined;
  /** anchorDRP: the DRP-1 root the RegisterData carries. */
  readonly drpRoot?: string | undefined;
  /** exactPayment: pays this agent's registry agentWallet (as at the block before). */
  readonly payeeAgent?: string | undefined;
  /** setAgentURI: the agent, URI and card hash URIUpdated names. */
  readonly agentToken?: string | undefined;
  readonly agentUri?: string | undefined;
  readonly metadataHash?: string | undefined;
  /** setAgentURI: whether the badge it pinned is valid. */
  readonly badgeValid?: boolean | undefined;
}

export interface BundleTransaction {
  readonly hash: string;
  readonly label: string;
  readonly kind: TxKind;
  /**
   * Bureau events the transaction must have logged, in this order, matched against the indexer's
   * decoding. None for a transaction the bundle expects rejected: a rejected transaction logs no
   * event.
   */
  readonly expectEvents: readonly { readonly contract: string; readonly kind: string }[];
  /** The bundle's expected values, or null when it states none. */
  readonly expect: TxExpectation | null;
}

/** One receipt log of the bundle and what the offline receipt rules found in it. */
export interface ReceiptLogView {
  readonly tabId: string;
  /**
   * The log's buyer (session) and seller public keys, lowercase hex: the buyer key is 32 bytes for
   * an ed25519 key, 33 (compressed secp256k1) for an EVM key (spec §1.2).
   */
  readonly buyerKey: string;
  /** The buyer's whole key id (`serialize(ExternalKeyId)`, lowercase hex) when the log names it; always for an EVM key. */
  readonly buyerKeyId: string | null;
  readonly sellerKey: string;
  readonly calls: number;
  /** `call <n>: <why>` per broken rule (signatures are checked separately); empty when it follows them all. */
  readonly problems: readonly string[];
}

export interface BundleSignature {
  readonly label: string;
  readonly kind: SignedKind;
  /** The exact signed bytes (domain tag ‖ body), lowercase hex. */
  readonly message: string;
  readonly signature: string;
  readonly publicKey: string;
  /**
   * The signer's whole key id (lowercase hex) when the log names it: a voucher then verifies in
   * that key's scheme (spec §2.0), EIP-191 for an EVM key. Null: ed25519 under `publicKey`.
   */
  readonly keyId: string | null;
}

/** A line the bundle lists, by the transaction that opened it. */
export interface BundleLine {
  readonly lineId: string;
  readonly openTx: string;
}

/** The view of one bundle the verify page renders. */
export interface EvidenceBundle {
  readonly format: typeof EVIDENCE_FORMAT;
  readonly network: 'testnet';
  readonly genesis: string;
  readonly bureau: { readonly index: string; readonly subindex: string };
  readonly generatedAt: string;
  /** The run's id (for a run record, its file name without `.json`). */
  readonly runId: string;
  /** The run's label, and a CI marker for runs that used the flagged CI attestor. */
  readonly labels: readonly string[];
  /**
   * Set when the record is of a run that stopped part way (`run.partial`): every item is still
   * checked, but the record never passes as a finished run, as with `opentab verify demo`.
   */
  readonly partial: { readonly stoppedIn: string; readonly reason: string } | null;
  readonly transactions: readonly BundleTransaction[];
  /** The lines to re-derive from their openLine on the node (`verify line`), attestation included. */
  readonly lines: readonly BundleLine[];
  readonly receiptLogs: readonly ReceiptLogView[];
  readonly signatures: readonly BundleSignature[];
  /** Signed messages in the bundle beyond {@link MAX_BROWSER_SIGNATURES}. */
  readonly omittedSignatures: number;
}

export class BundleError extends Error {
  override readonly name = 'BundleError';
}

/**
 * The bureau events each transaction kind logs, in log order (contracts/tab_bureau/src/contract.rs),
 * as the CLI verify kit expects them: `clearFlag` logs `FlagCleared`; `resolveDefault` logs
 * `DefaultCured` for the tab, then `FlagCleared` (packages/cli/src/verify/ops.ts). raiseLimit and
 * pruneExpired log none; other kinds are checked by `opentab verify demo`.
 */
export const BUREAU_EVENTS_OF: Readonly<Partial<Record<TxKind, readonly string[]>>> = {
  registerSeller: ['SellerRegistered'],
  openLine: ['LineOpened'],
  openTab: ['TabOpened'],
  settleTab: ['TabSettled'],
  reportDefault: ['DefaultReported'],
  closeTab: ['TabClosed'],
  closeLine: ['LineClosed'],
  clearFlag: ['FlagCleared'],
  resolveDefault: ['DefaultCured', 'FlagCleared'],
};

/** Parses bundle JSON text (opentab-evidence/v1, testnet only). Throws BundleError with a plain reason. */
export function parseBundle(textValue: string): EvidenceBundle {
  if (textValue.length > MAX_BUNDLE_CHARS) throw new BundleError('The evidence bundle is too large.');
  let json: unknown;
  try {
    json = JSON.parse(textValue);
  } catch {
    throw new BundleError('The evidence bundle is not JSON.');
  }
  const parsed = evidenceBundleSchema.safeParse(json);
  if (!parsed.success) {
    const where = parsed.error.issues[0]?.path.join('.') ?? '';
    throw new BundleError(`The evidence bundle does not match ${EVIDENCE_FORMAT}${where === '' ? '' : ` (at ${where})`}.`);
  }
  const b = parsed.data;
  if (b.genesis !== TESTNET_GENESIS_HEX) throw new BundleError('The evidence bundle is not for testnet.');
  const bureau = parseContractAddress(b.bureau);
  const bureauText = formatContractAddress(bureau);

  const labels: string[] = [];
  // A partial record (a run that stopped part way) says so before anything else, as verify demo does.
  if (b.run.partial !== undefined) {
    labels.push(`PARTIAL record: the run stopped in ${b.run.partial.stoppedIn} (${b.run.partial.reason}); it lists only what went out until then`);
  }
  if (b.run.label !== undefined) labels.push(b.run.label);
  // The dashboard leaves CI lines out of its line, tab, settlement and default figures, but counts
  // CI's sponsored transactions and repairs (as CI's part of ours): saying the run is left out of
  // the metrics as a whole would overstate it.
  if (b.run.ci === true) labels.push('CI run: its lines, opened with the flagged CI attestor, are left out of the dashboard’s line, tab, settlement and default figures; its sponsored transactions are counted there as CI’s part of ours');

  const transactions = b.transactions.map((t): BundleTransaction => {
    const events = t.expect?.rejectCode === undefined ? (BUREAU_EVENTS_OF[t.kind] ?? []) : [];
    return {
      hash: t.hash,
      label: t.label ?? t.kind,
      kind: t.kind,
      expectEvents: events.map((kind) => ({ contract: bureauText, kind })),
      expect: t.expect === undefined ? null : t.expect,
    };
  });

  const genesis = fromHex(b.genesis, 32);
  const receiptLogs = b.receipts.map(
    (log): ReceiptLogView => ({
      tabId: log.tabId,
      buyerKey: log.buyerKey,
      buyerKeyId: log.buyerKeyId ?? null,
      sellerKey: log.sellerKey,
      calls: log.calls.length,
      problems: [
        ...(log.genesis === b.genesis ? [] : ['the log names another network']),
        ...(contractAddressEqual(parseContractAddress(log.bureau), bureau) ? [] : ['the log names another bureau']),
        // Signatures are verified one by one in the signature table (up to the browser limit).
        ...checkReceiptLog(log, genesis, { signatures: false }).failures,
      ],
    }),
  );

  const signatures: BundleSignature[] = [];
  let total = 0;
  for (const log of b.receipts) {
    log.calls.forEach((call, i) => {
      total += 2;
      if (signatures.length >= MAX_BROWSER_SIGNATURES) return;
      const at = `tab ${log.tabId}, call ${i + 1}`;
      signatures.push({ label: `${at}: voucher`, kind: 'VoucherV1', message: call.voucher, signature: call.voucherSig, publicKey: log.buyerKey, keyId: log.buyerKeyId ?? null });
      signatures.push({ label: `${at}: receipt`, kind: 'ReceiptV1', message: call.receipt, signature: call.receiptSig, publicKey: log.sellerKey, keyId: null });
    });
  }

  return {
    format: b.format,
    network: b.network,
    genesis: b.genesis,
    bureau: { index: bureau.index.toString(), subindex: bureau.subindex.toString() },
    generatedAt: b.generatedAt,
    runId: b.run.id,
    labels,
    partial: b.run.partial ?? null,
    transactions,
    lines: b.lines.map((l) => ({ lineId: l.lineId, openTx: l.openTx })),
    receiptLogs,
    signatures,
    omittedSignatures: total - signatures.length,
  };
}

/**
 * Whether a transaction's expectations need a node (the indexer does not report them): an expected
 * rejection, a ladder step or none, every DRP-1 anchor (its payload and sender), a payment to an
 * agent's registry agentWallet, and a setAgentURI's pin and badge.
 */
export function needsNode(t: Pick<BundleTransaction, 'kind' | 'expect'>): boolean {
  const e = t.expect;
  if (t.kind === 'anchorDRP') return true;
  if (e === null) return false;
  return [e.rejectCode, e.capStepped, e.drpRoot, e.payeeAgent, e.agentToken, e.agentUri, e.metadataHash, e.badgeValid].some((v) => v !== undefined);
}

/**
 * The kind checks `opentab verify demo` runs on this bundle's transactions that the page does not
 * (packages/cli/src/verify/tx.ts `verifyKind` needs the rest of the kit), in plain words, in a fixed
 * order; empty when it has none of those kinds. A transaction the bundle expects rejected has no
 * kind check.
 *
 * The page runs `verifyLine` for each line the bundle lists, so an openLine counts as checked only
 * when its hash is a listed line's `openTx`. Those line checks also verify the CCDVRA and CCDVAA
 * anchors each listed line names (at most one of each), so the bundle's anchor transactions count as
 * checked when every openLine it carries is listed and it has no more anchors of a kind than listed
 * lines. That holds for every committed record (its anchors are its lines' anchors). Which anchors a
 * line names is only known from the node, so a hand-made bundle that swaps a listed line's anchor
 * for an unrelated one is not caught here.
 */
export function leftToCli(transactions: readonly Pick<BundleTransaction, 'hash' | 'kind' | 'expect'>[], lines: readonly Pick<BundleLine, 'openTx'>[]): string[] {
  const listed = new Set(lines.map((l) => l.openTx));
  // A setAgentURI with pin expectations has its URIUpdated checked on the node here.
  const checkedHere = (t: Pick<BundleTransaction, 'hash' | 'kind' | 'expect'>): boolean =>
    t.expect?.rejectCode !== undefined ||
    (t.kind === 'setAgentURI' && [t.expect?.agentToken, t.expect?.agentUri, t.expect?.metadataHash].some((v) => v !== undefined)) ||
    (t.kind === 'openLine' && listed.has(t.hash));
  const has = (...kinds: TxKind[]): TxKind[] => kinds.filter((k) => transactions.some((t) => t.kind === k && !checkedHere(t)));
  const out: string[] = [];
  const unlistedLine = has('openLine').length > 0;
  if (unlistedLine) out.push('each openLine the record does not list as a line, with its attestation and anchors');
  const count = (kind: TxKind): number => transactions.filter((t) => t.kind === kind).length;
  const anchorsOfListedLines = !unlistedLine && count('anchorVRA') <= lines.length && count('anchorVAA') <= lines.length;
  if (!anchorsOfListedLines && has('anchorVRA', 'anchorVAA').length > 0) {
    out.push('each CCDVRA and CCDVAA anchor: a RegisterData from the verifier’s anchor account that decodes');
  }
  if (has('openTab').length > 0) out.push('each tab’s agreement and both its signatures');
  if (has('settleTab').length > 0) out.push('each settlement’s close voucher, its one transfer to the seller and the bureau’s balance after it');
  if (has('reportDefault').length > 0) out.push('each default report’s vouchers, which re-prove the default');
  const registry = has('registerAgent', 'setAgentWallet', 'registerExternalKey', 'setAgentURI');
  if (registry.length > 0) out.push(`the registry event of each ${registry.join(', ')}`);
  const ops = has('closeLine', 'raiseLimit', 'pruneExpired', 'clearFlag', 'resolveDefault');
  if (ops.length > 0) out.push(`the bureau views before and after each ${ops.join(', ')}`);
  return out;
}

export type SignatureStatus = 'valid' | 'invalid' | 'malformed' | 'wrong_domain';

export interface SignatureCheck {
  readonly status: SignatureStatus;
  /** Plain-language result. */
  readonly reason: string;
  /** Decoded fields, for display (empty when the message does not decode). */
  readonly fields: readonly (readonly [string, string])[];
}

/** Re-verifies one signed message from the bundle. */
export function verifySignature(item: BundleSignature, bundle: Pick<EvidenceBundle, 'genesis' | 'bureau'>): SignatureCheck {
  const bytes = fromHex(item.message);
  let decoded: { genesis: Uint8Array; bureau: { index: bigint; subindex: bigint } };
  try {
    decoded = MESSAGE_CODECS[item.kind].decode(bytes) as typeof decoded;
  } catch {
    return { status: 'malformed', reason: `The bytes do not decode as ${item.kind}.`, fields: [] };
  }
  const fields = describeFields(decoded);
  const bureau = { index: BigInt(bundle.bureau.index), subindex: BigInt(bundle.bureau.subindex) };
  if (!bytesEqual(decoded.genesis, fromHex(bundle.genesis, 32)) || !contractAddressEqual(decoded.bureau, bureau)) {
    return { status: 'wrong_domain', reason: 'The message names another network or bureau.', fields };
  }
  const ok = signatureOk(item, bytes);
  return ok
    ? { status: 'valid', reason: 'The signature verifies over these exact bytes.', fields }
    : { status: 'invalid', reason: 'The signature does not verify: the bytes, the signature or the key were changed.', fields };
}

/**
 * Whether the signature verifies over `bytes`: in the scheme of the key id the log names (the
 * receipt-log schema has already checked it is a buyer session key whose public key is
 * `publicKey`), else ed25519. False for a key or signature that does not decode.
 */
function signatureOk(item: BundleSignature, bytes: Uint8Array): boolean {
  try {
    const signature = fromHex(item.signature, 64);
    if (item.keyId === null) return ed25519Verify(signature, bytes, fromHex(item.publicKey, 32));
    const id: ExternalKeyId = decodeExternalKeyId(fromHex(item.keyId));
    return verifySessionSignature(id, signature, bytes);
  } catch {
    return false;
  }
}

/** Runs `task` in a later task of its own; returns a function that cancels it. */
export type Scheduler = (task: () => void) => () => void;

const nextTask: Scheduler = (task) => {
  const timer = setTimeout(task, 0);
  return () => clearTimeout(timer);
};

/**
 * Re-verifies the bundle's signed messages `chunk` at a time, each chunk in its own task
 * (`schedule`, a zero-delay timeout by default), so rendering and input go on between chunks.
 * `onProgress` gets the checks made so far after each chunk, in the bundle's order, and `done` once
 * all are checked (at once, in the first task, for a bundle without signatures). Returns a
 * function that stops the checks.
 */
export function checkSignaturesInChunks(
  bundle: Pick<EvidenceBundle, 'signatures' | 'genesis' | 'bureau'>,
  onProgress: (checks: readonly SignatureCheck[], done: boolean) => void,
  opts: { readonly chunk?: number; readonly schedule?: Scheduler } = {},
): () => void {
  const chunk = Math.max(1, opts.chunk ?? SIGNATURE_CHUNK);
  const schedule = opts.schedule ?? nextTask;
  const checks: SignatureCheck[] = [];
  let stopped = false;
  let cancel = (): void => undefined;
  const step = (): void => {
    if (stopped) return;
    const end = Math.min(checks.length + chunk, bundle.signatures.length);
    for (let i = checks.length; i < end; i++) checks.push(verifySignature(bundle.signatures[i] as BundleSignature, bundle));
    const done = end >= bundle.signatures.length;
    onProgress(checks.slice(), done);
    if (!done) cancel = schedule(step);
  };
  cancel = schedule(step);
  return () => {
    stopped = true;
    cancel();
  };
}

export interface EventCheck {
  readonly matched: boolean;
  /** Expected events the indexer did not report, as `contract kind` (`… (out of order)` when reported before an earlier one). */
  readonly missing: readonly string[];
}

/**
 * Compares a transaction's expected events with the indexer's decoding, which lists them in log
 * order: each must appear after the one expected before it (resolveDefault: DefaultCured, then
 * FlagCleared).
 */
export function checkExpectedEvents(expected: BundleTransaction['expectEvents'], tx: TxDetail): EventCheck {
  const missing: string[] = [];
  let from = 0;
  for (const e of expected) {
    const same = (got: TxDetail['events'][number]): boolean => got.contract === e.contract && got.kind === e.kind;
    const at = tx.events.findIndex((got, i) => i >= from && same(got));
    if (at >= 0) from = at + 1;
    else missing.push(tx.events.some(same) ? `${e.contract} ${e.kind} (out of order)` : `${e.contract} ${e.kind}`);
  }
  return { matched: missing.length === 0, missing };
}

/**
 * Compares a transaction with everything the bundle expects of it: its bureau events, and its
 * `expect` values (sender; the CCD it moved, summed over its transfers; a tab or line one of its
 * events names), as `opentab verify tx` does against the node.
 */
export function checkTransaction(item: Pick<BundleTransaction, 'expectEvents' | 'expect'>, tx: TxDetail): EventCheck {
  const missing = [...checkExpectedEvents(item.expectEvents, tx).missing];
  const e = item.expect;
  if (e !== null) {
    if (e.sender !== undefined && tx.sender !== e.sender) missing.push(`sender ${e.sender}`);
    if (e.amountMicroCcd !== undefined) {
      const moved = tx.transfers.reduce((sum, t) => sum + BigInt(t.amountMicroCcd), 0n);
      if (moved.toString() !== e.amountMicroCcd) missing.push(`amount ${e.amountMicroCcd} microCCD (moved ${moved})`);
    }
    if (e.tabId !== undefined && !tx.events.some((ev) => ev.data['tabId'] === e.tabId)) missing.push(`tab ${e.tabId}`);
    if (e.lineId !== undefined && !tx.events.some((ev) => ev.data['lineId'] === e.lineId)) missing.push(`line ${e.lineId}`);
  }
  return { matched: missing.length === 0, missing };
}

/**
 * Whether a receipt log's keys are the ones on chain: the buyer key must be the pinned session key
 * of the tab's line and the seller key the tab's seller key, as the indexer decodes them. Returns
 * the mismatches in plain words (empty when both keys match).
 */
export function checkLogKeys(log: Pick<ReceiptLogView, 'tabId' | 'buyerKey' | 'buyerKeyId' | 'sellerKey'>, tab: TabRecord, line: LineRecord): string[] {
  const problems: string[] = [];
  if (tab.view.tabId !== log.tabId) problems.push(`the indexer answered for tab ${tab.view.tabId}`);
  if (line.view.lineId !== tab.view.lineId) problems.push(`the indexer answered for line ${line.view.lineId}`);
  const pinned = line.view.sessionKey;
  const named = logKeyIdOf(log.buyerKeyId);
  if (pinned.publicKey !== log.buyerKey) problems.push(`the buyer key is not line ${tab.view.lineId}’s session key`);
  else if (named !== null && (named.namespace !== pinned.namespace || named.keyType !== pinned.keyType)) {
    problems.push(`the buyer key id names ${named.namespace} / ${named.keyType}; line ${tab.view.lineId} pins ${pinned.namespace} / ${pinned.keyType}`);
  }
  if (tab.view.sellerKey !== log.sellerKey) problems.push(`the seller key is not tab ${log.tabId}’s seller key`);
  return problems;
}

/** A receipt log's `buyerKeyId`, decoded; null when it names none (the schema refuses one that does not decode). */
function logKeyIdOf(hex: string | null): ExternalKeyId | null {
  if (hex === null) return null;
  try {
    return decodeExternalKeyId(fromHex(hex));
  } catch {
    return null;
  }
}
