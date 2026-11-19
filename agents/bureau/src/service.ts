/**
 * The Bureau's work, independent of transport (the HTTP routes and the A2A skills both call it):
 *
 * - `explain`: deterministic facts and template from the indexer's standing record, plus an
 *   optional labelled model draft (rate limited, cached per set of facts);
 * - `requestReview`: validated intake forwarded to the indexer's `POST /v1/review`;
 * - `reviewMemo`: a non-binding model memo for the human reviewer (operator only);
 * - `drp`: the claimant-only DRP-1 route of @opentab/drp.
 *
 * The Bureau holds no keys. Logs carry outcome codes and states, never a standing key, a
 * requester's reason or contact.
 */
import { createHash } from 'node:crypto';
import { type Logger, silentLogger } from '@opentab/agent-kit';
import { IndexerApiError, reviewRequestSchema } from '@opentab/indexer-client';
import { z } from 'zod';
import { type DraftModel, draftExplanation, draftReviewMemo, EXPLANATION_DRAFT_LABEL, MEMO_LABEL, type ReviewMemo } from './drafts.js';
import { emptyFacts, IncompleteStandingError, parseStandingKey, type StandingFacts, standingFacts, type StandingSource } from './facts.js';
import { HourlyBucket, TtlCache } from './limits.js';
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
  /** Review requests forwarded per hour (default 120). */
  readonly reviewsPerHour?: number;
  /** The claimant-only DRP-1 handler. */
  readonly drp: (req: Request) => Promise<Response>;
  readonly now?: () => number;
  readonly log?: Logger;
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
  readonly #reviews: HourlyBucket;
  readonly #draftCache: TtlCache<DraftView>;

  constructor(opts: BureauServiceOptions) {
    this.#o = opts;
    this.#now = opts.now ?? Date.now;
    this.#log = opts.log ?? silentLogger;
    this.#drafts = new HourlyBucket(opts.draftsPerHour ?? 30, this.#now);
    this.#reviews = new HourlyBucket(opts.reviewsPerHour ?? 120, this.#now);
    this.#draftCache = new TtlCache({ maxEntries: 512, ttlMs: 3_600_000, now: this.#now });
  }

  async #facts(keyText: string): Promise<Outcome<StandingFacts>> {
    const key = parseStandingKey(keyText);
    if (key === null) return fail(400, 'invalid_key', 'a standing key is a base58 owner account or 32 bytes of lowercase hex');
    try {
      return { ok: true, status: 200, value: standingFacts(key, await this.#o.standing.standing(key.key)) };
    } catch (e) {
      if (e instanceof IndexerApiError && e.status === 404) return { ok: true, status: 200, value: emptyFacts(key) };
      return indexerFailure(e);
    }
  }

  /** The deterministic explanation of a standing key, with an optional labelled draft. */
  async explain(keyText: string, opts: { readonly draft?: boolean; readonly signal?: AbortSignal } = {}): Promise<Outcome<ExplainAnswer>> {
    const facts = await this.#facts(keyText);
    if (!facts.ok) {
      this.#log('warn', 'explain refused', { error: facts.error });
      return facts;
    }
    const now = this.#now();
    const template = explainStanding(facts.value, now);
    const draft = opts.draft === true ? await this.#draft(template, opts.signal) : null;
    this.#log('info', 'standing explained', { state: template.state, draft: draft?.status ?? 'none' });
    return {
      ok: true,
      status: 200,
      value: { key: facts.value.key, state: template.state, facts: template.facts, explanation: template.explanation, generatedBy: 'template', asOf: new Date(now).toISOString(), draft },
    };
  }

  async #draft(template: TemplateExplanation, signal: AbortSignal | undefined): Promise<DraftView> {
    const model = this.#o.model;
    if (model === undefined) return { status: 'unavailable', reason: 'drafts_disabled' };
    const cacheKey = createHash('sha256').update(JSON.stringify([template.state, template.facts])).digest('hex');
    const cached = this.#draftCache.get(cacheKey);
    if (cached !== undefined) return cached;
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

  /** Validates a review request and forwards it to the indexer. */
  async requestReview(body: unknown): Promise<Outcome<{ readonly reviewId: string }>> {
    const parsed = reviewRequestSchema.safeParse(body);
    if (!parsed.success || parseStandingKey(parsed.data.key) === null) {
      return fail(400, 'invalid_review', 'a review request is { key, reason (1-2000 characters), contact? (at most 200) }');
    }
    if (!this.#reviews.take()) return fail(429, 'too_many_requests', 'too many review requests; retry later');
    try {
      const { reviewId } = await this.#o.standing.requestReview(parsed.data);
      this.#log('info', 'review request forwarded', {});
      return { ok: true, status: 202, value: { reviewId } };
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
