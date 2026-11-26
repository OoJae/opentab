/**
 * The badge repair run's pure parts (notary-repair.ts): its command line, the hosted services it
 * talks to, the CI buyer's draft card, where a repaired card is kept and hosted, the checks of
 * Notary's 402 offer and of its answer, how the facilitator's answer to a placeholder-signed
 * payment reads, and the state a run keeps between its two phases. Nothing here reads the chain, a
 * key or the network; tests feed it values.
 *
 * Why a CI agent buys a repair: the golden path's buyer, agent 1307 (CI probe), was registered with
 * a placeholder `agent_uri` (`https://ci.opentab.invalid/...`) and no metadata hash, so its badge
 * cannot verify and a seller that refuses invalid badges (the handshake's P1 badge check) would
 * refuse it. The run buys the repair the way any owner would: it pays Notary 25 CCD by x402 exact
 * from the agent's own wallet (the payer must control the agent for the indexer to count the
 * repair), hosts the exact bytes Notary returns, and pins them with setAgentURI from the owner.
 *
 * Hosting: the web app serves committed CI cards (`GET /ci/cards/<name>.json`, from
 * e2e/testnet/cards), one file per run, never rewritten. That needs no new service and no storage
 * on Notary, at the cost of a deploy between buying the repair and pinning it: the run is two
 * phases with a pause between them.
 */
import { parseArgs } from 'node:util';
import { fromHex, TESTNET_CIS8004, toHex } from '@opentab/codec';
import { buildAgentCard, type BuiltCard, encodeSetAgentUriParams } from '@opentab/onboard';
import { type AgentView, evaluateBadge } from '@opentab/registry';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { ACCOUNTS, BUREAU, BUYER, CCD } from '../config.js';

export const USAGE =
  'usage: notary-repair.ts [--execute] [--new] [--indexer-wait <minutes>]   (without --execute: a dry run that sends nothing; --execute resumes a paused run)';

/** What the run repairs and with whom: the CI buyer, Notary, the payer and the price. */
export const REPAIR = {
  /** The CI buyer agent (CI probe), owner CI_OWNER, agentWallet CI_WALLET. */
  token: BUYER.token,
  /** Notary, the seller agent of the repair (docs/deployments/testnet.json). */
  notaryToken: 1495n,
  /** Notary's repair price (agents/notary REPAIR_PRICE_MICROCCD), paid by x402 exact. */
  priceMicroCcd: 25n * CCD,
  /** The payer: the agent's own wallet, so the indexer counts the repair as completed. */
  payer: 'CI_WALLET',
  /** The owner signs setAgentURI. */
  owner: 'CI_OWNER',
} as const;

/** The hosted services the run talks to (all https). */
export interface RepairEndpoints {
  readonly notary: string;
  /** Where the web app serves committed CI cards (`<base>/<name>.json`). */
  readonly cardBase: string;
  readonly indexer: string;
  /** The facilitator Notary settles with: the run reads `/supported` and asks `/verify` in the dry run. */
  readonly facilitator: string;
}

export const DEFAULT_ENDPOINTS: RepairEndpoints = {
  notary: 'https://notary.useopentab.com',
  cardBase: 'https://app.useopentab.com/ci/cards',
  indexer: 'https://index.useopentab.com',
  facilitator: 'https://pay.useopentab.com',
};

/** An https URL without credentials, query or fragment, with no trailing slash; null otherwise. */
export function httpsBase(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' || u.username !== '' || u.password !== '' || u.search !== '' || u.hash !== '') return null;
  return `${u.origin}${u.pathname.replace(/\/+$/, '')}`;
}

/** The endpoints, each overridable: NOTARY_URL, CI_CARD_BASE_URL, INDEXER_URL, FACILITATOR_URL. */
export function repairEndpoints(env: Readonly<Record<string, string | undefined>>): RepairEndpoints {
  const pick = (name: string, fallback: string): string => {
    const set = env[name];
    if (set === undefined || set.trim() === '') return fallback;
    const base = httpsBase(set.trim());
    if (base === null) throw new Error(`${name} must be an https URL without credentials, query or fragment`);
    return base;
  };
  return {
    notary: pick('NOTARY_URL', DEFAULT_ENDPOINTS.notary),
    cardBase: pick('CI_CARD_BASE_URL', DEFAULT_ENDPOINTS.cardBase),
    indexer: pick('INDEXER_URL', DEFAULT_ENDPOINTS.indexer),
    facilitator: pick('FACILITATOR_URL', DEFAULT_ENDPOINTS.facilitator),
  };
}

export interface RepairArgs {
  readonly execute: boolean;
  /** Start a new repair even when a run is paused or the badge is already valid (it buys another one). */
  readonly fresh: boolean;
  /** How long to wait for the indexer to count the repair, minutes. */
  readonly indexerWaitMin: number;
}

/** The parsed arguments, or null when they are not valid. */
export function parseRepairArgs(argv: readonly string[]): RepairArgs | null {
  let values: { execute?: boolean; new?: boolean; 'indexer-wait'?: string };
  try {
    ({ values } = parseArgs({
      args: [...argv],
      options: { execute: { type: 'boolean', default: false }, new: { type: 'boolean', default: false }, 'indexer-wait': { type: 'string' } },
      strict: true,
      allowPositionals: false,
    }));
  } catch {
    return null;
  }
  const wait = values['indexer-wait'] ?? '45';
  if (!/^[1-9][0-9]{0,2}$/.test(wait) || Number(wait) > 360) return null;
  return { execute: values.execute === true, fresh: values.new === true, indexerWaitMin: Number(wait) };
}

/** `YYYY-MM-DD-notary-repair-HHMMSSZ` (the web app lists it as a repair record). */
export function repairRunIdFor(at: Date): string {
  const iso = at.toISOString();
  return `${iso.slice(0, 10)}-notary-repair-${iso.slice(11, 19).replace(/:/g, '')}Z`;
}

export const REPAIR_RUN_ID = /^(\d{4}-\d{2}-\d{2})-notary-repair-(\d{6})Z$/;

/** The card's file name without `.json`: `agent-<token>-<YYYY-MM-DD>-<HHMMSS>Z` (apps/web server/ciCards.ts). */
export function cardNameFor(token: bigint, runId: string): string {
  const m = REPAIR_RUN_ID.exec(runId);
  if (m === null) throw new Error(`${runId} is not a repair run id`);
  return `agent-${token}-${m[1]}-${m[2]}Z`;
}

/** Where the repaired card is hosted: one URL per run, never rewritten. */
export function hostingUrl(endpoints: Pick<RepairEndpoints, 'cardBase'>, token: bigint, runId: string): string {
  return `${endpoints.cardBase}/${cardNameFor(token, runId)}.json`;
}

/** The card's file in the repository, relative to its root. */
export function cardFileFor(token: bigint, runId: string): string {
  return `e2e/testnet/cards/${cardNameFor(token, runId)}.json`;
}

/**
 * The CI buyer's card as its owner has it: the onboarding card of a buyer agent without a badge,
 * whose interface URL stays the reserved placeholder (the CI probe serves nothing). Its registered
 * `agent_uri` cannot be fetched, so the run sends this card inline and Notary repairs it: the badge
 * block and its registration are what it adds.
 */
export function draftCard(): BuiltCard {
  return buildAgentCard({
    name: 'opentab-ci-probe',
    description:
      'OpenTab CI probe agent on testnet (CI ONLY): the buyer of the nightly golden path. It is not a service; its interface URL is a reserved placeholder.',
    publicBaseUrl: 'https://ci.opentab.invalid',
    agentWallet: ACCOUNTS.CI_WALLET,
    skills: [],
    ccdTab: { role: 'buyer', bureau: BUREAU },
  });
}

export const sha256Hex = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex');

/** The CAIP-2 network of testnet, as x402 offers name it. */
export const TESTNET_NETWORK = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';

/** The fields of an x402 exact accept the run checks. */
export interface ExactAccept {
  readonly scheme: string;
  readonly network: string;
  readonly asset: string;
  readonly amount: string;
  readonly payTo: string;
  readonly extra: Readonly<Record<string, unknown>>;
}

/**
 * What is wrong with Notary's exact accept, or an empty list: CCD, exactly the repair price, paid to
 * Notary's registry agentWallet (`payTo`, `extra.sellerToken`), with the fee paid by a team sponsor
 * (`extra.feePayer`), so the indexer sees the payment as a sponsored transfer into Notary's wallet.
 */
export function offerProblems(a: ExactAccept, facts: { readonly notaryWallet: string | null; readonly sponsors: readonly string[] }): string[] {
  const out: string[] = [];
  if (a.scheme !== 'exact') out.push(`scheme ${a.scheme}, not exact`);
  if (a.network !== TESTNET_NETWORK) out.push(`network ${a.network}, not testnet`);
  if (a.asset !== 'CCD') out.push(`asset ${a.asset}, not CCD`);
  if (a.amount !== REPAIR.priceMicroCcd.toString()) out.push(`amount ${a.amount} microCCD, not ${REPAIR.priceMicroCcd}`);
  if (facts.notaryWallet === null) out.push(`agent ${REPAIR.notaryToken} has no registry agentWallet`);
  else if (a.payTo !== facts.notaryWallet) out.push(`payTo ${a.payTo} is not agent ${REPAIR.notaryToken}'s registry agentWallet ${facts.notaryWallet}`);
  if (a.extra['sellerToken'] !== REPAIR.notaryToken.toString()) out.push(`extra.sellerToken ${String(a.extra['sellerToken'])}, not ${REPAIR.notaryToken}`);
  const feePayer = a.extra['feePayer'];
  if (typeof feePayer !== 'string' || !facts.sponsors.includes(feePayer)) out.push(`extra.feePayer ${String(feePayer)} is not a team sponsor`);
  return out;
}

/**
 * The facilitator's answer to `/verify` of the real payment with a placeholder sender signature
 * (the dry run signs nothing). Every OpenTab policy rule and the official checks of sponsor,
 * expiry, recipient and amount run before the signature check, so `invalid_sender_signature` means
 * the payment would be accepted once the payer signs it; any other answer is a blocker.
 */
export function placeholderVerdict(r: { readonly isValid?: unknown; readonly invalidReason?: unknown; readonly invalidMessage?: unknown }): { readonly ready: boolean; readonly note: string } {
  if (r.isValid === true) return { ready: false, note: 'the facilitator accepted a payment signed with a placeholder: refusing to rely on it' };
  if (r.invalidReason === 'invalid_sender_signature') {
    return { ready: true, note: 'the facilitator ran every policy rule (payTo = the registry agentWallet of the sellerToken, our sponsor, CCD, energy cap, budgets) and stopped only at the placeholder signature' };
  }
  return { ready: false, note: `the facilitator refused the payment: ${String(r.invalidReason ?? 'no reason')}${typeof r.invalidMessage === 'string' ? ` (${r.invalidMessage.slice(0, 200)})` : ''}` };
}

const hex32 = z.string().regex(/^[0-9a-f]{64}$/);
const lintSummary = z.object({ pass: z.boolean(), failed: z.array(z.string().max(64)).max(64), warnings: z.array(z.string().max(64)).max(64) }).strict();

/** Notary's repair answer (agents/notary `RepairResult`): the fields the run reads and checks. */
export const repairAnswerSchema = z
  .object({
    token: z.string().regex(/^(0|[1-9][0-9]{0,19})$/),
    before: lintSummary.loose(),
    after: lintSummary.loose(),
    changes: z.object({ notes: z.array(z.string().max(500)).max(64), unfixable: z.array(z.string().max(500)).max(64) }).loose(),
    prose: z.string().max(32),
    explanationsBy: z.string().max(32),
    badgeSource: z.string().max(32),
    card: z.object({ sha256: hex32, size: z.number().int().min(1).max(65_536), utf8: z.string().max(65_536), base64: z.string().max(90_000) }).loose(),
    hosting: z.object({ agentUri: z.string().max(2048) }).loose(),
    setAgentUri: z
      .object({
        contract: z.string().max(64),
        receiveName: z.string().max(64),
        sender: z.string().max(64),
        amountMicroCcd: z.string().max(32),
        parameterHex: z.string().regex(/^([0-9a-f]{2})+$/).max(8192),
        source: z.string().max(16),
      })
      .loose(),
  })
  .loose();
export type RepairAnswer = z.infer<typeof repairAnswerSchema>;

/** The checked answer: the exact bytes to host and pin. */
export interface CheckedRepair {
  readonly bytes: Uint8Array;
  readonly sha256: string;
  readonly parameterHex: string;
}

/**
 * Re-checks Notary's answer instead of trusting it: the bytes hash to the stated SHA-256, they are
 * hosted where the run asked, setAgentURI is the owner's zero-amount call on CIS-8004 with exactly
 * the local encoding of (token, URI, hash), and the badge recomputes valid over those bytes for the
 * agent as it will be once pinned (owner and agentWallet from the chain). Throws on the first
 * problem.
 */
export function checkRepair(answer: RepairAnswer, facts: { readonly hostAt: string; readonly agent: AgentView }): CheckedRepair {
  const problem = (m: string): never => {
    throw new Error(`Notary's repair: ${m}`);
  };
  if (answer.token !== REPAIR.token.toString()) problem(`it is for agent ${answer.token}`);
  const bytes = Uint8Array.from(Buffer.from(answer.card.base64, 'base64'));
  if (Buffer.from(bytes).toString('base64') !== answer.card.base64) problem('card.base64 is not canonical base64');
  const sha = sha256Hex(bytes);
  if (sha !== answer.card.sha256) problem(`the bytes hash to ${sha}, not ${answer.card.sha256}`);
  if (bytes.length !== answer.card.size) problem(`the card is ${bytes.length} bytes, not ${answer.card.size}`);
  if (new TextDecoder('utf-8', { fatal: true }).decode(bytes) !== answer.card.utf8) problem('card.utf8 is not the bytes');
  if (answer.hosting.agentUri !== facts.hostAt) problem(`it is hosted at ${answer.hosting.agentUri}, not ${facts.hostAt}`);
  const s = answer.setAgentUri;
  if (s.contract !== `<${TESTNET_CIS8004.index},${TESTNET_CIS8004.subindex}>` || s.receiveName !== 'CIS-8004.setAgentURI') problem(`setAgentURI names ${s.receiveName} on ${s.contract}`);
  if (s.sender !== facts.agent.ownerAccount) problem(`setAgentURI is sent by ${s.sender}, not the owner ${facts.agent.ownerAccount}`);
  if (s.amountMicroCcd !== '0') problem(`setAgentURI attaches ${s.amountMicroCcd} microCCD`);
  const local = setAgentUriParameter(facts.hostAt, sha);
  if (s.parameterHex !== local) problem('the setAgentURI parameter is not the encoding of (token, URI, hash)');
  const verdict = evaluateBadge(REPAIR.token, { ...facts.agent, agentUri: facts.hostAt, metadataHash: sha }, { ok: true, uri: facts.hostAt, body: bytes });
  if (!verdict.badgeValid || !verdict.walletMatches) problem(`the badge does not recompute valid over the bytes: ${verdict.issues.join('; ')}`);
  return { bytes, sha256: sha, parameterHex: local };
}

/** The setAgentURI parameter for the CI buyer, `uri` and the card hash `sha` (lowercase hex). */
export function setAgentUriParameter(uri: string, sha: string): string {
  return toHex(encodeSetAgentUriParams({ tokenId: REPAIR.token, agentUri: uri, metadataHash: fromHex(sha, 32) }));
}

/**
 * The sender nonce and expiry (Unix seconds) of a signed exact payment's transaction, from the
 * payload the run kept before sending it; null when they cannot be read. A run that does not know
 * whether its payment executed pays again only once that transaction can no longer execute: its
 * nonce is unused and it has expired ({@link lostPaymentNext}).
 */
export function paymentNonceAndExpiry(payload: Readonly<Record<string, unknown>>): { readonly nonce: bigint; readonly expiry: bigint } | null {
  const tx = (payload['payload'] as { signedTransaction?: { header?: { nonce?: unknown; expiry?: unknown } } } | undefined)?.signedTransaction;
  const read = (v: unknown): bigint | null => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? BigInt(v) : typeof v === 'string' && /^[0-9]{1,20}$/.test(v) ? BigInt(v) : typeof v === 'bigint' ? v : null);
  const nonce = read(tx?.header?.nonce);
  const expiry = read(tx?.header?.expiry);
  return nonce === null || expiry === null ? null : { nonce, expiry };
}

/**
 * The transaction a `PAYMENT-RESPONSE` header names for a successful settlement (base64 JSON, x402
 * v2 SettleResponse); null when the header is absent, too large, unreadable or not a success.
 */
export function settledTransaction(header: string | null): string | null {
  if (header === null || header.length > 16_384) return null;
  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(header, 'base64').toString('utf8')) as unknown;
  } catch {
    return null;
  }
  const s = z.object({ success: z.literal(true), transaction: hex32 }).loose().safeParse(decoded);
  return s.success ? s.data.transaction : null;
}

/** The CIS-8004 setAgentURI the owner sends. */
export function setAgentUriUpdate(parameterHex: string) {
  return { sender: ACCOUNTS[REPAIR.owner], contract: TESTNET_CIS8004, receiveName: 'CIS-8004.setAgentURI', parameter: fromHex(parameterHex), amount: 0n } as const;
}

/** The indexer's `ours` counts of paid and completed Notary repairs. */
export interface RepairCounts {
  readonly paid: bigint;
  readonly done: bigint;
}

/** Reads `ours.notaryPaidRepairs` and `ours.notaryRepairs` from `/v1/metrics/summary`. */
export function repairCounts(summary: unknown): RepairCounts {
  const parsed = z.object({ ours: z.object({ notaryPaidRepairs: z.string().regex(/^[0-9]{1,20}$/), notaryRepairs: z.string().regex(/^[0-9]{1,20}$/) }).loose() }).loose().parse(summary);
  return { paid: BigInt(parsed.ours.notaryPaidRepairs), done: BigInt(parsed.ours.notaryRepairs) };
}

/** What the indexer says of an agent: its URI, its badge verdict and its URI changes. */
export const indexedAgentSchema = z
  .object({
    uri: z.string().max(8192).nullable(),
    badge: z.object({ valid: z.boolean(), source: z.string().max(16), checkedAt: z.string().max(64), reasons: z.array(z.string().max(500)).max(64) }).loose().nullable(),
    history: z.array(z.object({ kind: z.string().max(32), txHash: hex32, blockHeight: z.string().max(24) }).loose()).max(10_000),
  })
  .loose();
export type IndexedAgent = z.infer<typeof indexedAgentSchema>;

/**
 * Whether the indexer has counted this repair: its badge verdict for the agent is valid and was
 * made at or after the pin's block, its latest URI change is the pin, and both counts rose above
 * what they were before the run. Returns what is still missing (empty when counted).
 */
export function indexerMissing(o: { readonly agent: IndexedAgent; readonly counts: RepairCounts; readonly before: RepairCounts; readonly pinTx: string; readonly pinTimeMs: number; readonly hostAt: string }): string[] {
  const out: string[] = [];
  const pins = o.agent.history.filter((e) => e.kind === 'uriChanged');
  const latest = pins.reduce<(typeof pins)[number] | null>((m, e) => (m === null || BigInt(e.blockHeight) > BigInt(m.blockHeight) ? e : m), null);
  if (latest?.txHash !== o.pinTx) out.push('the indexer has not seen the setAgentURI yet');
  if (o.agent.uri !== o.hostAt) out.push(`the indexer names agent_uri ${o.agent.uri ?? 'none'}`);
  const b = o.agent.badge;
  if (b === null || Date.parse(b.checkedAt) < o.pinTimeMs) out.push('the indexer has not checked the badge since the pin');
  else if (!b.valid) out.push(`the indexer's ${b.source} badge check says not valid: ${b.reasons.join('; ')}`);
  if (o.counts.paid <= o.before.paid) out.push(`notaryPaidRepairs is ${o.counts.paid} (was ${o.before.paid})`);
  if (o.counts.done <= o.before.done) out.push(`notaryRepairs is ${o.counts.done} (was ${o.before.done})`);
  return out;
}

const address = z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{50}$/);
const decimal = z.string().regex(/^[0-9]{1,20}$/);

export const REPAIR_STATE_FORMAT = 'opentab-notary-repair-state/v1';

/** The most of Notary's answer a state keeps (its schema bounds the answer well below this). */
const MAX_ANSWER_CHARS = 1_048_576;

/**
 * What a run keeps between its phases, outside the repository (`<GP_STATE_DIR>/notary-repair/`):
 * public values only. The payment is written before it is sent, with the signed payload that names
 * it, so a run that stops after paying can ask the facilitator for the settlement (a settled
 * payment presented again answers with its transaction). Notary's answer (`answer`, its body as
 * sent) is written as soon as it is read, before it is checked: a run that fails after that resumes
 * from the kept answer, because Notary delivers one repair per payment.
 */
export const repairStateSchema = z
  .object({
    format: z.literal(REPAIR_STATE_FORMAT),
    runId: z.string().regex(REPAIR_RUN_ID),
    startedAt: z.string().max(64),
    token: decimal,
    hostAt: z.string().max(2048),
    cardFile: z.string().max(256),
    countsBefore: z.object({ paid: decimal, done: decimal }).strict(),
    lint: z.object({ registered: lintSummary.loose().nullable(), draft: lintSummary.loose().nullable() }).strict(),
    payment: z
      .object({ paymentId: z.string().max(128), payload: z.record(z.string(), z.unknown()), requirements: z.record(z.string(), z.unknown()), txHash: hex32.nullable() })
      .strict()
      .nullable(),
    answer: z.string().max(MAX_ANSWER_CHARS).nullable().default(null),
    repair: z
      .object({
        sha256: hex32,
        size: z.number().int(),
        parameterHex: z.string().regex(/^([0-9a-f]{2})+$/).max(8192),
        before: lintSummary.loose(),
        after: lintSummary.loose(),
        notes: z.array(z.string().max(500)).max(64),
        unfixable: z.array(z.string().max(500)).max(64),
        prose: z.string().max(32),
        explanationsBy: z.string().max(32),
        badgeSource: z.string().max(32),
        paramSource: z.string().max(16),
        sender: address,
      })
      .strict()
      .nullable(),
    setAgentUri: z.object({ txHash: hex32 }).strict().nullable(),
    done: z.boolean(),
  })
  .strict();
export type RepairState = z.infer<typeof repairStateSchema>;

/** The phase a state is in: buying the repair, waiting for the card to be hosted, pinning, or finished. */
export function phaseOf(s: RepairState): 'repair' | 'host' | 'pin' | 'done' {
  if (s.done) return 'done';
  if (s.repair === null) return 'repair';
  if (s.setAgentUri === null) return 'host';
  return 'pin';
}

/**
 * What a run in the repair phase does next, from its state alone. A payment known to have settled
 * is never paid again: with Notary's answer kept, the run checks that answer and keeps the card;
 * without it (lost in transit, or the run stopped while reading it), the run stops, and only
 * `--new` buys another repair. A payment whose outcome is unknown is settled first
 * ({@link lostPaymentNext}); only one that can no longer execute leads back to `pay`.
 */
export type RepairNext =
  | { readonly kind: 'pay' }
  | { readonly kind: 'settle' }
  | { readonly kind: 'keep'; readonly txHash: string; readonly answer: string }
  | { readonly kind: 'stop'; readonly reason: string }
  | { readonly kind: 'repaired' };

export function repairNext(s: RepairState): RepairNext {
  if (s.done || s.repair !== null) return { kind: 'repaired' };
  const p = s.payment;
  if (p === null) {
    return s.answer === null ? { kind: 'pay' } : { kind: 'stop', reason: "the run keeps an answer from Notary but no payment: it will not pay again; check CI_WALLET on the explorer, then --new" };
  }
  if (p.txHash === null) return { kind: 'settle' };
  if (s.answer !== null) return { kind: 'keep', txHash: p.txHash, answer: s.answer };
  return {
    kind: 'stop',
    reason: `the payment ${p.txHash} settled, but Notary's answer to it was not kept: Notary delivers one repair per payment, so the run will not pay again; --new buys another repair (another ${REPAIR.priceMicroCcd / CCD} CCD)`,
  };
}

/** What to do about a payment the run sent without learning its outcome. */
export type LostPaymentNext = { readonly kind: 'settled'; readonly txHash: string } | { readonly kind: 'repay' } | { readonly kind: 'stop'; readonly reason: string };

/**
 * Decides a payment whose outcome the run did not learn: settled when the facilitator names its
 * transaction (`recovered`); otherwise paid again only when no answer from Notary was kept, the
 * transaction's nonce is still unused and it has expired, so it can never execute. Anything else
 * stops the run without paying.
 */
export function lostPaymentNext(o: {
  readonly recovered: string | null;
  readonly answerKept: boolean;
  readonly sent: { readonly nonce: bigint; readonly expiry: bigint } | null;
  readonly nextNonce: bigint;
  readonly nowSec: bigint;
}): LostPaymentNext {
  if (o.recovered !== null) return { kind: 'settled', txHash: o.recovered };
  const stop = (reason: string): LostPaymentNext => ({ kind: 'stop', reason });
  if (o.answerKept) return stop('Notary answered the earlier payment, but the facilitator names no settlement for it: check CI_WALLET on the explorer; the run will not pay again (--new buys another repair)');
  if (o.sent === null) return stop('the earlier payment names no readable nonce and expiry: check CI_WALLET on the explorer, then --new');
  if (o.nextNonce > o.sent.nonce) return stop(`CI_WALLET's nonce ${o.sent.nonce} was used since the earlier payment: check its transactions on the explorer, then --new`);
  if (o.sent.expiry >= o.nowSec) return stop(`the earlier payment can execute until ${new Date(Number(o.sent.expiry) * 1000).toISOString()}: run again after that`);
  return { kind: 'repay' };
}

/** An empty state for a new run. */
export function newRepairState(o: { readonly runId: string; readonly startedAt: Date; readonly hostAt: string; readonly countsBefore: RepairCounts }): RepairState {
  return {
    format: REPAIR_STATE_FORMAT,
    runId: o.runId,
    startedAt: o.startedAt.toISOString(),
    token: REPAIR.token.toString(),
    hostAt: o.hostAt,
    cardFile: cardFileFor(REPAIR.token, o.runId),
    countsBefore: { paid: o.countsBefore.paid.toString(), done: o.countsBefore.done.toString() },
    lint: { registered: null, draft: null },
    payment: null,
    answer: null,
    repair: null,
    setAgentUri: null,
    done: false,
  };
}

/** Where a run's state is kept once `--new` starts another: `agent-<token>-<runId>.json` beside the current one. */
export function archivedStateName(token: bigint, runId: string): string {
  return `agent-${token}-${runId}.json`;
}
