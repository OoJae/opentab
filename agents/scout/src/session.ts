/**
 * One report run's state and the actions behind the planner's tools. Every action validates its
 * (model-written) input, decides deterministically, and returns a JSON text for the model; anything
 * that came from outside parties is wrapped by `quoteUntrusted`. Money moves only in
 * {@link RunSession.meterQuery} (registry data from a Meter seller) and
 * {@link RunSession.notaryBulkLint} (detailed card lints from a Notary seller), after an accepted
 * {@link RunSession.choosePayment}, one reserved call at a time.
 */
import { createHash } from 'node:crypto';
import { type Logger, parseAgentCard, quoteUntrusted, sanitizeUntrusted } from '@opentab/agent-kit';
import type { AgentDetail, Cis8Key, WalletHistory } from '@opentab/indexer-client';
import type { AgentView, CardFetch } from '@opentab/registry';
import { registrationOf } from './checks/agent.js';
import { NOTARY_BULK_LINT_PATH, type RunConfig, type SellerConfig, sellerApi, tabPriceCap } from './config.js';
import { describeOffer, type SellerOffer } from './money/offers.js';
import { MAX_PAID_RESPONSE_BYTES, type PaymentsPort } from './money/payments.js';
import { type Decision, decidePayment, type PaymentAction, type PaymentMethod, type RequestedMethod, SpendLedger, tabCredit, type VetResult } from './money/policy.js';
import { runPool } from './money/pool.js';
import { vetSeller } from './money/vetting.js';
import type { CardFetcher, ChainReader, IndexerPort, NotaryLint, NotaryPort } from './ports.js';
import { METER_QUERY_KINDS, type MeterQueryKind, meterPath, parseMeterBody, summarizeMeterData } from './sellers/meter.js';
import { lintRequestBody, NOTARY_QUERY_KINDS, type NotaryQueryKind, parseLintReport } from './sellers/notary.js';

/** A paid query: registry data from a Meter seller, or a detailed card lint from a Notary seller. */
export type QueryKind = MeterQueryKind | NotaryQueryKind;

const DAY_MS = 86_400_000;
const CARD_EXCERPT_BYTES = 4096;
const MAX_REASON_CHARS = 300;

/** An agent the report covers in detail. */
export interface InScopeAgent {
  readonly token: bigint;
  readonly owner: string;
  readonly uri: string | null;
}

/** What the run learned about one agent. */
export interface AgentEvidence {
  agent?: AgentView | null | 'unavailable';
  card?: CardFetch | null;
  detail?: AgentDetail;
  walletHistory?: WalletHistory;
  ownerKeys?: readonly Cis8Key[];
  notary?: NotaryLint;
}

/** A logged payment decision (the visible "why" of every payment). */
export interface DecisionRecord {
  readonly at: string;
  readonly sellerId: string;
  readonly requested: RequestedMethod;
  readonly outcome: 'accepted' | 'refused';
  readonly action: PaymentAction | null;
  /** The deterministic rule that decided. */
  readonly policy: string;
  /** The model's stated reason (sanitized, truncated). */
  readonly reason: string;
  readonly offer: { readonly tabMaxPerCall: string | null; readonly exactAmount: string | null } | null;
  /** The openTab transaction, when this decision opened a tab. */
  readonly txHash: string | null;
  /**
   * The on-chain limit of the tab this decision opened or uses (microCCD), which can be less than
   * `TAB_LIMIT_MICROCCD`: sellers with the same owner share a line's per-seller room.
   */
  readonly tabLimit: string | null;
}

/** One paid (or attempted) call. */
export interface PurchaseRecord {
  readonly sellerId: string;
  readonly kind: QueryKind;
  readonly token: string;
  readonly method: PaymentMethod;
  readonly status: number | null;
  readonly charged: bigint;
  readonly ok: boolean;
  readonly error: string | null;
}

export interface PlannerNotes {
  readonly highlights: readonly string[];
  readonly scopeNote: string;
}

export interface SessionDeps {
  readonly config: RunConfig;
  readonly payments: PaymentsPort;
  readonly chain: ChainReader;
  readonly indexer: IndexerPort;
  readonly cards: CardFetcher;
  readonly notary: NotaryPort | null;
  readonly log: Logger;
  readonly now: () => number;
}

export interface ChoosePaymentInput {
  readonly seller: string;
  readonly method: RequestedMethod;
  readonly reason: string;
}

export interface MeterQueryInput {
  readonly seller: string;
  readonly queries: readonly { readonly kind: MeterQueryKind; readonly token: string }[];
}

export interface NotaryBulkLintInput {
  readonly seller: string;
  readonly tokens: readonly string[];
}

const ERROR_CODE_RE = /^[a-z][a-z0-9_]{0,63}$/;
/** A `tab_bureau` error name (codec `bureauErrorName`), e.g. `OverLimit`. */
const BUREAU_ERROR_RE = /^[A-Z][A-Za-z]{0,39}$/;
const MAX_FAILURE_CHARS = 600;

/** What a query claims so it is bought once: per agent, except `owner_keys`, which is per owner. */
function claimKey(kind: QueryKind, token: string, owner: string | undefined): string {
  return kind === 'owner_keys' && owner !== undefined ? `owner_keys:owner:${owner}` : `${kind}:${token}`;
}

function cleanText(s: string, max: number): string {
  const one = sanitizeUntrusted(s).replace(/\s+/g, ' ').trim();
  return one.length <= max ? one : `${one.slice(0, max - 1)}…`;
}

function cleanId(s: string): string {
  const id = s.toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 32);
  return id === '' ? '(invalid)' : id;
}

function errorCode(e: unknown): string {
  const code = (e as { code?: unknown } | null)?.code;
  return typeof code === 'string' && ERROR_CODE_RE.test(code) ? code : 'call_failed';
}

/** What a failed payment step said, for the logs. */
interface Failure {
  readonly code: string;
  /** The error's message, cleaned and cut (a ClientError `no_room` names every bound and tab). */
  readonly message: string;
  /** The bureau error name of a refused dry run (`dry_run_failed`), e.g. `OverLimit`. */
  readonly bureauError: string | null;
  /** The error code a seller answered a handshake with (`seller_rejected`). */
  readonly sellerCode: string | null;
}

function failureOf(e: unknown): Failure {
  const err = e as { details?: { bureauError?: unknown }; remote?: { code?: unknown } } | null;
  const bureauError = err?.details?.bureauError;
  const sellerCode = err?.remote?.code;
  return {
    code: errorCode(e),
    message: e instanceof Error ? cleanText(e.message, MAX_FAILURE_CHARS) : 'not an Error',
    bureauError: typeof bureauError === 'string' && BUREAU_ERROR_RE.test(bureauError) ? bureauError : null,
    sellerCode: typeof sellerCode === 'string' && ERROR_CODE_RE.test(sellerCode) ? sellerCode : null,
  };
}

/** The rule recorded for a failed step: its code, and the bureau error name when the dry run named one. */
function failedRule(step: string, f: Failure): string {
  return `${step}: ${f.code}${f.bureauError === null ? '' : ` (${f.bureauError})`}${f.sellerCode === null ? '' : ` (seller: ${f.sellerCode})`}`;
}

export class RunSession {
  readonly runId: string;
  readonly dryRun: boolean;
  readonly agents: ReadonlyMap<string, InScopeAgent>;
  readonly evidence = new Map<string, AgentEvidence>();
  readonly decisions: DecisionRecord[] = [];
  readonly purchases: PurchaseRecord[] = [];

  /** Calls the seller charged for. The ledger counts reservations, which include refused calls. */
  paidCalls(): number {
    return this.purchases.filter((p) => p.charged > 0n).length;
  }
  readonly ledger: SpendLedger;
  readonly openTxs: string[] = [];
  notes: PlannerNotes | null = null;
  readonly #d: SessionDeps;
  readonly #offers = new Map<string, SellerOffer>();
  readonly #vets = new Map<string, VetResult>();
  readonly #choices = new Map<string, Decision>();
  /** Queries bought or being bought ({@link claimKey}), so concurrent tool calls never buy twice. */
  readonly #claimed = new Set<string>();
  /** choose_payment calls run one at a time (the tool runner runs a turn's calls concurrently). */
  #serial: Promise<unknown> = Promise.resolve();

  constructor(runId: string, agents: readonly InScopeAgent[], deps: SessionDeps, opts: { readonly dryRun: boolean }) {
    this.runId = runId;
    this.dryRun = opts.dryRun;
    this.agents = new Map(agents.map((a) => [a.token.toString(), a]));
    this.ledger = new SpendLedger(deps.config.policy);
    this.#d = deps;
  }

  #seller(id: string): SellerConfig | undefined {
    return this.#d.config.sellers.find((s) => s.id === id);
  }

  #ev(token: string): AgentEvidence {
    let e = this.evidence.get(token);
    if (e === undefined) {
      e = {};
      this.evidence.set(token, e);
    }
    return e;
  }

  async #offer(seller: SellerConfig): Promise<SellerOffer> {
    const cached = this.#offers.get(seller.id);
    if (cached !== undefined && cached.error === null) return cached;
    let offer: SellerOffer;
    try {
      offer = await this.#d.payments.probe(seller);
    } catch {
      offer = { sellerId: seller.id, status: 0, schemes: [], tab: null, exact: null, error: 'the seller could not be reached' };
    }
    this.#offers.set(seller.id, offer);
    return offer;
  }

  /** Vets the seller; a passed vetting is kept for the run, a failed one is tried again next time (its cause may be a read that failed). */
  async #vet(seller: SellerConfig, offer: SellerOffer): Promise<VetResult> {
    const cached = this.#vets.get(seller.id);
    if (cached !== undefined) return cached;
    const vet = await vetSeller(seller, offer, this.#d);
    if (vet.ok) this.#vets.set(seller.id, vet);
    return vet;
  }

  /** The agent on chain (cached per run); 'unavailable' when the chain cannot be read. */
  async agentOf(token: string): Promise<AgentView | null | 'unavailable'> {
    const ev = this.#ev(token);
    if (ev.agent !== undefined) return ev.agent;
    try {
      ev.agent = await this.#d.chain.agentOf(BigInt(token));
    } catch {
      ev.agent = 'unavailable';
    }
    return ev.agent;
  }

  /** The agent's card (cached per run); null when it has no agent_uri or cannot be read. */
  async card(token: string): Promise<CardFetch | null> {
    const ev = this.#ev(token);
    if (ev.card !== undefined) return ev.card;
    const agent = await this.agentOf(token);
    ev.card = agent === null || agent === 'unavailable' || agent.agentUri === null ? null : await this.#d.cards(agent.agentUri);
    return ev.card;
  }

  // ---------------------------------------------------------------------------------------------
  // Tool actions

  /** `meter_catalog`: sellers, what they sell, both accepts of each 402, vetting, held tabs and the budget left. */
  async catalog(): Promise<string> {
    const sellers = [];
    for (const s of this.#d.config.sellers) {
      const offer = await this.#offer(s);
      const vet = offer.tab === null && offer.exact === null ? null : await this.#vet(s, offer);
      const held = this.#d.payments.held(s);
      const choice = this.#choices.get(s.id);
      const lints = sellerApi(s) === 'notary';
      sellers.push({
        seller: s.id,
        sells: lints ? 'detailed card lints (buy with notary_bulk_lint)' : 'registry data (buy with meter_query)',
        offer: describeOffer(offer),
        tabPriceCapMicroCcd: tabPriceCap(s, this.#d.config.policy).toString(),
        vetting: vet === null ? 'not vetted (no usable offer)' : vet.ok ? 'passed' : `failed: ${vet.reasons.join(', ')}`,
        tabHeld:
          held === null
            ? null
            : {
                tabId: held.tabId.toString(),
                maxPricePerCallMicroCcd: held.maxPricePerCall.toString(),
                limitMicroCcd: held.limit.toString(),
                creditMicroCcd: tabCredit(held).toString(),
                ...(offer.tab !== null && offer.tab.maxPricePerCall !== held.maxPricePerCall
                  ? { note: `the seller now offers at most ${offer.tab.maxPricePerCall} microCCD per call; choosing tab re-prices this tab to that offer` }
                  : {}),
              },
        chosen: choice === undefined || choice.outcome !== 'accepted' ? null : choice.method,
        remainingMicroCcd: this.ledger.remaining(s.id).toString(),
        queryKinds: lints ? NOTARY_QUERY_KINDS : METER_QUERY_KINDS,
      });
    }
    const body = {
      dryRun: this.dryRun,
      sellers,
      budget: { paidCallsLeft: Math.max(0, this.#d.config.policy.maxCalls - this.ledger.calls), reservedMicroCcd: this.ledger.reserved.toString() },
      notaryAvailable: this.#d.notary !== null,
    };
    return quoteUntrusted('seller-offers', JSON.stringify(body), { maxBytes: 32 * 1024 });
  }

  /**
   * `choose_payment`: validates the requested method; may open a tab (one chain transaction). A
   * refused request leaves the method already in effect for the seller unchanged.
   */
  choosePayment(input: ChoosePaymentInput): Promise<string> {
    const run = this.#serial.then(() => this.#choosePayment(input));
    this.#serial = run.catch(() => undefined);
    return run;
  }

  async #choosePayment(input: ChoosePaymentInput): Promise<string> {
    const policy = this.#d.config.policy;
    const seller = this.#seller(input.seller);
    const offer = seller === undefined ? null : await this.#offer(seller);
    const vet = seller === undefined || offer === null || (offer.tab === null && offer.exact === null) ? null : await this.#vet(seller, offer);
    const held = seller === undefined ? null : this.#d.payments.held(seller);
    // No tab held (none yet, or it was dropped): a dropped tab's cap must not refuse a new tab or exact.
    if (seller !== undefined && held === null) this.ledger.uncapSeller(seller.id);
    let decision = decidePayment({ seller, requested: input.method, offer, vet, held, policy, ledger: this.ledger });
    let txHash: string | null = null;
    let tabLimit: bigint | null = null;
    if (seller !== undefined && decision.outcome === 'accepted') {
      if (decision.action === 'open_tab' && offer !== null && offer.tab !== null && !this.dryRun) {
        try {
          const opened = await this.#d.payments.openTab(seller, offer.tab, policy.tab);
          txHash = opened.txHash;
          tabLimit = opened.limit;
          this.openTxs.push(opened.txHash);
          // Budget with the limit the tab got, not the one asked for.
          this.ledger.capSeller(seller.id, opened.limit);
          if (opened.limit < policy.tab.limit) {
            decision = { ...decision, policy: `${decision.policy}: limit ${opened.limit} of the ${policy.tab.limit} microCCD asked, the room the line leaves for this seller` };
          }
        } catch (e) {
          const f = failureOf(e);
          this.#d.log('warn', 'open tab failed', { runId: this.runId, sellerId: seller.id, sellerToken: seller.token.toString(), askedLimit: policy.tab.limit.toString(), ...f });
          decision = { outcome: 'refused', policy: failedRule('open_tab_failed', f) };
        }
      } else if (decision.action === 'use_tab' && held !== null) {
        let ok = true;
        if (decision.repriceTo !== undefined && !this.dryRun) {
          try {
            await this.#d.payments.reprice(seller, decision.repriceTo);
          } catch (e) {
            const f = failureOf(e);
            this.#d.log('warn', 'tab reprice failed', { runId: this.runId, sellerId: seller.id, tabId: held.tabId.toString(), ...f });
            decision = { outcome: 'refused', policy: failedRule('reprice_failed', f) };
            ok = false;
          }
        }
        if (ok) {
          tabLimit = held.limit;
          this.ledger.capSeller(seller.id, tabCredit(held));
        }
      } else if (decision.action === 'pay_exact' && vet !== null && vet.wallet !== null) {
        this.#d.payments.pinExact(seller, { payTo: vet.wallet, maxAmount: policy.maxExactPerCall });
      }
    }
    if (seller !== undefined && decision.outcome === 'accepted') this.#choices.set(seller.id, decision);
    const inEffect = seller === undefined ? undefined : this.#choices.get(seller.id);
    const record: DecisionRecord = {
      at: new Date(this.#d.now()).toISOString(),
      sellerId: seller?.id ?? cleanId(input.seller),
      requested: input.method,
      outcome: decision.outcome,
      action: decision.outcome === 'accepted' ? decision.action : null,
      policy: decision.policy,
      reason: cleanText(input.reason, MAX_REASON_CHARS),
      offer: offer === null ? null : { tabMaxPerCall: offer.tab?.maxPricePerCall.toString() ?? null, exactAmount: offer.exact?.amount.toString() ?? null },
      txHash,
      tabLimit: tabLimit?.toString() ?? null,
    };
    this.decisions.push(record);
    this.#d.log('info', 'payment decision', { runId: this.runId, ...record });
    return JSON.stringify({
      seller: record.sellerId,
      requested: record.requested,
      outcome: record.outcome,
      action: record.action,
      policy: record.policy,
      perCallMicroCcd: decision.outcome === 'accepted' ? decision.perCall.toString() : null,
      openTabTx: txHash,
      tabLimitMicroCcd: record.tabLimit,
      remainingMicroCcd: seller === undefined ? null : this.ledger.remaining(seller.id).toString(),
      methodInEffect: inEffect?.outcome === 'accepted' ? inEffect.method : null,
      dryRun: this.dryRun,
    });
  }

  /** `meter_query`: buys registry data from a Meter seller with the accepted method, through the worker pool. */
  async meterQuery(input: MeterQueryInput): Promise<string> {
    const seller = this.#seller(input.seller);
    if (seller === undefined) return JSON.stringify({ error: 'unknown_seller', message: 'use a seller id from meter_catalog' });
    if (sellerApi(seller) !== 'meter') return JSON.stringify({ error: 'wrong_tool', message: 'this seller sells card lints; use notary_bulk_lint' });
    return this.#purchase(seller, input.queries, 'meter-response');
  }

  /** `notary_bulk_lint`: buys the detailed lint of in-scope agents' cards from a Notary seller, one call per token. */
  async notaryBulkLint(input: NotaryBulkLintInput): Promise<string> {
    const seller = this.#seller(input.seller);
    if (seller === undefined) return JSON.stringify({ error: 'unknown_seller', message: 'use a seller id from meter_catalog' });
    if (sellerApi(seller) !== 'notary') return JSON.stringify({ error: 'wrong_tool', message: 'this seller sells registry data; use meter_query' });
    return this.#purchase(seller, input.tokens.map((token) => ({ kind: 'lint_report' as const, token })), 'notary-response');
  }

  /** Reserves and buys `queries` from `seller` with the method accepted for it; answers counts. */
  async #purchase(seller: SellerConfig, queries: readonly { readonly kind: QueryKind; readonly token: string }[], label: string): Promise<string> {
    const choice = this.#choices.get(seller.id);
    if (choice === undefined || choice.outcome !== 'accepted' || choice.method === 'refuse') {
      return JSON.stringify({ error: 'no_payment_method', message: 'call choose_payment for this seller first' });
    }
    const method = choice.method;
    const results: Record<string, unknown>[] = [];
    const jobs: { kind: QueryKind; token: string; owner: string }[] = [];
    for (const q of queries) {
      const agent = this.agents.get(q.token);
      const key = claimKey(q.kind, q.token, agent?.owner);
      if (agent === undefined) results.push({ kind: q.kind, token: q.token, ok: false, error: 'not_in_scope' });
      else if (this.#claimed.has(key)) results.push({ kind: q.kind, token: q.token, ok: false, error: 'already_bought' });
      else if (this.dryRun) results.push({ kind: q.kind, token: q.token, ok: false, error: 'dry_run_not_purchased' });
      else if (!this.ledger.reserve(seller.id, choice.perCall)) results.push({ kind: q.kind, token: q.token, ok: false, error: this.#noRoom(seller.id, choice.perCall) });
      else {
        this.#claimed.add(key);
        jobs.push({ kind: q.kind, token: q.token, owner: agent.owner });
      }
    }
    const concurrency = method === 'tab' ? this.#d.config.policy.tab.lanes : 1;
    const done = await runPool(jobs, concurrency, (job) => this.#buy(seller, method, job));
    for (const { record, summary } of done) {
      this.purchases.push(record);
      if (!record.ok) this.#claimed.delete(claimKey(record.kind, record.token, this.agents.get(record.token)?.owner));
      results.push({ kind: record.kind, token: record.token, ok: record.ok, status: record.status, chargedMicroCcd: record.charged.toString(), ...(record.ok ? { summary } : { error: record.error }) });
    }
    const body = {
      seller: seller.id,
      method,
      ...(sellerApi(seller) === 'meter' ? { recentWindowDays: this.#d.config.scope.recentDays } : {}),
      results,
      remainingMicroCcd: this.ledger.remaining(seller.id).toString(),
      paidCallsLeft: Math.max(0, this.#d.config.policy.maxCalls - this.ledger.calls),
    };
    return quoteUntrusted(label, JSON.stringify(body), { maxBytes: 64 * 1024 });
  }

  /** Why a call could not be reserved: the seller's tab is at its limit, or a budget is spent. */
  #noRoom(sellerId: string, amount: bigint): 'tab_limit_reached' | 'budget_exhausted' {
    return this.ledger.shortfall(sellerId, amount) === 'tab_limit' ? 'tab_limit_reached' : 'budget_exhausted';
  }

  async #buy(seller: SellerConfig, method: PaymentMethod, job: { kind: QueryKind; token: string; owner: string }): Promise<{ record: PurchaseRecord; summary: Record<string, number> | null }> {
    const base = { sellerId: seller.id, kind: job.kind, token: job.token, method };
    const kind = job.kind;
    let paid;
    try {
      // Paths and bodies are built here from in-scope tokens, never by the model.
      paid =
        kind === 'lint_report'
          ? await this.#d.payments.pay(seller, method, NOTARY_BULK_LINT_PATH, lintRequestBody(BigInt(job.token)))
          : await this.#d.payments.pay(seller, method, meterPath(kind, BigInt(job.token), job.owner));
    } catch (e) {
      return { record: { ...base, status: null, charged: 0n, ok: false, error: errorCode(e) }, summary: null };
    }
    this.ledger.charge(seller.id, paid.charged);
    if (paid.status !== 200 || paid.body === null) {
      const error = paid.body === null ? `response_over_${MAX_PAID_RESPONSE_BYTES}_bytes` : `http_${paid.status}`;
      return { record: { ...base, status: paid.status, charged: paid.charged, ok: false, error }, summary: null };
    }
    if (kind === 'lint_report') {
      const lint = parseLintReport(BigInt(job.token), paid.body);
      if (!lint.ok) return { record: { ...base, status: paid.status, charged: paid.charged, ok: false, error: lint.error }, summary: null };
      this.#ev(job.token).notary = lint.lint;
      return { record: { ...base, status: paid.status, charged: paid.charged, ok: true, error: null }, summary: lint.summary };
    }
    const parsed = parseMeterBody(kind, BigInt(job.token), job.owner, paid.body);
    if (!parsed.ok) return { record: { ...base, status: paid.status, charged: paid.charged, ok: false, error: parsed.error }, summary: null };
    const ev = this.#ev(job.token);
    if (parsed.data.kind === 'agent_detail') ev.detail = parsed.data.value;
    else if (parsed.data.kind === 'wallet_history') ev.walletHistory = parsed.data.value;
    else {
      // An owner's keys are the same for each of its agents: bought once, recorded for all of them.
      const items = parsed.data.value.items;
      for (const a of this.agents.values()) if (a.owner === job.owner) this.#ev(a.token.toString()).ownerKeys = items;
    }
    const since = this.#d.now() - this.#d.config.scope.recentDays * DAY_MS;
    const view = ev.agent === undefined || ev.agent === 'unavailable' ? null : ev.agent;
    return { record: { ...base, status: paid.status, charged: paid.charged, ok: true, error: null }, summary: summarizeMeterData(parsed.data, since, registrationOf(ev.detail ?? null, view)) };
  }

  /** `fetch_card_safe`: the agent's card through the SSRF-safe fetch, with deterministic facts. */
  async fetchCard(input: { readonly token: string }): Promise<string> {
    if (!this.agents.has(input.token)) return JSON.stringify({ error: 'not_in_scope' });
    const agent = await this.agentOf(input.token);
    if (agent === 'unavailable') return JSON.stringify({ token: input.token, error: 'chain_unavailable' });
    if (agent === null) return JSON.stringify({ token: input.token, error: 'agent_not_found' });
    const card = await this.card(input.token);
    if (card === null) return JSON.stringify({ token: input.token, fetched: false, error: 'no_agent_uri' });
    if (!card.ok || card.body === undefined) return JSON.stringify({ token: input.token, fetched: false, status: card.status ?? null, error: 'fetch_failed' });
    const sha = createHash('sha256').update(card.body).digest('hex');
    const parse = parseAgentCard(card.body);
    const facts = {
      token: input.token,
      fetched: true,
      bytes: card.body.length,
      hashMatchesChain: agent.metadataHash !== null && sha === agent.metadataHash.toLowerCase(),
      a2aV1: parse.ok,
      a2aIssues: parse.ok ? 0 : parse.issues.length,
    };
    const excerpt = new TextDecoder('utf-8', { fatal: false }).decode(card.body);
    return `${JSON.stringify(facts)}\n${quoteUntrusted('agent-card', excerpt, { maxBytes: CARD_EXCERPT_BYTES })}`;
  }

  /** `notary_lint`: Notary's free pass/fail lint. */
  async notaryLint(input: { readonly token: string }): Promise<string> {
    if (!this.agents.has(input.token)) return JSON.stringify({ error: 'not_in_scope' });
    if (this.#d.notary === null) return JSON.stringify({ error: 'notary_unavailable' });
    let lint: NotaryLint;
    try {
      lint = await this.#d.notary.lint(BigInt(input.token));
    } catch {
      return JSON.stringify({ token: input.token, error: 'notary_failed' });
    }
    // A detailed lint bought for this agent says more than the free one; it is kept.
    const ev = this.#ev(input.token);
    if (ev.notary?.detailed !== true) ev.notary = lint;
    return `${JSON.stringify({ token: input.token, pass: lint.pass, issues: lint.issues.length })}\n${quoteUntrusted('notary-lint', lint.issues.join('\n'), { maxBytes: 8192 })}`;
  }

  /** `write_report`: records the planner's notes; the report itself is rendered deterministically. */
  writeReport(input: { readonly highlights: readonly string[]; readonly scopeNote: string }): string {
    this.notes = { highlights: input.highlights.slice(0, 5).map((h) => cleanText(h, MAX_REASON_CHARS)), scopeNote: cleanText(input.scopeNote, MAX_REASON_CHARS) };
    return JSON.stringify({ ok: true, message: 'Notes recorded. The report is written from the evidence gathered; stop now.' });
  }
}
