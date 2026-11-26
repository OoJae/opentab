/**
 * The badge repair run on testnet (notary-repair.ts; the pure parts are plan.ts): the CI buyer,
 * agent 1307, buys a repair of its card from the hosted Notary by x402 exact, hosts the exact bytes
 * through the web app, pins them with setAgentURI and checks that the badge is valid everywhere it
 * is checked. Everything is CI-labelled and every account a team CI account (docs/provenance.md).
 *
 * Two phases, with a pause between them (exit code 3):
 *
 * 1. **repair**: the free lint (registered card and the owner's draft), Notary's 402 offer checked
 *    (CCD, 25 CCD, payTo = Notary's registry agentWallet, a team sponsor pays the fee), the payment
 *    from CI_WALLET, Notary's answer re-checked (bytes, hash, hosting URL, setAgentURI parameter,
 *    badge over the bytes), the payment checked on chain, and the bytes written to
 *    e2e/testnet/cards with the CI record's `buyerCard`. The run then pauses: the card is served by
 *    the web app only once it is committed and the web app deployed.
 * 2. **pin** (`--execute` again resumes): the hosted URL must serve the exact bytes; setAgentURI
 *    from CI_OWNER; the badge recomputes valid locally, the hosted check-badge answers
 *    `badge_valid: true`, and the indexer counts the completed repair (`notaryRepairs`). Then the
 *    complete record is written and `opentab verify demo` must pass on it.
 *
 * The record (`e2e/runs/<date>-notary-repair-<time>Z.json` and `.md`) is kept by contract-ops'
 * journal: the partial record is rewritten when a transaction goes out and when the run pauses or
 * fails, so no hash is lost. setAgentURI is noted after it is signed and before it is sent. The
 * payment is sent by the facilitator, so its hash is known only from the answer: the signed payment
 * is written to the run's state (outside the repository) before it is sent, and a run that lost the
 * answer asks the facilitator, which answers a settled payment presented again with its transaction.
 * Notary's answer is written there too, as soon as it is read and before it is checked, so a resumed
 * run never pays twice for one repair: it goes on from the kept answer, or stops when a settled
 * payment's answer was not kept (plan.ts `repairNext`; only `--new` buys another repair).
 *
 * The dry run reads only: the chain, the free lint, Notary's 402 offer, the facilitator's
 * `/supported` and its `/verify` of the real payment with a placeholder sender signature (which
 * shows every policy rule passing up to the signature), balances, the key files' existence (never
 * opened), a dry run of setAgentURI, the indexer's counts and the hosted check-badge.
 */
import { existsSync, promises as fsp } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ConcordiumGRPCNodeClient } from '@concordium/web-sdk/nodejs';
import { type ExactPayment, ExactPayer, exactOffer } from '@opentab/client';
import { testnetGenesis } from '@opentab/codec';
import { type AccountTxSigner, KeyFileAccountSigner } from '@opentab/keyd';
import { GrpcOnboardChain, KeyFileOwnerSigner, submitUpdate } from '@opentab/onboard';
import { agentBadge, type AgentView, fetchAgentCard, recomputeBadge, RegistryReader } from '@opentab/registry';
import { GrpcVerifyChain, hostedCheckBadge, renderReport, TESTNET_ANCHOR_ACCOUNT, verifyDemo } from '@useopentab/cli';
import type { EvidenceBundle } from '@useopentab/cli/bundle';
import { z } from 'zod';
import { Chain, type TxFacts } from '../chain.js';
import type { DryRunResult } from '../cli.js';
import { ACCOUNTS, BUREAU, CCD, defaultPaths, keyFileOf, type Paths } from '../config.js';
import { noting, RunJournal } from '../contractOps/journal.js';
import { type PartialRun, recordFiles, type SentTx } from '../contractOps/record.js';
import { ccd, explorerTx, type TxMeasure } from '../evidence.js';
import { ExpectationError, expectEqual, expectThat, log, step, stepName, until } from '../expect.js';
import { assertTestnetGenesis, testnetNode } from '../grpc.js';
import { readCiRecord, writeCiRecord } from '../record.js';
import {
  type CheckedRepair,
  checkRepair,
  draftCard,
  type ExactAccept,
  archivedStateName,
  hostingUrl,
  type IndexedAgent,
  indexedAgentSchema,
  indexerMissing,
  lostPaymentNext,
  newRepairState,
  offerProblems,
  paymentNonceAndExpiry,
  phaseOf,
  placeholderVerdict,
  REPAIR,
  repairAnswerSchema,
  type RepairArgs,
  type RepairCounts,
  repairCounts,
  type RepairEndpoints,
  repairEndpoints,
  repairNext,
  repairRunIdFor,
  type RepairState,
  repairStateSchema,
  setAgentUriParameter,
  setAgentUriUpdate,
  settledTransaction,
  sha256Hex,
  TESTNET_NETWORK,
} from './plan.js';
import { type RepairChecks, repairBundle, repairMarkdown } from './record.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const RUNS_DIR = path.join(REPO_ROOT, 'e2e', 'runs');
const RECORD_FILE = path.join(REPO_ROOT, 'docs', 'deployments', 'testnet-ci.json');
/** The facilitator's sponsors the indexer counts (docs/provenance.md `SPONSOR*`). */
const TEAM_SPONSORS = [ACCOUNTS.SPONSOR, ACCOUNTS.SPONSOR2] as const;
/** What each sender needs, with room: the 25 CCD payment (its fee is sponsored), and setAgentURI's fee. */
const MIN_BALANCE = { CI_WALLET: REPAIR.priceMicroCcd + 5n * CCD, CI_OWNER: 20n * CCD } as const;
/** Exit code of a run that paused until the card is hosted. */
export const PAUSED_EXIT = 3;

/** The run paused on purpose; `--execute` again resumes it. */
export class PausedError extends Error {
  override readonly name = 'PausedError';
}

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Writes `text` through a temporary file in the same directory, so a reader never sees half of it. */
async function writeAtomically(file: string, text: string | Uint8Array): Promise<void> {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.tmp`);
  await fsp.writeFile(tmp, text);
  await fsp.rename(tmp, file);
}

interface Ctx {
  readonly grpc: ConcordiumGRPCNodeClient;
  readonly chain: Chain;
  readonly reader: RegistryReader;
  readonly onboard: GrpcOnboardChain;
  readonly env: NodeJS.ProcessEnv;
  readonly paths: Paths;
  readonly endpoints: RepairEndpoints;
  readonly fetch: typeof fetch;
}

function context(env: NodeJS.ProcessEnv): Ctx {
  const grpc = testnetNode({ onRetry: (attempt, e) => log('node retry', { attempt, error: errorText(e) }) });
  const reader = new RegistryReader(grpc);
  return { grpc, chain: new Chain(grpc), reader, onboard: new GrpcOnboardChain(grpc, reader), env, paths: defaultPaths(env), endpoints: repairEndpoints(env), fetch };
}

/** The run's state file, outside the repository. */
const stateFile = (paths: Paths): string => path.join(paths.stateDir, 'notary-repair', `agent-${REPAIR.token}.json`);

async function readState(paths: Paths): Promise<RepairState | null> {
  let text: string;
  try {
    text = await fsp.readFile(stateFile(paths), 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
  return repairStateSchema.parse(JSON.parse(text));
}

async function saveState(paths: Paths, s: RepairState): Promise<void> {
  await writeAtomically(stateFile(paths), `${JSON.stringify(repairStateSchema.parse(s), null, 2)}\n`);
}

// ---------------------------------------------------------------------------------------------
// Hosted services, read-only

async function getJson(ctx: Ctx, url: string, timeoutMs = 30_000): Promise<unknown> {
  const res = await ctx.fetch(url, { headers: { accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`GET ${url} answered ${res.status}`);
  return (await res.json()) as unknown;
}

async function postJson(ctx: Ctx, url: string, body: unknown, headers: Record<string, string> = {}, timeoutMs = 60_000): Promise<Response> {
  return ctx.fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json', ...headers },
    body: JSON.stringify(body),
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs),
  });
}

const lintAnswer = z.object({ pass: z.boolean(), failed: z.array(z.string().max(64)).max(64), warnings: z.array(z.string().max(64)).max(64) }).loose();

/** Notary's free lint of the registered card and of the draft sent inline (pass, failed, warnings). */
async function freeLint(ctx: Ctx): Promise<RepairState['lint']> {
  const one = async (body: unknown) => {
    const res = await postJson(ctx, `${ctx.endpoints.notary}/v1/lint`, body);
    if (!res.ok) throw new Error(`Notary's free lint answered ${res.status}`);
    const l = lintAnswer.parse(await res.json());
    return { pass: l.pass, failed: l.failed, warnings: l.warnings };
  };
  return { registered: await one({ token: REPAIR.token.toString() }), draft: await one({ token: REPAIR.token.toString(), card: draftCard().card }) };
}

/** The repair request: the owner's draft card inline, hosted where the run will serve it. */
const repairBody = (hostAt: string) => ({ token: REPAIR.token.toString(), card: draftCard().card, hostAt });

/**
 * Notary's 402 for the repair, with its exact accept checked against the chain. `offer` carries
 * only that accept: the x402 client chooses among every accept it is given, so the one it pays is
 * the one checked here.
 */
async function repairOffer(ctx: Ctx, hostAt: string, notaryWallet: string | null) {
  const res = await postJson(ctx, `${ctx.endpoints.notary}/v1/repair`, repairBody(hostAt));
  await res.body?.cancel().catch(() => undefined);
  const header = res.headers.get('PAYMENT-REQUIRED');
  if (res.status !== 402 || header === null) throw new Error(`an unpaid repair answered ${res.status}${header === null ? ' without PAYMENT-REQUIRED' : ''}, not 402`);
  const offered = exactOffer(header, TESTNET_NETWORK);
  const first = offered?.accepts[0];
  if (offered === null || first === undefined) throw new Error('Notary offers no x402 exact payment on testnet');
  const accept = first as unknown as ExactAccept;
  return { offer: { ...offered, accepts: [first] }, accept, problems: offerProblems(accept, { notaryWallet, sponsors: TEAM_SPONSORS }) };
}

async function indexerCounts(ctx: Ctx): Promise<RepairCounts> {
  return repairCounts(await getJson(ctx, `${ctx.endpoints.indexer}/v1/metrics/summary`));
}

async function indexedAgent(ctx: Ctx): Promise<IndexedAgent> {
  return indexedAgentSchema.parse(await getJson(ctx, `${ctx.endpoints.indexer}/v1/agents/${REPAIR.token}`));
}

/** A signer that never signs: the dry run's payment carries a placeholder sender signature. */
function placeholderWallet(address: string): AccountTxSigner {
  return {
    address,
    signAsSender: async () => ({ 0: { 0: '00'.repeat(64) } }),
    signAsSponsor: async () => {
      throw new Error('the dry run signs nothing');
    },
  };
}

function payerFor(ctx: Ctx, wallet: AccountTxSigner): ExactPayer {
  return new ExactPayer({ wallet, network: TESTNET_NETWORK, nextNonce: (a) => ctx.chain.nextNonce(a), maxAmount: REPAIR.priceMicroCcd });
}

/** The facilitator's `/verify` of a payment (read-only: it reserves and sends nothing). */
async function facilitatorVerify(ctx: Ctx, payload: unknown, requirements: unknown): Promise<{ isValid?: unknown; invalidReason?: unknown; invalidMessage?: unknown; extra?: unknown }> {
  const res = await postJson(ctx, `${ctx.endpoints.facilitator}/verify`, { x402Version: 2, paymentPayload: payload, paymentRequirements: requirements });
  if (!res.ok) throw new Error(`the facilitator's /verify answered ${res.status}`);
  return (await res.json()) as { isValid?: unknown; invalidReason?: unknown; invalidMessage?: unknown; extra?: unknown };
}

/** The hash a settled payment names, asked of the facilitator (a settled payment presented again answers with it). */
async function recoverPaymentHash(ctx: Ctx, payment: NonNullable<RepairState['payment']>): Promise<string | null> {
  try {
    const r = await facilitatorVerify(ctx, payment.payload, payment.requirements);
    const extra = z.object({ settled: z.literal(true), transaction: z.string().regex(/^[0-9a-f]{64}$/) }).loose().safeParse(r.extra);
    return r.isValid === true && extra.success ? extra.data.transaction : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------------------------
// Survey: everything a run depends on, read-only

interface Survey {
  readonly agent: AgentView;
  readonly notaryWallet: string | null;
  readonly badgeValid: boolean;
  readonly counts: RepairCounts;
}

async function survey(ctx: Ctx): Promise<Survey> {
  const agent = await ctx.reader.agentOf(REPAIR.token);
  expectThat(agent !== null && agent.status === 'Active', `agent ${REPAIR.token} is not Active`);
  expectEqual(agent.ownerAccount, ACCOUNTS[REPAIR.owner], `agent ${REPAIR.token}'s owner`);
  expectEqual(agent.agentWallet, ACCOUNTS[REPAIR.payer], `agent ${REPAIR.token}'s agentWallet (the payer must control the agent)`);
  const notary = await ctx.reader.agentOf(REPAIR.notaryToken);
  expectThat(notary !== null && notary.status === 'Active', `Notary (agent ${REPAIR.notaryToken}) is not Active`);
  const verdict = await recomputeBadge(ctx.reader, REPAIR.token);
  return { agent, notaryWallet: notary.agentWallet, badgeValid: verdict.badgeValid && verdict.walletMatches, counts: await indexerCounts(ctx) };
}

export async function dryRunNotaryRepair(env: NodeJS.ProcessEnv): Promise<DryRunResult> {
  const ctx = context(env);
  log('notary repair dry run (sends nothing)', { agent: REPAIR.token.toString(), notary: ctx.endpoints.notary, labelled: 'CI' });
  step('dry run');
  if (env.GITHUB_ACTIONS === 'true') return { ready: false, notes: ['notary-repair runs locally only: CI holds no owner key'] };
  const blockers: string[] = [];
  const notes: string[] = [];
  await assertTestnetGenesis(ctx.grpc);
  const s = await survey(ctx);
  const state = await readState(ctx.paths);
  const phase = state === null ? null : phaseOf(state);
  if (state !== null && phase !== 'done') {
    const next = repairNext(state);
    if (next.kind === 'stop') blockers.push(`the paused run ${state.runId} would stop without paying: ${next.reason}`);
    else notes.push(`a run is paused in phase ${phase} (${state.runId}): --execute resumes it${next.kind === 'keep' ? ` from the answer Notary gave for the settled payment ${next.txHash}` : next.kind === 'settle' ? ', after settling the payment it sent without learning the outcome' : ''}`);
  }
  notes.push(`agent ${REPAIR.token}: owner ${REPAIR.owner}, agentWallet ${REPAIR.payer}, agent_uri ${s.agent.agentUri ?? 'none'}, metadata_hash ${s.agent.metadataHash ?? 'none'}; badge ${s.badgeValid ? 'valid' : 'not valid'} (local recomputation)`);
  if (s.badgeValid && (state === null || phase === 'done')) blockers.push(`agent ${REPAIR.token}'s badge is already valid: --execute would refuse (--new buys another repair)`);

  const hostAt = state !== null && phase !== 'done' ? state.hostAt : hostingUrl(ctx.endpoints, REPAIR.token, repairRunIdFor(new Date()));
  const draft = draftCard();
  notes.push(`draft card ${draft.sha256} (${draft.bytes.length} bytes) sent inline; the repaired card would be hosted at ${hostAt}`);
  const lint = await freeLint(ctx);
  notes.push(`free lint: registered card ${lint.registered?.pass ? 'passes' : `fails ${lint.registered?.failed.join(', ')}`}; draft ${lint.draft?.pass ? 'passes' : `fails ${lint.draft?.failed.join(', ')}`}`);

  const { offer, accept, problems } = await repairOffer(ctx, hostAt, s.notaryWallet);
  if (problems.length > 0) blockers.push(`Notary's offer: ${problems.join('; ')}`);
  else notes.push(`Notary's offer: ${ccd(BigInt(accept.amount))} CCD exact, payTo ${accept.payTo} = agent ${REPAIR.notaryToken}'s registry agentWallet, fee paid by ${String(accept.extra['feePayer'])}`);

  const supported = z.object({ kinds: z.array(z.object({ scheme: z.string(), network: z.string(), extra: z.record(z.string(), z.unknown()) }).loose()) }).loose().parse(await getJson(ctx, `${ctx.endpoints.facilitator}/supported`));
  const exact = supported.kinds.find((k) => k.scheme === 'exact' && k.network === TESTNET_NETWORK);
  if (exact === undefined || exact.extra['feePayer'] !== accept.extra['feePayer']) blockers.push(`the facilitator at ${ctx.endpoints.facilitator} does not sponsor exact payments for the offer's fee payer`);
  // The real payment, with a placeholder where the payer's signature goes: /verify runs every rule.
  const placeholder: ExactPayment = await payerFor(ctx, placeholderWallet(ACCOUNTS[REPAIR.payer])).pay(offer);
  const verdict = placeholderVerdict(await facilitatorVerify(ctx, placeholder.payload, placeholder.requirements));
  (verdict.ready ? notes : blockers).push(`facilitator /verify of the payment with a placeholder signature: ${verdict.note}`);

  for (const name of [REPAIR.payer, REPAIR.owner] as const) {
    const balance = await ctx.chain.balance(ACCOUNTS[name]);
    const need = MIN_BALANCE[name];
    (balance >= need ? notes : blockers).push(`${name} holds ${ccd(balance)} CCD (needs at least ${ccd(need)})`);
    const file = keyFileOf(name, env, ctx.paths.keysDir);
    if (!existsSync(file)) blockers.push(`no key file for ${name} at ${file}`);
  }
  const sponsor = String(accept.extra['feePayer']);
  notes.push(`the fee payer ${sponsor} holds ${ccd(await ctx.chain.balance(sponsor))} CCD`);
  const dry = await ctx.onboard.dryRun(setAgentUriUpdate(setAgentUriParameter(hostAt, draft.sha256)));
  if (!dry.ok) blockers.push(`setAgentURI dry run as ${REPAIR.owner} was rejected: ${dry.reason}`);
  else notes.push(`setAgentURI dry run as ${REPAIR.owner} succeeds (${dry.usedEnergy} NRG, with the draft's hash in place of the repaired card's)`);
  notes.push(`indexer (ours): notaryPaidRepairs ${s.counts.paid}, notaryRepairs ${s.counts.done}`);
  try {
    const hosted = await hostedCheckBadge(ctx.fetch, REPAIR.token);
    notes.push(`hosted check-badge for ${agentBadge(REPAIR.token)}: badge_valid ${hosted.badgeValid}`);
  } catch (e) {
    notes.push(`hosted check-badge did not answer: ${errorText(e)}`);
  }
  return { ready: blockers.length === 0, notes: [...blockers.map((b) => `BLOCKER ${b}`), ...notes] };
}

// ---------------------------------------------------------------------------------------------
// Execute

/** A written record: the bundle and its two files. */
interface RepairRecord {
  readonly bundle: EvidenceBundle;
  readonly bundleFile: string;
  readonly summaryFile: string;
}

export interface RepairRunResult {
  readonly runId: string;
  readonly bundleFile: string;
  readonly summaryFile: string;
}

function measure(txs: TxMeasure[], facts: TxFacts, kind: TxMeasure['kind'], what: string, expect: TxMeasure['expect']): void {
  const payer = (Object.entries(ACCOUNTS) as [string, string][]).find(([, a]) => a === (facts.sponsor ?? facts.sender))?.[0] ?? facts.sponsor ?? facts.sender;
  txs.push({ hash: facts.hash, kind, what, energy: facts.energy, feeMicroCcd: facts.costMicroCcd, feePayer: payer, ...(expect === undefined ? {} : { expect }) });
  log('tx', { kind, what, hash: facts.hash, explorer: explorerTx(facts.hash), energy: facts.energy, fee: ccd(facts.costMicroCcd), payer });
}

const paymentWhat = `x402 exact payment for Notary's repair of agent ${REPAIR.token}: ${ccd(REPAIR.priceMicroCcd)} CCD from ${REPAIR.payer} to Notary's registry agentWallet (agent ${REPAIR.notaryToken}), sponsored`;

/** Checks the payment on chain and measures it for the record. */
async function measurePayment(ctx: Ctx, txs: TxMeasure[], hash: string): Promise<void> {
  const facts = await ctx.chain.tx(hash, 180_000);
  expectThat(facts.ok, `the payment ${hash} failed on chain`);
  expectThat(facts.accountTransfer !== null, `the payment ${hash} is not a CCD transfer`);
  expectEqual(facts.sender, ACCOUNTS[REPAIR.payer], 'payment sender');
  expectThat(facts.sponsor !== null && (TEAM_SPONSORS as readonly string[]).includes(facts.sponsor), `the payment is sponsored by ${facts.sponsor ?? 'nobody'}, not a team sponsor`);
  expectEqual(facts.accountTransfer.amount, REPAIR.priceMicroCcd, 'payment amount');
  const notary = await ctx.reader.agentOf(REPAIR.notaryToken, { blockHash: facts.parentBlock });
  expectEqual(facts.accountTransfer.to, notary?.agentWallet ?? null, `payment recipient (agent ${REPAIR.notaryToken}'s registry agentWallet at the block before)`);
  measure(txs, facts, 'exactPayment', paymentWhat, { sender: ACCOUNTS[REPAIR.payer], amountMicroCcd: REPAIR.priceMicroCcd.toString(), payeeAgent: REPAIR.notaryToken.toString() });
}

/** Checks the setAgentURI on chain and measures it for the record. */
async function measurePin(ctx: Ctx, txs: TxMeasure[], hash: string, state: RepairState): Promise<TxFacts> {
  const r = state.repair;
  expectThat(r !== null, 'the run has no repair to pin');
  const facts = await ctx.chain.tx(hash, 180_000);
  expectThat(facts.ok, `setAgentURI ${hash} failed on chain`);
  expectEqual(facts.sender, ACCOUNTS[REPAIR.owner], 'setAgentURI sender');
  const agent = await ctx.reader.agentOf(REPAIR.token, { blockHash: facts.blockHash });
  expectEqual(agent?.agentUri ?? null, state.hostAt, `agent ${REPAIR.token}'s agent_uri after setAgentURI`);
  expectEqual(agent?.metadataHash ?? null, r.sha256, `agent ${REPAIR.token}'s metadata_hash after setAgentURI`);
  measure(txs, facts, 'setAgentURI', `setAgentURI of agent ${REPAIR.token} by ${REPAIR.owner}: the repaired card, hosted by the web app`, {
    sender: ACCOUNTS[REPAIR.owner],
    agentToken: REPAIR.token.toString(),
    agentUri: state.hostAt,
    metadataHash: r.sha256,
    badgeValid: true,
  });
  return facts;
}

/**
 * Phase 1: buy the repair, then check and keep it ({@link keepRepair}). What a resumed run needs is
 * saved as soon as it is known: the signed payment before it is sent, its settlement hash from
 * `PAYMENT-RESPONSE`, and Notary's answer as soon as it is read, before any check or node read that
 * could fail. A run that fails after the payment settled therefore never comes back here
 * ({@link repairNext}).
 */
async function buyRepair(ctx: Ctx, state: RepairState, s: Survey, journal: RunJournal<RepairRecord>, txs: TxMeasure[]): Promise<void> {
  step('lint (free)');
  state.lint = await freeLint(ctx);
  log('lint', { registered: state.lint.registered, draft: state.lint.draft });
  await saveState(ctx.paths, state);

  step('repair: offer');
  const { offer, accept, problems } = await repairOffer(ctx, state.hostAt, s.notaryWallet);
  expectThat(problems.length === 0, `Notary's offer: ${problems.join('; ')}`);

  step('repair: pay');
  const wallet = await KeyFileAccountSigner.fromFile(keyFileOf(REPAIR.payer, ctx.env, ctx.paths.keysDir));
  let res: Response;
  try {
    expectEqual(wallet.address, ACCOUNTS[REPAIR.payer], `the key file of ${REPAIR.payer}`);
    const payment = await payerFor(ctx, wallet).pay(offer);
    // The signed payment pays exactly the accept that was checked.
    const signed = payment.requirements as unknown as ExactAccept;
    const drift = offerProblems(signed, { notaryWallet: s.notaryWallet, sponsors: TEAM_SPONSORS });
    expectThat(drift.length === 0 && signed.payTo === accept.payTo && signed.amount === accept.amount, `the signed payment is not the checked offer: ${drift.join('; ') || 'payTo or amount changed'}`);
    // Kept before it is sent: a run that loses the answer asks the facilitator for its transaction.
    state.payment = { paymentId: payment.paymentId, payload: payment.payload as unknown as Record<string, unknown>, requirements: payment.requirements as unknown as Record<string, unknown>, txHash: null };
    await saveState(ctx.paths, state);
    log('paying', { paymentId: payment.paymentId, amount: ccd(REPAIR.priceMicroCcd), payTo: payment.requirements.payTo });
    res = await postJson(ctx, `${ctx.endpoints.notary}/v1/repair`, repairBody(state.hostAt), { 'PAYMENT-SIGNATURE': payment.header }, 300_000);
  } finally {
    wallet.destroy();
  }
  const txHash = settledTransaction(res.headers.get('PAYMENT-RESPONSE'));
  if (txHash !== null && state.payment !== null) {
    state.payment = { ...state.payment, txHash };
    await saveState(ctx.paths, state);
    await journal.note({ hash: txHash, kind: 'exactPayment', sender: REPAIR.payer, what: paymentWhat });
  }
  const text = await res.text();
  // Kept before it is checked: Notary delivers one repair per payment, so this is the only copy.
  if (res.status === 200) {
    state.answer = text;
    await saveState(ctx.paths, state);
  }
  // Notary can answer 402 settlement_unavailable after the facilitator submitted the transfer: the
  // catch in runNotaryRepair asks the facilitator, so "no settlement was reported" is all that is known.
  expectThat(res.status === 200, `the paid repair answered ${res.status}${txHash === null ? ' and no settlement was reported' : ` after the payment ${txHash} settled`}: ${text.slice(0, 300)}`);
  expectThat(txHash !== null, 'the repair was delivered without a settled payment (no PAYMENT-RESPONSE transaction)');
  await measurePayment(ctx, txs, txHash);
  await keepRepair(ctx, state, s, journal, txHash, text);
}

/**
 * Checks Notary's answer to the settled payment `txHash`, then keeps it: the card's bytes in
 * e2e/testnet/cards, the repair in the run's state and the CI record's `buyerCard`. Runs right after
 * the payment, or on a resumed run from the answer the state kept, without paying again.
 */
async function keepRepair(ctx: Ctx, state: RepairState, s: Survey, journal: RunJournal<RepairRecord>, txHash: string, text: string): Promise<void> {
  step('repair: check');
  const answer = repairAnswerSchema.parse(JSON.parse(text));
  const checked: CheckedRepair = checkRepair(answer, { hostAt: state.hostAt, agent: s.agent });
  const cardPath = path.join(REPO_ROOT, state.cardFile);
  if (existsSync(cardPath)) expectThat(sha256Hex(new Uint8Array(await fsp.readFile(cardPath))) === checked.sha256, `${state.cardFile} exists with other bytes`);
  else await writeAtomically(cardPath, checked.bytes);
  state.repair = {
    sha256: checked.sha256,
    size: checked.bytes.length,
    parameterHex: checked.parameterHex,
    before: answer.before,
    after: answer.after,
    notes: answer.changes.notes,
    unfixable: answer.changes.unfixable,
    prose: answer.prose,
    explanationsBy: answer.explanationsBy,
    badgeSource: answer.badgeSource,
    paramSource: answer.setAgentUri.source,
    sender: answer.setAgentUri.sender,
  };
  await saveState(ctx.paths, state);
  const record = await readCiRecord(RECORD_FILE);
  expectThat(record !== null, 'docs/deployments/testnet-ci.json is missing');
  record.buyerCard = {
    tokenId: REPAIR.token.toString(),
    file: state.cardFile,
    agentUri: state.hostAt,
    sha256: checked.sha256,
    repairRun: state.runId,
    payment: { hash: txHash, explorer: explorerTx(txHash) },
    setAgentUri: null,
  };
  record.updatedAt = new Date().toISOString();
  await writeCiRecord(RECORD_FILE, record);
  log('repaired card kept', { file: state.cardFile, sha256: checked.sha256, size: checked.bytes.length, hostAt: state.hostAt, after: answer.after });
  await journal.persist();
}

/** Whether the hosted URL serves the pinned bytes; the hash it served, or why not. */
async function served(state: RepairState): Promise<{ ok: boolean; detail: string }> {
  const r = state.repair;
  if (r === null) return { ok: false, detail: 'no repair yet' };
  const got = await fetchAgentCard(state.hostAt);
  if (!got.ok || got.body === undefined) return { ok: false, detail: `${state.hostAt}: ${got.error ?? 'not fetched'}` };
  const sha = sha256Hex(got.body);
  return sha === r.sha256 ? { ok: true, detail: `${state.hostAt} serves the ${got.body.length} pinned bytes (${sha})` } : { ok: false, detail: `${state.hostAt} serves bytes that hash to ${sha}, not ${r.sha256}` };
}

/** Phase 2: pin the hosted card and check the badge everywhere. */
async function pinAndCheck(ctx: Ctx, state: RepairState, journal: RunJournal<RepairRecord>, txs: TxMeasure[], checks: { -readonly [K in keyof RepairChecks]: RepairChecks[K] }, args: RepairArgs): Promise<void> {
  const r = state.repair;
  expectThat(r !== null, 'the run has no repair to pin');
  step('hosting');
  const host = await served(state);
  if (!host.ok && state.setAgentUri === null) {
    throw new PausedError(`waiting for the card to be hosted (${host.detail}): commit ${state.cardFile} and docs/deployments/testnet-ci.json, deploy the web app, then run notary-repair.ts --execute again`);
  }
  expectThat(host.ok, `the pinned card is not served: ${host.detail}`);
  checks.served = host.detail;

  step('setAgentURI');
  let pinHash = state.setAgentUri?.txHash ?? null;
  if (pinHash === null) {
    const owner = await KeyFileOwnerSigner.fromFile(keyFileOf(REPAIR.owner, ctx.env, ctx.paths.keysDir));
    try {
      expectEqual(owner.address, ACCOUNTS[REPAIR.owner], `the key file of ${REPAIR.owner}`);
      const signer = noting(owner, async (hash) => {
        await journal.note({ hash, kind: 'setAgentURI', sender: REPAIR.owner, what: `setAgentURI of agent ${REPAIR.token} by ${REPAIR.owner}` });
        state.setAgentUri = { txHash: hash };
        await saveState(ctx.paths, state);
      });
      const sent = await submitUpdate(setAgentUriUpdate(r.parameterHex), { chain: ctx.onboard, signer, finalizationTimeoutMs: 180_000 });
      expectThat(sent.kind === 'sent', 'setAgentURI was not sent');
      pinHash = sent.outcome.txHash;
    } finally {
      owner.destroy();
    }
  }
  const pin = await measurePin(ctx, txs, pinHash, state);
  const record = await readCiRecord(RECORD_FILE);
  if (record?.buyerCard !== undefined && record.buyerCard.repairRun === state.runId) {
    record.buyerCard = { ...record.buyerCard, setAgentUri: { hash: pinHash, explorer: explorerTx(pinHash) } };
    record.updatedAt = new Date().toISOString();
    await writeCiRecord(RECORD_FILE, record);
  }
  await journal.persist();

  step('badge: local');
  const local = await recomputeBadge(ctx.reader, REPAIR.token);
  expectThat(local.badgeValid && local.walletMatches, `the badge does not recompute valid: ${local.issues.join('; ')}`);
  checks.localBadge = `valid (card ${local.card?.sha256 ?? ''} at ${local.card?.uri ?? ''}, agentWallet matches)`;

  step('badge: hosted check-badge');
  const hosted = await until(
    'the hosted check-badge to answer badge_valid: true',
    async () => {
      try {
        const v = await hostedCheckBadge(ctx.fetch, REPAIR.token);
        if (v.badgeValid) return v;
        log('hosted check-badge not valid yet', { issues: v.issues.slice(0, 3) });
      } catch (e) {
        log('hosted check-badge did not answer', { error: errorText(e) });
      }
      return undefined;
    },
    10 * 60_000,
    20_000,
  );
  checks.hostedBadge = `badge_valid true at ${hosted.url}${hosted.cardSha256 === null ? '' : ` (card_sha256 ${hosted.cardSha256})`}`;

  step('indexer');
  const before: RepairCounts = { paid: BigInt(state.countsBefore.paid), done: BigInt(state.countsBefore.done) };
  const counted = await until(
    'the indexer to count the completed repair',
    async () => {
      try {
        const [agent, counts] = [await indexedAgent(ctx), await indexerCounts(ctx)];
        const missing = indexerMissing({ agent, counts, before, pinTx: pinHash, pinTimeMs: Number(pin.blockTime), hostAt: state.hostAt });
        if (missing.length === 0) return { agent, counts };
        log('indexer not there yet', { missing });
      } catch (e) {
        log('indexer did not answer', { error: errorText(e) });
      }
      return undefined;
    },
    args.indexerWaitMin * 60_000,
    30_000,
  );
  checks.indexer = {
    paid: [before.paid.toString(), counted.counts.paid.toString()],
    done: [before.done.toString(), counted.counts.done.toString()],
    badge: `its ${counted.agent.badge?.source ?? ''} badge check at ${counted.agent.badge?.checkedAt ?? ''} says valid`,
  };
}

/**
 * The earlier run sent a payment and stopped before it learned the outcome ({@link lostPaymentNext}).
 * If the facilitator names its settlement, the hash is kept and the run goes on as for any settled
 * payment ({@link repairNext}: from Notary's kept answer, or it stops). Otherwise the run pays again
 * only when no answer was kept and the earlier transaction can no longer execute: its nonce is still
 * unused and it has expired.
 */
async function settleLostPayment(ctx: Ctx, st: RepairState): Promise<void> {
  const payment = st.payment;
  if (payment === null || payment.txHash !== null) return;
  const next = lostPaymentNext({
    recovered: await recoverPaymentHash(ctx, payment),
    answerKept: st.answer !== null,
    sent: paymentNonceAndExpiry(payment.payload),
    nextNonce: await ctx.chain.nextNonce(ACCOUNTS[REPAIR.payer]),
    nowSec: BigInt(Math.floor(Date.now() / 1000)),
  });
  if (next.kind === 'stop') throw new ExpectationError(stepName(), next.reason);
  if (next.kind === 'settled') {
    st.payment = { ...payment, txHash: next.txHash };
    await saveState(ctx.paths, st);
    log('the earlier payment settled', { paymentId: payment.paymentId, txHash: next.txHash, answerKept: st.answer !== null });
    return;
  }
  log('the earlier payment never executed; paying again', { paymentId: payment.paymentId });
  st.payment = null;
  await saveState(ctx.paths, st);
}

/** Moves a run's state aside before `--new` starts another, so a paid repair's payload and hash stay on disk. */
async function archiveState(paths: Paths, s: RepairState): Promise<string> {
  const to = path.join(path.dirname(stateFile(paths)), archivedStateName(REPAIR.token, s.runId));
  await fsp.rename(stateFile(paths), to);
  return to;
}

export async function runNotaryRepair(env: NodeJS.ProcessEnv, args: RepairArgs): Promise<RepairRunResult> {
  const ctx = context(env);
  const genesis = testnetGenesis();
  step('preflight');
  expectThat(env.GITHUB_ACTIONS !== 'true', 'notary-repair runs locally only: CI holds no owner key');
  await assertTestnetGenesis(ctx.grpc);
  const s = await survey(ctx);
  let state = await readState(ctx.paths);
  const resuming = state !== null && phaseOf(state) !== 'done' && !args.fresh;
  if (!resuming) {
    expectThat(!s.badgeValid || args.fresh, `agent ${REPAIR.token}'s badge is already valid; --new buys another repair`);
    if (state !== null) {
      const keptAt = await archiveState(ctx.paths, state);
      if (phaseOf(state) !== 'done') {
        log('WARNING: --new leaves a paused run behind; its state is kept', {
          runId: state.runId,
          phase: phaseOf(state),
          payment: state.payment?.txHash ?? (state.payment === null ? 'none' : 'sent, outcome unknown'),
          paidRepairUnpinned: state.repair !== null && state.setAgentUri === null,
          keptAt,
        });
      }
    }
    const startedAt = new Date();
    const runId = repairRunIdFor(startedAt);
    state = newRepairState({ runId, startedAt, hostAt: hostingUrl(ctx.endpoints, REPAIR.token, runId), countsBefore: s.counts });
    await saveState(ctx.paths, state);
  }
  const st = state as RepairState;
  log('notary repair', { runId: st.runId, phase: phaseOf(st), resuming, agent: REPAIR.token.toString(), hostAt: st.hostAt, labelled: 'CI' });

  const txs: TxMeasure[] = [];
  const checks: { -readonly [K in keyof RepairChecks]: RepairChecks[K] } = { served: null, localBadge: null, hostedBadge: null, indexer: null };
  const write = async (partial: PartialRun | null, sent: readonly SentTx[]): Promise<RepairRecord> => {
    const names = recordFiles(st.runId, partial !== null);
    const bundle = repairBundle({ runId: st.runId, genesis, bureau: BUREAU, generatedAt: new Date().toISOString(), txs, sent, partial });
    const summary = repairMarkdown({ runId: st.runId, state: st, notaryWallet: s.notaryWallet, txs, checks, ...(partial === null ? {} : { partial: { ...partial, sent } }) });
    const bundleFile = path.join(RUNS_DIR, names.json);
    const summaryFile = path.join(RUNS_DIR, names.md);
    await writeAtomically(bundleFile, `${JSON.stringify(bundle, null, 2)}\n`);
    await writeAtomically(summaryFile, summary);
    return { bundle, bundleFile, summaryFile };
  };
  const remove = async (partial: boolean): Promise<void> => {
    const names = recordFiles(st.runId, partial);
    for (const name of [names.json, names.md]) await fsp.rm(path.join(RUNS_DIR, name), { force: true });
  };
  const journal = new RunJournal<RepairRecord>({ write, remove }, stepName);
  try {
    // A payment the earlier run sent without learning its outcome: never pay twice for one repair.
    if (phaseOf(st) === 'repair') await settleLostPayment(ctx, st);
    // A resumed run lists what its earlier phase sent, measured again from the chain.
    if (st.payment?.txHash) {
      await journal.note({ hash: st.payment.txHash, kind: 'exactPayment', sender: REPAIR.payer, what: paymentWhat });
      await measurePayment(ctx, txs, st.payment.txHash);
    }
    if (st.setAgentUri !== null) await journal.note({ hash: st.setAgentUri.txHash, kind: 'setAgentURI', sender: REPAIR.owner, what: `setAgentURI of agent ${REPAIR.token} by ${REPAIR.owner}` });

    if (phaseOf(st) === 'repair') {
      const next = repairNext(st);
      if (next.kind === 'pay') await buyRepair(ctx, st, s, journal, txs);
      else if (next.kind === 'keep') {
        log("resuming from Notary's kept answer: nothing is paid again", { payment: next.txHash });
        await keepRepair(ctx, st, s, journal, next.txHash, next.answer);
      } else throw new ExpectationError(stepName(), next.kind === 'stop' ? next.reason : `the run cannot go on from its state (${next.kind})`);
    }
    await pinAndCheck(ctx, st, journal, txs, checks, args);

    step('evidence');
    const { bundle, bundleFile, summaryFile } = await journal.finish();
    st.done = true;
    await saveState(ctx.paths, st);
    log('evidence written', { bundle: path.relative(REPO_ROOT, bundleFile), summary: path.relative(REPO_ROOT, summaryFile) });

    step('verify demo');
    const report = await verifyDemo({ chain: new GrpcVerifyChain(ctx.grpc, BUREAU), bureau: BUREAU, anchorAccount: TESTNET_ANCHOR_ACCOUNT, genesis }, bundle, { deadlineMs: 180_000 });
    if (!report.ok) process.stdout.write(`${renderReport(report)}\n`);
    expectThat(report.ok, 'opentab verify demo did not pass on the run record');
    log('verify demo passed', { bundle: path.relative(REPO_ROOT, bundleFile) });
    return { runId: st.runId, bundleFile, summaryFile };
  } catch (e) {
    // A payment whose answer was lost: ask the facilitator for its transaction, so the record keeps it.
    if (st.payment !== null && st.payment.txHash === null) {
      const recovered = await recoverPaymentHash(ctx, st.payment);
      if (recovered !== null) {
        st.payment = { ...st.payment, txHash: recovered };
        await saveState(ctx.paths, st).catch(() => undefined);
        await journal.note({ hash: recovered, kind: 'exactPayment', sender: REPAIR.payer, what: paymentWhat }).catch(() => undefined);
      }
    }
    const kept = await journal.fail(e);
    if (kept.kind === 'partial written') log(e instanceof PausedError ? 'paused: partial record written' : 'partial record written', { stoppedIn: kept.stoppedIn, sent: journal.sent.length, bundle: path.relative(REPO_ROOT, kept.record.bundleFile) });
    else if (kept.kind === 'unwritten') log('the partial record could not be written; the transactions handed to the node are', { sent: kept.sent, error: errorText(kept.error) });
    if (e instanceof ExpectationError || e instanceof PausedError) throw e;
    throw new ExpectationError(stepName(), errorText(e));
  }
}
