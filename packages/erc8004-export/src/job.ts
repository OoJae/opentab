/**
 * One export run for one seller and one buyer: check both chains, the consent, the links and the
 * standing; build the feedback; make sure it was not posted already; then plan the `giveFeedback`
 * transaction (dry run, the default) or send it (`execute`).
 *
 * Fail closed: a wrong chain id or registry version, a Concordium read that fails, or located events
 * that the node's views contradict stop the run with `refused`. Anything that only rules the post
 * out (no consent, a broken link, a standing below the rules) ends it with `no-post` and every
 * reason. Nothing is ever posted below 90.00 %, and no path revokes, responds or posts a lower value.
 */
import { accountAddressToBase58, evmAddressEqual, TESTNET_GENESIS_HEX, toHex } from '@opentab/codec';
import { decodeNewFeedback, type NewFeedbackLog } from './abi.js';
import type { BlockRef, CcdReads } from './ccd.js';
import { type BureauEventLocator, collectStandingEvents, windowAt } from './collect.js';
import { CONSENT_KEY, DAY_MS, FIRST_POST_BLOCK, REPUTATION_REGISTRY } from './constants.js';
import { type ConsentVerdict, evaluateConsent, parseConsentValue } from './consent.js';
import { type BuiltFeedback, buildFeedback, type FeedbackWindow, isoSeconds } from './feedback.js';
import type { EvmSigner } from './evmKey.js';
import { parseJcs, parseJsonDataUri } from './jcs.js';
import { evaluateBuyerLink, evaluateSellerLink, type LinkVerdict } from './links.js';
import { allowListProblems, broadcast, type PlannedTx, planTx, POSTER_ALLOW, signPlanned, waitForReceipt } from './poster.js';
import { type EvmReader, ExportRefused } from './rpc.js';
import { computeStanding, type StandingResult } from './standing.js';
import { emptyState, type PostRecord, type StateStore, withPost } from './state.js';

export interface JobConfig {
  readonly sellerToken: bigint;
  readonly buyerToken: bigint;
  /** `--agent-id`: the buyer's ERC-8004 agent id; must equal the consent's when both are known. */
  readonly agentId: bigint | null;
  readonly minCycles: number;
  /** The window's end (ms); default 00:00 UTC of the run day. */
  readonly windowEndMs: bigint;
  readonly execute: boolean;
  /** First Base Sepolia block scanned for this poster's earlier posts. */
  readonly firstPostBlock?: bigint;
}

export interface JobDeps {
  readonly evm: EvmReader;
  readonly ccd: CcdReads;
  readonly locator: BureauEventLocator;
  readonly state: StateStore;
  /** The poster's address (from the key file's public part). */
  readonly poster: string;
  /** Loads the signer; called only when `execute` is set and a post is to be sent. */
  readonly signer: (() => Promise<EvmSigner>) | null;
  readonly now: () => number;
  readonly log?: (line: string) => void;
  readonly sleep?: (ms: number) => Promise<void>;
}

export interface JobFacts {
  readonly window: FeedbackWindow | null;
  readonly consentAtWindowEnd: ConsentVerdict | null;
  readonly consentNow: ConsentVerdict | null;
  readonly sellerLink: LinkVerdict | null;
  readonly buyerLink: LinkVerdict | null;
  readonly agentId: bigint | null;
  readonly standing: StandingResult | null;
  readonly eventReads: number;
}

export type JobOutcome =
  | { readonly kind: 'refused'; readonly reasons: readonly string[]; readonly facts: JobFacts }
  | { readonly kind: 'no-post'; readonly reasons: readonly string[]; readonly facts: JobFacts }
  | { readonly kind: 'skip'; readonly reason: string; readonly feedback: BuiltFeedback; readonly facts: JobFacts }
  | { readonly kind: 'planned'; readonly feedback: BuiltFeedback; readonly tx: PlannedTx; readonly facts: JobFacts }
  | { readonly kind: 'sent'; readonly feedback: BuiltFeedback; readonly tx: PlannedTx; readonly txHash: string; readonly status: PostRecord['status']; readonly facts: JobFacts };

/** 00:00 UTC of the day `nowMs` falls in. */
export const utcMidnight = (nowMs: number): bigint => (BigInt(nowMs) / DAY_MS) * DAY_MS;

const sameUtcDay = (a: bigint, b: bigint): boolean => a / DAY_MS === b / DAY_MS;

/** The window end and settled-cycle count a published feedback file states (null when unreadable). */
export function postedWindow(log: NewFeedbackLog): { toMs: bigint; settledCycles: number } | null {
  try {
    const file = parseJcs(parseJsonDataUri(log.feedbackUri)) as { ccdTab?: { window?: { to?: unknown }; settledCycles?: unknown } };
    const to = file.ccdTab?.window?.to;
    const settled = file.ccdTab?.settledCycles;
    if (typeof to !== 'string' || typeof settled !== 'number') return null;
    return { toMs: BigInt(Date.parse(to)), settledCycles: settled };
  } catch {
    return null;
  }
}

export async function runOnce(cfg: JobConfig, d: JobDeps): Promise<JobOutcome> {
  const log = d.log ?? (() => undefined);
  const facts: { -readonly [K in keyof JobFacts]: JobFacts[K] } = {
    window: null,
    consentAtWindowEnd: null,
    consentNow: null,
    sellerLink: null,
    buyerLink: null,
    agentId: cfg.agentId,
    standing: null,
    eventReads: 0,
  };
  const refused = (reasons: string[]): JobOutcome => ({ kind: 'refused', reasons, facts });

  // 1. Both chains are the ones this code was written for.
  try {
    const v = await d.evm.assertRegistries();
    log(`base sepolia: chain ${v.chainId}, IdentityRegistry ${v.identityVersion}, ReputationRegistry ${v.reputationVersion}`);
  } catch (e) {
    return refused([e instanceof ExportRefused ? e.message : `Base Sepolia read failed: ${(e as Error).message}`]);
  }
  let finalized: BlockRef;
  let toBlock: BlockRef;
  try {
    const genesis = await d.ccd.genesis();
    if (genesis !== TESTNET_GENESIS_HEX) return refused([`the Concordium node is not testnet (genesis ${genesis})`]);
    finalized = await d.ccd.finalizedBlock();
    const w = await windowAt(d.ccd, cfg.windowEndMs);
    facts.window = w.window;
    toBlock = w.toBlock;
    log(`window ${isoSeconds(w.window.fromMs)} to ${isoSeconds(w.window.toMs)}: blocks ${w.window.fromHeight} to ${w.window.toHeight} (${w.window.toBlock})`);
  } catch (e) {
    return refused([`Concordium read failed: ${(e as Error).message}`]);
  }
  const window = facts.window;

  const reasons: string[] = [];
  try {
    // 2. Consent, at the window's end (recorded in the file) and now.
    const [valueThen, buyerThen, valueNow, buyerNow] = await Promise.all([
      d.ccd.getMetadata(cfg.buyerToken, CONSENT_KEY, toBlock.hash),
      d.ccd.agentOf(cfg.buyerToken, toBlock.hash),
      d.ccd.getMetadata(cfg.buyerToken, CONSENT_KEY, finalized.hash),
      d.ccd.agentOf(cfg.buyerToken, finalized.hash),
    ]);
    const parsedNow = parseConsentValue(valueNow);
    const consentAgent = parsedNow.kind === 'consent' ? BigInt(parsedNow.consent.agentId) : null;
    if (cfg.agentId !== null && consentAgent !== null && consentAgent !== cfg.agentId) {
      reasons.push(`--agent-id ${cfg.agentId} differs from the consent's ERC-8004 agent ${consentAgent}`);
    }
    const agentId = cfg.agentId ?? consentAgent;
    facts.agentId = agentId;
    const agentFacts = (v: typeof buyerNow) => (v === null ? null : { owner: accountAddressToBase58(v.ownerAccount), status: v.status });
    facts.consentAtWindowEnd = evaluateConsent({ value: valueThen, agent: agentFacts(buyerThen), atMs: cfg.windowEndMs, sellerToken: cfg.sellerToken, erc8004AgentId: agentId ?? -1n });
    facts.consentNow = evaluateConsent({ value: valueNow, agent: agentFacts(buyerNow), atMs: BigInt(d.now()), sellerToken: cfg.sellerToken, erc8004AgentId: agentId ?? -1n });
    if (agentId === null) reasons.push('no ERC-8004 agent id: no consent names one, and --agent-id was not given');
    for (const r of facts.consentAtWindowEnd.reasons) reasons.push(`consent at the window's end: ${r}`);
    for (const r of facts.consentNow.reasons) reasons.push(`consent now: ${r}`);

    // 3. Seller link, at the window's end and now; buyer link now.
    const sellerLinkAt = async (block: string) => {
      const seller = await d.ccd.agentOf(cfg.sellerToken, block);
      const ref = seller?.externalReference ?? null;
      const registration = ref === null ? null : await d.ccd.ownerOfKey(ref.key, block);
      return evaluateSellerLink({ seller, registration, poster: d.poster });
    };
    const sellerThen = await sellerLinkAt(toBlock.hash);
    facts.sellerLink = await sellerLinkAt(finalized.hash);
    for (const r of sellerThen.reasons) reasons.push(`seller link at the window's end: ${r}`);
    for (const r of facts.sellerLink.reasons) reasons.push(`seller link now: ${r}`);
    const buyerRef = buyerNow?.externalReference ?? null;
    const buyerRegistration = buyerRef === null ? null : await d.ccd.ownerOfKey(buyerRef.key, finalized.hash);
    const erc8004Owner = agentId === null ? null : await d.evm.ownerOf(agentId);
    facts.buyerLink = evaluateBuyerLink({ buyer: buyerNow, registration: buyerRegistration, erc8004Owner, erc8004AgentId: agentId ?? -1n });
    for (const r of facts.buyerLink.reasons) reasons.push(`buyer link: ${r}`);

    // 4. Standing from tab_bureau events at the window's end.
    const collected = await collectStandingEvents(d.ccd, d.locator, cfg.buyerToken, toBlock);
    facts.eventReads = collected.reads;
    if (collected.problems.length > 0) return refused(collected.problems.map((p) => `events: ${p}`));
    let flagged = false;
    for (const key of collected.standingKeys) {
      const s = await d.ccd.standingOf(key, toBlock.hash);
      if (s.openDefaults > 0 || s.flagUntil > cfg.windowEndMs) flagged = true;
    }
    facts.standing = computeStanding({ events: collected.events, buyerLines: collected.buyerLines, sellerToken: cfg.sellerToken, window, minCycles: cfg.minCycles, flagged });
    for (const r of facts.standing.reasons) reasons.push(`standing: ${r}`);
  } catch (e) {
    return refused([`Concordium read failed: ${(e as Error).message}`]);
  }

  if (reasons.length > 0) return { kind: 'no-post', reasons, facts };
  const agentId = facts.agentId!;
  const feedback = buildFeedback({
    agentId,
    clientAddress: d.poster,
    buyerToken: cfg.buyerToken,
    sellerToken: cfg.sellerToken,
    sellerKey: facts.sellerLink!.key!,
    window,
    standing: facts.standing!,
    consentSha256: facts.consentAtWindowEnd!.valueSha256!,
  });
  if (feedback === null) return { kind: 'no-post', reasons: ['the standing does not allow a post'], facts };
  const hashHex = `0x${toHex(feedback.hash)}`;

  // 5. Idempotency: the state file, then this poster's posts on chain.
  const state = (await d.state.load()) ?? emptyState(cfg.sellerToken, d.poster);
  if (state.seller !== cfg.sellerToken.toString() || !evmAddressEqual(state.poster, d.poster)) {
    return refused([`the state file belongs to seller ${state.seller} / ${state.poster}, not ${cfg.sellerToken} / ${d.poster}`]);
  }
  const windowTo = isoSeconds(window.toMs);
  const recorded = state.posts.find((p) => p.buyerToken === cfg.buyerToken.toString() && p.windowTo === windowTo);
  if (recorded?.status === 'pending' && recorded.txHash !== null) {
    const r = await d.evm.receipt(recorded.txHash);
    if (r === null) return { kind: 'skip', reason: `transaction ${recorded.txHash} for this window is still pending; not sending again`, feedback, facts };
    await d.state.save(withPost(state, { ...recorded, status: r.status === 'success' ? 'confirmed' : 'reverted', updatedAt: new Date(d.now()).toISOString() }));
    if (r.status === 'success') return { kind: 'skip', reason: `already posted in ${recorded.txHash}`, feedback, facts };
  }
  if (recorded?.status === 'confirmed') return { kind: 'skip', reason: `already posted in ${recorded.txHash ?? 'an earlier run'}`, feedback, facts };
  const lastIndex = await d.evm.getLastIndex(agentId, d.poster);
  if (lastIndex > 0n) {
    // The state file's confirmed posts give their logs through their receipts; any other index is
    // found on chain (postsByIndex), so a lost state file never leads to a second post.
    const known: NewFeedbackLog[] = [];
    for (const p of state.posts) {
      if (p.txHash === null || p.agentId !== agentId.toString()) continue;
      const r = await d.evm.receipt(p.txHash);
      for (const l of r?.logs ?? []) {
        try {
          const f = decodeNewFeedback(l);
          if (f.agentId === agentId && evmAddressEqual(f.clientAddress, d.poster)) known.push(f);
        } catch {
          // not a NewFeedback log
        }
      }
    }
    const missing: bigint[] = [];
    for (let i = 1n; i <= lastIndex; i++) if (!known.some((k) => k.feedbackIndex === i)) missing.push(i);
    let posts = known;
    if (missing.length > 0) {
      try {
        posts = [...known, ...(await d.evm.postsByIndex(agentId, d.poster, cfg.firstPostBlock ?? FIRST_POST_BLOCK, missing))];
      } catch (e) {
        return refused([`getLastIndex says ${lastIndex} posts by ${d.poster}, but they could not all be read: ${(e as Error).message}`]);
      }
    }
    const same = posts.find((p) => toHex(p.feedbackHash) === toHex(feedback.hash));
    if (same !== undefined) return { kind: 'skip', reason: `already posted (feedback index ${same.feedbackIndex}, ${same.log.transactionHash})`, feedback, facts };
    for (const p of posts) {
      const w = postedWindow(p);
      if (w !== null && sameUtcDay(w.toMs, window.toMs)) return { kind: 'skip', reason: `a post for the UTC day of ${windowTo} exists (feedback index ${p.feedbackIndex})`, feedback, facts };
    }
    const lastSettled = Math.max(-1, ...posts.map((p) => postedWindow(p)?.settledCycles ?? -1));
    if (facts.standing!.settledCycles <= lastSettled) {
      return { kind: 'skip', reason: `settled cycles did not grow since the last post (${facts.standing!.settledCycles} ≤ ${lastSettled})`, feedback, facts };
    }
  }

  // 6. Plan the transaction (read-only), and check it against the allow-list.
  const tx = await planTx(d.evm, d.poster, REPUTATION_REGISTRY, feedback.calldata, 600_000n);
  const problems = allowListProblems(tx, POSTER_ALLOW);
  if (tx.gasEstimate === null) problems.push(`giveFeedback cannot be estimated: ${tx.estimateError ?? 'unknown'}`);
  if (problems.length > 0) return refused(problems);
  if (!cfg.execute) return { kind: 'planned', feedback, tx, facts };

  // 7. --execute: record the hash first, then send, then wait.
  if (d.signer === null) return refused(['--execute needs the poster key file']);
  const signer = await d.signer();
  const signed = await signPlanned(d.evm, signer, tx, POSTER_ALLOW);
  const base: PostRecord = {
    buyerToken: cfg.buyerToken.toString(),
    agentId: agentId.toString(),
    windowTo,
    feedbackHash: hashHex,
    settledCycles: facts.standing!.settledCycles,
    txHash: signed.hash,
    status: 'pending',
    feedbackIndex: null,
    updatedAt: new Date(d.now()).toISOString(),
  };
  let current = withPost(state, base);
  await d.state.save(current);
  await broadcast(d.evm, signed.raw, signed.hash);
  log(`sent ${signed.hash}`);
  const receipt = await waitForReceipt(d.evm, signed.hash, 120_000, d.sleep);
  if (receipt === null) return { kind: 'sent', feedback, tx, txHash: signed.hash, status: 'pending', facts };
  const status: PostRecord['status'] = receipt.status === 'success' ? 'confirmed' : 'reverted';
  current = withPost(current, { ...base, status, updatedAt: new Date(d.now()).toISOString() });
  await d.state.save(current);
  return { kind: 'sent', feedback, tx, txHash: signed.hash, status, facts };
}

