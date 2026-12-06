/**
 * The run's evidence in the verify kit's formats (docs/verify-kit.md), built from what the buyer saw
 * on the wire and what the chain recorded:
 *
 * - one `opentab-receipts/v1` log per tab, rebuilt from each paid request's PAYMENT-SIGNATURE
 *   (voucher) and PAYMENT-RESPONSE (receipt), with the request and the SHA-256 of the body;
 * - the `opentab-evidence/v1` bundle: every transaction of the run with its expected sender, tab,
 *   line and amount. The bundle schema is strict, so each transaction's CCDExplorer link and its
 *   measured energy and fee go into its `label`, and the run's headline measurements into
 *   `run.label` (both at most 256 characters);
 * - a Markdown companion with every measurement and the curl-reproducible refusal.
 *
 * Pure functions: tests feed them recorded values.
 */
import { encodeExternalKeyId, type ExternalKeyId, formatContractAddress, type ContractAddress, sha256, toHex } from '@opentab/codec';
import { EVIDENCE_FORMAT, type EvidenceBundle, RECEIPT_LOG_FORMAT, type ReceiptLog, type TxKind, UNPRINTABLE } from '@useopentab/cli/bundle';

export const EXPLORER = 'https://ccdexplorer.io/testnet';
export const explorerTx = (hash: string): string => `${EXPLORER}/transaction/${hash}`;
export const explorerAccount = (address: string): string => `${EXPLORER}/account/${address}`;
export const explorerInstance = (c: ContractAddress): string => `${EXPLORER}/instance/${c.index}/${c.subindex}`;

/** Labels in a bundle are at most this long. */
export const MAX_LABEL = 256;

/** One request a buyer sent and the answer it got, as seen on the wire. */
export interface WireRecord {
  readonly url: string;
  readonly method: string;
  readonly paymentSignature: string | null;
  readonly status: number;
  readonly paymentResponse: string | null;
  readonly body: Uint8Array;
  /** The request's body, when it had one (an MCP tool call: the JCS of its arguments). */
  readonly requestBody?: Uint8Array;
}

interface PaymentSignature {
  readonly payload?: { readonly tabId?: unknown; readonly voucher?: unknown; readonly sig?: unknown };
}

interface PaymentResponse {
  readonly receipt?: unknown;
  readonly sig?: unknown;
}

function decodeHeader<T>(header: string): T | null {
  try {
    return JSON.parse(Buffer.from(header, 'base64').toString('utf8')) as T;
  } catch {
    return null;
  }
}

const HEX = /^(?:[0-9a-f]{2})+$/;

/** The tab a paid request names in its PAYMENT-SIGNATURE, or null. */
export function tabIdOf(r: WireRecord): string | null {
  if (r.paymentSignature === null) return null;
  const sig = decodeHeader<PaymentSignature>(r.paymentSignature);
  const id = sig?.payload?.tabId;
  return typeof id === 'string' || typeof id === 'number' || typeof id === 'bigint' ? String(id) : null;
}

/** The `opentab-receipts/v1` log of tab `tabId`: every receipted call on the wire, in wire order. */
export function receiptLog(o: {
  readonly wire: readonly WireRecord[];
  readonly genesis: Uint8Array;
  readonly bureau: ContractAddress;
  readonly tabId: bigint;
  readonly buyerKey: Uint8Array;
  /**
   * The line's whole session key id. Required by the log format for an EVM key (33-byte compressed
   * secp256k1 `buyerKey`), whose vouchers verify by the scheme it names; optional for ed25519.
   */
  readonly buyerKeyId?: ExternalKeyId;
  readonly sellerKey: Uint8Array;
}): ReceiptLog {
  const calls: ReceiptLog['calls'] = [];
  for (const r of o.wire) {
    if (r.paymentSignature === null || r.paymentResponse === null || r.status !== 200) continue;
    if (tabIdOf(r) !== o.tabId.toString()) continue;
    const sig = decodeHeader<PaymentSignature>(r.paymentSignature);
    const res = decodeHeader<PaymentResponse>(r.paymentResponse);
    const voucher = sig?.payload?.voucher;
    const voucherSig = sig?.payload?.sig;
    const receipt = res?.receipt;
    const receiptSig = res?.sig;
    if (typeof voucher !== 'string' || typeof voucherSig !== 'string' || typeof receipt !== 'string' || typeof receiptSig !== 'string') continue;
    if (![voucher, voucherSig, receipt, receiptSig].every((h) => HEX.test(h))) continue;
    const url = new URL(r.url);
    calls.push({
      voucher,
      voucherSig,
      receipt,
      receiptSig,
      request: { method: r.method, pathAndQuery: `${url.pathname}${url.search}`, bodyHex: r.requestBody === undefined ? '' : toHex(r.requestBody) },
      responseSha256: toHex(sha256(r.body)),
    });
  }
  return {
    format: RECEIPT_LOG_FORMAT,
    genesis: toHex(o.genesis),
    bureau: formatContractAddress(o.bureau),
    tabId: o.tabId.toString(),
    buyerKey: toHex(o.buyerKey),
    ...(o.buyerKeyId === undefined ? {} : { buyerKeyId: toHex(encodeExternalKeyId(o.buyerKeyId)) }),
    sellerKey: toHex(o.sellerKey),
    calls,
  };
}

/** The path a tool call's voucher binds (`POST /mcp/tools/<name>`, @opentab/mcp's `TOOL_REQUEST_PREFIX`). */
const MCP_TOOL_PATH = /^\/mcp\/tools\/[A-Za-z0-9_.-]{1,128}$/;

/**
 * The calls of a receipt log made over MCP: those whose request is `POST /mcp/tools/<name>`, the
 * request an MCP tool call's voucher binds (spec §4.1). No HTTP route serves that path, so the
 * verify kit's `request_hash` check of each call is what shows the record's count.
 */
export function mcpCallsOf(log: ReceiptLog): number {
  return log.calls.filter((c) => c.request?.method === 'POST' && MCP_TOOL_PATH.test(c.request.pathAndQuery)).length;
}

/** `microCCD` as a CCD decimal with six places. */
export function ccd(micro: bigint): string {
  const neg = micro < 0n;
  const abs = neg ? -micro : micro;
  return `${neg ? '-' : ''}${abs / 1_000_000n}.${(abs % 1_000_000n).toString().padStart(6, '0')}`;
}

/** What the run measured about one transaction. */
export interface TxMeasure {
  readonly hash: string;
  readonly kind: TxKind;
  /** What it was, in a few words (e.g. "openTab: tab 12 with seller 1"). */
  readonly what: string;
  readonly energy: bigint;
  readonly feeMicroCcd: bigint;
  /** Who paid the fee: the sponsor's account name, or the sender's. */
  readonly feePayer: string;
  readonly expect?: {
    sender?: string;
    tabId?: string;
    lineId?: string;
    amountMicroCcd?: string;
    /** The transaction must have failed on chain with this reject code (verify kit `expect.rejectCode`). */
    rejectCode?: number;
    /** settleTab: whether it must log CapStepped. */
    capStepped?: boolean;
    /** anchorDRP: the DRP-1 root it anchors. */
    drpRoot?: string;
    /** exactPayment: it pays this agent's registry agentWallet (token id). */
    payeeAgent?: string;
    /** setAgentURI: the agent, URI and card hash it pins, and whether that badge is valid. */
    agentToken?: string;
    agentUri?: string;
    metadataHash?: string;
    badgeValid?: boolean;
  };
  /** Whether the run created it (false: reused from an earlier run and listed for completeness). */
  readonly reused?: boolean;
}

/**
 * The bundle label of a transaction: what it was, its energy and fee, and its CCDExplorer link,
 * within {@link MAX_LABEL} characters. The link is never cut; the description is shortened first.
 */
export function txLabel(m: Pick<TxMeasure, 'hash' | 'what' | 'energy' | 'feeMicroCcd' | 'feePayer'>): string {
  const tail = ` | ${m.energy} NRG, fee ${ccd(m.feeMicroCcd)} CCD paid by ${m.feePayer} | ${explorerTx(m.hash)}`;
  const room = MAX_LABEL - tail.length;
  const plain = printableText(m.what);
  const what = plain.length <= room ? plain : `${plain.slice(0, Math.max(0, room - 1))}…`;
  return `${what}${tail}`;
}

/**
 * `text` with each control or bidirectional character a bundle may not hold replaced by a space (an
 * error message with a newline would otherwise make the record one `verify demo` refuses).
 */
export function printableText(text: string): string {
  return text.replace(UNPRINTABLE, ' ');
}

/** Cuts `text`, made printable ({@link printableText}), to at most `max` characters (with an ellipsis). */
export function clip(text: string, max = MAX_LABEL): string {
  const plain = printableText(text);
  return plain.length <= max ? plain : `${plain.slice(0, max - 1)}…`;
}

export interface RunMeasurements {
  readonly calls: number;
  readonly lanes: number;
  readonly burstMs: number;
  readonly walletNonceBefore: bigint;
  readonly walletNonceAfter: bigint;
  /** Fees the sponsor paid for tab A's transactions, divided by its paid calls (microCCD). */
  readonly sponsorPerPaidCallMicroCcd: number;
  /** From the DefaultReported transaction's finalization to the first 403 owner_defaulted at seller 2. */
  readonly timeTo403Ms: number | null;
  /** From the end of the default tab's grace period to its first 403 past_due. */
  readonly pastDueAfterGraceMs: number | null;
}

/**
 * The start of a golden path's `run.label`: which run, what produced it ({@link originTag}: the web
 * page and `verify demo` show the label, so a local run must not read like a nightly), CI-flagged,
 * whether the gates ran the handshake's P1 checks, and tab B's handshake binding and MCP calls.
 * Short, so the headline measurements {@link runLabel} adds still fit the bundle's 256 characters
 * (the bundle's `network` says testnet).
 */
export function runPrefix(o: {
  readonly legs: readonly string[];
  readonly origin: RunOrigin;
  readonly p1: boolean;
  readonly tabB: { readonly binding: string; readonly mcpCalls: number } | null;
}): string {
  const run = o.legs.length === 0 ? 'CI golden path' : `CI golden path with optional legs ${o.legs.join(', ')}`;
  const p1 = o.p1 ? '; handshake P1 checks on' : '';
  const tabB = o.tabB === null ? '' : `; tab B: ${o.tabB.binding.toUpperCase()}, ${o.tabB.mcpCalls} MCP calls`;
  return `${run} (${originTag(o.origin)}; CI-flagged${p1}${tabB})`;
}

/** The run's headline measurements, for `run.label`. */
export function runLabel(prefix: string, m: RunMeasurements): string {
  const nonce = m.walletNonceBefore === m.walletNonceAfter ? 'CI_WALLET nonce unchanged' : `CI_WALLET nonce ${m.walletNonceBefore}->${m.walletNonceAfter}`;
  const parts = [
    prefix,
    `${m.calls} calls on ${m.lanes} lanes in ${(m.burstMs / 1000).toFixed(1)} s, ${nonce}`,
    `sponsor ${(m.sponsorPerPaidCallMicroCcd / 1e6).toFixed(6)} CCD per paid call`,
    // At seller 2 (the companion says so): the label leaves room for the run's origin.
    m.timeTo403Ms === null ? '403 owner_defaulted not measured' : `403 owner_defaulted ${(m.timeTo403Ms / 1000).toFixed(1)} s after DefaultReported`,
  ];
  return clip(parts.join('; '));
}

/** The evidence bundle of a run: CI-flagged unless `ci` is false (the hosted agents' evidence, src/hosted.ts). */
export function evidenceBundle(o: {
  readonly runId: string;
  readonly label: string;
  readonly ci?: boolean;
  readonly genesis: Uint8Array;
  readonly bureau: ContractAddress;
  readonly generatedAt: string;
  readonly transactions: readonly TxMeasure[];
  readonly lines: readonly { readonly lineId: bigint; readonly openTx: string }[];
  readonly tabs: readonly { readonly tabId: bigint; readonly openTx: string; readonly settlements: readonly string[] }[];
  readonly receipts: readonly ReceiptLog[];
}): EvidenceBundle {
  const seen = new Set<string>();
  return {
    format: EVIDENCE_FORMAT,
    network: 'testnet',
    genesis: toHex(o.genesis),
    bureau: formatContractAddress(o.bureau),
    generatedAt: o.generatedAt,
    run: { id: o.runId, label: clip(o.label), ci: o.ci ?? true },
    transactions: o.transactions
      .filter((t) => (seen.has(t.hash) ? false : (seen.add(t.hash), true)))
      .map((t) => ({
        hash: t.hash,
        kind: t.kind,
        label: txLabel(t),
        ...(t.expect === undefined ? {} : { expect: { ...t.expect } }),
      })),
    lines: o.lines.map((l) => ({ lineId: l.lineId.toString(), openTx: l.openTx })),
    tabs: o.tabs.map((t) => ({ tabId: t.tabId.toString(), openTx: t.openTx, settlements: [...t.settlements] })),
    receipts: [...o.receipts],
  };
}

/** What produced a run record: a GitHub Actions run (its URL and commit) or a local run (its commit). */
export type RunOrigin =
  | {
      readonly kind: 'github';
      readonly runUrl: string;
      /** `GITHUB_RUN_ID`, and `GITHUB_RUN_ATTEMPT` (1 when absent or malformed). */
      readonly runId: string;
      readonly attempt: number;
      readonly commit: string;
      readonly workflow: string | null;
      readonly event: string | null;
    }
  | { readonly kind: 'local'; readonly commit: string | null; readonly dirty: boolean };

const SHA = /^[0-9a-f]{40}$/;

/**
 * The origin of a run: GitHub Actions when `GITHUB_ACTIONS` is `true` and the run's URL can be built
 * from `GITHUB_SERVER_URL`, `GITHUB_REPOSITORY` and `GITHUB_RUN_ID` (with `GITHUB_RUN_ATTEMPT` when
 * above 1) and `GITHUB_SHA` is a commit; otherwise a local run at the commit `git` reports (null when
 * it cannot), dirty when the working tree has uncommitted changes to tracked files.
 */
export function runOrigin(env: NodeJS.ProcessEnv, git: () => { readonly commit: string; readonly dirty: boolean } | null): RunOrigin {
  const server = env.GITHUB_SERVER_URL ?? '';
  const repo = env.GITHUB_REPOSITORY ?? '';
  const id = env.GITHUB_RUN_ID ?? '';
  const sha = env.GITHUB_SHA ?? '';
  if (env.GITHUB_ACTIONS === 'true' && /^https:\/\/[^/\s]+$/.test(server) && /^[\w.-]+\/[\w.-]+$/.test(repo) && /^[0-9]+$/.test(id) && SHA.test(sha)) {
    const attempt = /^[1-9][0-9]{0,5}$/.test(env.GITHUB_RUN_ATTEMPT ?? '') ? Number(env.GITHUB_RUN_ATTEMPT) : 1;
    const runUrl = `${server}/${repo}/actions/runs/${id}${attempt === 1 ? '' : `/attempts/${attempt}`}`;
    return { kind: 'github', runUrl, runId: id, attempt, commit: sha, workflow: env.GITHUB_WORKFLOW ?? null, event: env.GITHUB_EVENT_NAME ?? null };
  }
  const local = git();
  return { kind: 'local', commit: local !== null && SHA.test(local.commit) ? local.commit : null, dirty: local?.dirty ?? false };
}

/**
 * The origin in a few words, for `run.label`: `GitHub run <id>` (with `attempt <n>` past the first),
 * or `local run at <short commit>` (`with edits` when tracked files had uncommitted changes).
 */
export function originTag(o: RunOrigin): string {
  if (o.kind === 'github') return `GitHub run ${o.runId}${o.attempt === 1 ? '' : ` attempt ${o.attempt}`}`;
  if (o.commit === null) return 'local run';
  return `local run at ${o.commit.slice(0, 7)}${o.dirty ? ' with edits' : ''}`;
}

/** The origin in one line of Markdown, for a record's companion. */
export function originText(o: RunOrigin): string {
  if (o.kind === 'github') {
    const what = [o.workflow, o.event].filter((x): x is string => x !== null && x !== '').join(', ');
    return `GitHub Actions run [${o.runUrl}](${o.runUrl})${what === '' ? '' : ` (${what})`} at commit \`${o.commit}\``;
  }
  if (o.commit === null) return 'a local run (its commit could not be read)';
  return `a local run at commit \`${o.commit}\`${o.dirty ? ', with uncommitted changes to tracked files' : ''}`;
}

/**
 * `YYYY-MM-DD-golden-path-HHMMSSZ`, or `YYYY-MM-DD-golden-path-extended-HHMMSSZ` for a run with
 * optional legs: the date leads the file name.
 */
export function runIdFor(at: Date, extended = false): string {
  const iso = at.toISOString();
  return `${iso.slice(0, 10)}-golden-path-${extended ? 'extended-' : ''}${iso.slice(11, 19).replace(/:/g, '')}Z`;
}

/** Shell-quotes one argument for a POSIX shell. */
export function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** A curl command line that sends exactly `req` again. */
export function curlOf(req: { readonly method: string; readonly url: string; readonly headers: Readonly<Record<string, string>>; readonly body: string | null }): string {
  const parts = ['curl', '-sS', '-i', '-X', req.method];
  for (const [k, v] of Object.entries(req.headers)) parts.push('-H', shellQuote(`${k}: ${v}`));
  if (req.body !== null) parts.push('--data-binary', shellQuote(req.body));
  parts.push(shellQuote(req.url));
  return parts.join(' ');
}
