/**
 * The Bureau's work, independent of transport (the HTTP routes and the A2A skills both call it):
 *
 * - `explain`: deterministic facts and template from the indexer's standing record, plus an
 *   optional labelled model draft (rate limited, cached per set of facts);
 * - `requestReview`: validated intake forwarded to the indexer's `POST /v1/review`;
 * - `reviewMemo`: a non-binding model memo for the human reviewer (operator only);
 * - `drp`: the claimant-only DRP-1 route of @opentab/drp.
 *
 * Each call may name the client it serves (`clientAddress` from @opentab/indexer-client), and the
 * client's address is passed on to the indexer (`X-Forwarded-For`), which then counts the call
 * against that client instead of against the Bureau.
 *
 * - Drafts cost a model call, so they have one hourly budget for all callers, and each client a
 *   small share of it first (a public IPv6 client by its /48, so one site cannot take many shares).
 *   Using up the budget only leaves drafts unavailable: the template answer is always given.
 * - Review requests are limited per client here, and per client and per key at the indexer. The
 *   shared hourly budget applies only to calls the indexer cannot count against a client of their
 *   own (a private-network caller, or none named), so spreading requests over many clients cannot
 *   shut the intake for everyone; the indexer's own route has no shared budget either.
 *
 * The Bureau holds no keys. Logs carry outcome codes and states, never a standing key, a
 * requester's reason or contact, or a client's address.
 */
import { createHash } from 'node:crypto';
import { type Logger, silentLogger } from '@opentab/agent-kit';
import { type CallOptions, type ClientAddress, IndexerApiError, normalizeAddress, reviewRequestSchema } from '@opentab/indexer-client';
import { z } from 'zod';
import { type DraftModel, draftExplanation, draftReviewMemo, EXPLANATION_DRAFT_LABEL, MEMO_LABEL, type ReviewMemo } from './drafts.js';
import { emptyFacts, IncompleteStandingError, parseStandingKey, type StandingFacts, standingFacts, type StandingSource } from './facts.js';
import { HourlyBucket, KeyedHourlyBucket, TtlCache } from './limits.js';
import { explainStanding, type StandingState, type TemplateExplanation } from './templates.js';

export type DraftView =
  | { readonly status: 'ok'; readonly generatedBy: 'llm-draft'; readonly label: string; readonly summary: string; readonly nextSteps: readonly string[] }
  | { readonly status: 'unavailable'; readonly reason: string };

export interface ExplainAnswer {
  readonly key: string;
  readonly state: StandingState;
  readonly facts: readonly string[];
  readonly explanation: string;
  readonly generatedBy: 'template';
  readonly asOf: string;
  /** Present only when a draft was asked for. */
  readonly draft: DraftView | null;
}

export interface MemoAnswer {
  readonly key: string;
  readonly state: StandingState;
  readonly facts: readonly string[];
  readonly memo: ({ readonly label: string } & ReviewMemo) | { readonly status: 'unavailable'; readonly reason: string };
}

export type Outcome<T> =
  | { readonly ok: true; readonly status: number; readonly value: T }
  | { readonly ok: false; readonly status: number; readonly error: string; readonly message: string };

export interface BureauServiceOptions {
  readonly standing: StandingSource;
  /** The draft model; drafts are unavailable without it. */
  readonly model?: DraftModel;
  /** Model drafts per hour across all callers (default 30). */
  readonly draftsPerHour?: number;
  /** Model drafts per hour for one client, a public IPv6 client by its /48 (default 2). */
  readonly draftsPerClientPerHour?: number;
  /**
   * Review requests forwarded per hour, together, for the calls whose client is not passed on to the
   * indexer (a private-network caller, or no client named) (default 120).
   */
  readonly reviewsPerHour?: number;
  /** Review requests forwarded per hour for one client (default 5, the indexer's own limit). */
  readonly reviewsPerClientPerHour?: number;
  /** The claimant-only DRP-1 handler. */
  readonly drp: (req: Request) => Promise<Response>;
  readonly now?: () => number;
  readonly log?: Logger;
}

/** The client a call is made for; null or absent: unknown (only the shared limits apply). */
export type CallClient = ClientAddress | null | undefined;

/** The indexer call options that pass `client` on (nothing for a private or unknown client). */
function forwardFor(client: CallClient): CallOptions {
  return client?.address == null ? {} : { forwardedFor: client.address };
}

/**
 * The key of `client`'s share of the hour's drafts: its own key, but a public IPv6 client's /48,
 * because the drafts are one budget for everyone and a single site is often given a /48 (65 536
 * /64s).
 */
export function draftShareKey(client: ClientAddress): string {
  const n = client.address === null ? null : normalizeAddress(client.address);
  if (n === null || !n.address.includes(':')) return client.key;
  return `${n.address.split(':').slice(0, 3).join(':')}::/48`;
}

export const MemoRequestSchema = z.strictObject({ key: z.string().max(100), reason: z.string().trim().min(1).max(2000) });

const fail = (status: number, error: string, message: string): Outcome<never> => ({ ok: false, status, error, message });

function indexerFailure(e: unknown): Outcome<never> {
  if (e instanceof IncompleteStandingError) return fail(502, 'incomplete_standing', 'the standing record from the indexer is incomplete');
  if (e instanceof IndexerApiError) {
    if (e.code === 'invalid_response') return fail(502, 'indexer_invalid', 'the indexer answered outside its contract');
    if (e.status === 0 || e.status >= 500) return fail(503, 'indexer_unavailable', 'the standing index is unavailable; retry later');
    return fail(e.status, e.code, e.message);
  }
  throw e;
}

export class BureauService {
  readonly #o: BureauServiceOptions;
  readonly #now: () => number;
  readonly #log: Logger;
  readonly #drafts: HourlyBucket;
  readonly #clientDrafts: KeyedHourlyBucket;
  readonly #reviews: HourlyBucket;
  readonly #clientReviews: KeyedHourlyBucket;
  readonly #draftCache: TtlCache<DraftView>;

  constructor(opts: BureauServiceOptions) {
    this.#o = opts;
    this.#now = opts.now ?? Date.now;
    this.#log = opts.log ?? silentLogger;
    this.#drafts = new HourlyBucket(opts.draftsPerHour ?? 30, this.#now);
    this.#clientDrafts = new KeyedHourlyBucket(opts.draftsPerClientPerHour ?? 2, { now: this.#now });
    this.#reviews = new HourlyBucket(opts.reviewsPerHour ?? 120, this.#now);
    this.#clientReviews = new KeyedHourlyBucket(opts.reviewsPerClientPerHour ?? 5, { now: this.#now });
    this.#draftCache = new TtlCache({ maxEntries: 512, ttlMs: 3_600_000, now: this.#now });
  }

  async #facts(keyText: string, client: CallClient = null): Promise<Outcome<StandingFacts>> {
    const key = parseStandingKey(keyText);
    if (key === null) return fail(400, 'invalid_key', 'a standing key is a base58 owner account or 32 bytes of lowercase hex');
    try {
      return { ok: true, status: 200, value: standingFacts(key, await this.#o.standing.standing(key.key, forwardFor(client))) };
    } catch (e) {
      if (e instanceof IndexerApiError && e.status === 404) return { ok: true, status: 200, value: emptyFacts(key) };
      return indexerFailure(e);
    }
  }

  /** The deterministic explanation of a standing key, with an optional labelled draft. */
  async explain(keyText: string, opts: { readonly draft?: boolean; readonly signal?: AbortSignal; readonly client?: CallClient } = {}): Promise<Outcome<ExplainAnswer>> {
    const facts = await this.#facts(keyText, opts.client);
    if (!facts.ok) {
      this.#log('warn', 'explain refused', { error: facts.error });
      return facts;
    }
    const now = this.#now();
    const template = explainStanding(facts.value, now);
    const draft = opts.draft === true ? await this.#draft(template, opts.signal, opts.client) : null;
    this.#log('info', 'standing explained', { state: template.state, draft: draft?.status ?? 'none' });
    return {
      ok: true,
      status: 200,
      value: { key: facts.value.key, state: template.state, facts: template.facts, explanation: template.explanation, generatedBy: 'template', asOf: new Date(now).toISOString(), draft },
    };
  }

  async #draft(template: TemplateExplanation, signal: AbortSignal | undefined, client: CallClient): Promise<DraftView> {
    const model = this.#o.model;
    if (model === undefined) return { status: 'unavailable', reason: 'drafts_disabled' };
    const cacheKey = createHash('sha256').update(JSON.stringify([template.state, template.facts])).digest('hex');
    const cached = this.#draftCache.get(cacheKey);
    if (cached !== undefined) return cached;
    // The client's own share first, so one client cannot use every draft of the hour.
    if (client != null && !this.#clientDrafts.take(draftShareKey(client))) return { status: 'unavailable', reason: 'rate_limited' };
    if (!this.#drafts.take()) return { status: 'unavailable', reason: 'rate_limited' };
    const r = await draftExplanation(model, template, signal);
    if (!r.ok) {
      this.#log('warn', 'explanation draft unavailable', { reason: r.reason });
      return { status: 'unavailable', reason: r.reason };
    }
    const view: DraftView = { status: 'ok', generatedBy: 'llm-draft', label: EXPLANATION_DRAFT_LABEL, summary: r.value.summary, nextSteps: r.value.nextSteps };
    this.#draftCache.set(cacheKey, view);
    return view;
  }

  /**
   * Validates a review request and forwards it to the indexer: 202 `{ reviewId }`, or 200
   * `{ reviewId, existing: true }` when the key had used up its daily requests and the indexer
   * answered with its open one.
   */
  async requestReview(body: unknown, opts: { readonly client?: CallClient } = {}): Promise<Outcome<{ readonly reviewId: string; readonly existing?: true }>> {
    const parsed = reviewRequestSchema.safeParse(body);
    if (!parsed.success || parseStandingKey(parsed.data.key) === null) {
      return fail(400, 'invalid_review', 'a review request is { key, reason (1-2000 characters), contact? (at most 200) }');
    }
    const client = opts.client;
    if (client != null && !this.#clientReviews.take(client.key)) return fail(429, 'too_many_requests', 'too many review requests from this client; retry later');
    // A call the indexer counts against its own client needs no shared budget (see the header).
    if (client?.address == null && !this.#reviews.take()) return fail(429, 'too_many_requests', 'too many review requests; retry later');
    try {
      const answer = await this.#o.standing.requestReview(parsed.data, forwardFor(client));
      this.#log('info', 'review request forwarded', { existing: answer.existing === true });
      return answer.existing === true
        ? { ok: true, status: 200, value: { reviewId: answer.reviewId, existing: true } }
        : { ok: true, status: 202, value: { reviewId: answer.reviewId } };
    } catch (e) {
      const out = indexerFailure(e);
      this.#log('warn', 'review request not forwarded', { error: out.ok ? 'none' : out.error });
      return out;
    }
  }

  /** A non-binding memo for the human reviewer (the caller is the operator). */
  async reviewMemo(body: unknown, signal?: AbortSignal): Promise<Outcome<MemoAnswer>> {
    const parsed = MemoRequestSchema.safeParse(body);
    if (!parsed.success) return fail(400, 'invalid_request', 'a memo request is { key, reason }');
    const facts = await this.#facts(parsed.data.key);
    if (!facts.ok) return facts;
    const template = explainStanding(facts.value, this.#now());
    const base = { key: facts.value.key, state: template.state, facts: template.facts };
    if (this.#o.model === undefined) return { ok: true, status: 200, value: { ...base, memo: { status: 'unavailable', reason: 'drafts_disabled' } } };
    const r = await draftReviewMemo(this.#o.model, template, parsed.data.reason, signal);
    this.#log('info', 'review memo drafted', { state: template.state, outcome: r.ok ? 'ok' : r.reason });
    return {
      ok: true,
      status: 200,
      value: { ...base, memo: r.ok ? { label: MEMO_LABEL, ...r.value } : { status: 'unavailable', reason: r.reason } },
    };
  }

  /** The claimant-only DRP-1 route. */
  drp(req: Request): Promise<Response> {
    return this.#o.drp(req);
  }
}
