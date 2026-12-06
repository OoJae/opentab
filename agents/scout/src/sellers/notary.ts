/**
 * What Scout reads from Notary (agents/notary):
 *
 * - the free pass/fail lint over HTTP: `POST <NOTARY_URL>/v1/lint {token}` answering
 *   `{ pass, mode, failed: [ruleId], warnings: [ruleId] }` ({@link HttpNotary});
 * - the tab-paid detailed lint, bought like Meter's data: `POST /v1/lint/bulk {token}` (one card per
 *   call) answering a `LintReport`, every rule with its status, severity and message
 *   ({@link parseLintReport}). The body is built here from an in-scope token, never by the model.
 *
 * Answers are untrusted: they are size-capped and validated, the report must be about the token
 * asked for and agree with itself, its rule ids are only ever shown to a model inside a quoted
 * block, and the planner sees counts only. Messages are kept (cleaned, cut short) for the owner's
 * private detail file.
 */
import { sanitizeUntrusted } from '@opentab/agent-kit';
import { readBody } from '@opentab/client';
import { z } from 'zod';
import type { NotaryLint, NotaryPort } from '../ports.js';

const ruleId = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/);
const LintSchema = z.looseObject({
  pass: z.boolean(),
  mode: z.enum(['card', 'token', 'draft']),
  failed: z.array(ruleId).max(64),
  warnings: z.array(ruleId).max(64),
});

const MAX_BYTES = 64 * 1024;
const UTF8 = new TextDecoder('utf-8', { fatal: true });

export interface HttpNotaryOptions {
  readonly baseUrl: string;
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
  /** Attempts per lint, the first included, when Notary answers 429 or 503 (default 4). */
  readonly attempts?: number;
  /** The first wait after a 429 or 503 without `Retry-After`, doubling (default 1 s). */
  readonly baseDelayMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
}

/** Answers that mean "busy, ask again later": the free lint's shared limiter is full, or Notary is restarting. */
const BUSY_STATUSES = new Set([429, 503]);
/** Longest wait Scout honours from a `Retry-After` header. */
const MAX_RETRY_AFTER_MS = 10_000;

/** The wait a `Retry-After` header asks for (seconds), within {@link MAX_RETRY_AFTER_MS}; null when absent or unreadable. */
function retryAfterMs(header: string | null): number | null {
  if (header === null || !/^\d{1,6}$/.test(header.trim())) return null;
  return Math.min(MAX_RETRY_AFTER_MS, Number(header.trim()) * 1000);
}

/** {@link NotaryPort} over Notary's HTTP API. */
export class HttpNotary implements NotaryPort {
  readonly #base: string;
  readonly #fetch: typeof fetch;
  readonly #timeoutMs: number;
  readonly #attempts: number;
  readonly #baseDelayMs: number;
  readonly #sleep: (ms: number) => Promise<void>;

  constructor(opts: HttpNotaryOptions) {
    this.#base = opts.baseUrl.replace(/\/+$/, '');
    this.#fetch = opts.fetch ?? fetch;
    this.#timeoutMs = opts.timeoutMs ?? 10_000;
    this.#attempts = Math.max(1, opts.attempts ?? 4);
    this.#baseDelayMs = opts.baseDelayMs ?? 1_000;
    this.#sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  /**
   * Notary's free lint of `token`'s card. A 429 or 503 (Notary's free lint shares one limiter among
   * all callers) is asked again after a wait: the `Retry-After` it gives (at most 10 s), else 1 s
   * doubling, up to `attempts` in all.
   */
  async lint(token: bigint): Promise<NotaryLint> {
    let res: Response;
    for (let attempt = 1; ; attempt++) {
      res = await this.#fetch(`${this.#base}/v1/lint`, {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify({ token: token.toString() }),
        redirect: 'manual',
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
      if (!BUSY_STATUSES.has(res.status) || attempt >= this.#attempts) break;
      await res.body?.cancel().catch(() => undefined);
      await this.#sleep(retryAfterMs(res.headers.get('retry-after')) ?? this.#baseDelayMs * 2 ** (attempt - 1));
    }
    const body = await readBody(res, MAX_BYTES);
    if (!res.ok || body === null) throw new Error(`notary answered ${res.status}`);
    const parsed = LintSchema.safeParse(JSON.parse(UTF8.decode(body)));
    if (!parsed.success) throw new Error('notary answer does not match the lint schema');
    return { pass: parsed.data.pass, issues: [...parsed.data.failed.map((id) => `failed: ${id}`), ...parsed.data.warnings.map((id) => `warning: ${id}`)] };
  }
}

/** What Scout buys from a Notary seller: the detailed lint of one agent's registered card. */
export const NOTARY_QUERY_KINDS = ['lint_report'] as const;
export type NotaryQueryKind = (typeof NOTARY_QUERY_KINDS)[number];

/** The JSON body of a paid lint of `token`'s registered card. */
export function lintRequestBody(token: bigint): string {
  return JSON.stringify({ token: token.toString() });
}

const ruleResult = z.looseObject({
  id: ruleId,
  status: z.enum(['pass', 'fail', 'skip']),
  severity: z.enum(['error', 'warn']),
  message: z.string().max(4096),
});
/** Notary's `LintReport` in token mode (agents/notary `src/lint.ts`). */
const LintReportSchema = z.looseObject({
  pass: z.boolean(),
  mode: z.literal('token'),
  token: z.string().regex(/^(0|[1-9][0-9]{0,19})$/),
  failed: z.array(ruleId).max(64),
  warnings: z.array(ruleId).max(64),
  results: z.array(ruleResult).min(1).max(64),
});

/** Longest rule message kept for the owner's detail file. */
const MAX_MESSAGE_CHARS = 200;

function cleanMessage(s: string): string {
  const one = sanitizeUntrusted(s).replace(/\s+/g, ' ').trim();
  return one.length <= MAX_MESSAGE_CHARS ? one : `${one.slice(0, MAX_MESSAGE_CHARS - 1)}…`;
}

const sameIds = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && [...a].sort().join('\n') === [...b].sort().join('\n');

export type LintReportParse =
  | { readonly ok: true; readonly lint: NotaryLint; readonly summary: Record<string, number> }
  | { readonly ok: false; readonly error: string };

/**
 * Validates a 200 body of `POST /v1/lint/bulk {token}`: Notary's report in token mode, about the
 * agent asked for, whose failed and warning lists are exactly its failed `error` and `warn` rules,
 * and which passes exactly when no `error` rule failed. Returns the lint as evidence (failed rules
 * with their cleaned messages, then warnings) and counts for the planner.
 */
export function parseLintReport(token: bigint, body: Uint8Array): LintReportParse {
  let json: unknown;
  try {
    json = JSON.parse(UTF8.decode(body));
  } catch {
    return { ok: false, error: 'not_json' };
  }
  const p = LintReportSchema.safeParse(json);
  if (!p.success) return { ok: false, error: 'schema_mismatch' };
  const r = p.data;
  if (r.token !== token.toString()) return { ok: false, error: 'wrong_agent' };
  const failedRules = r.results.filter((x) => x.status === 'fail' && x.severity === 'error');
  const warnRules = r.results.filter((x) => x.status === 'fail' && x.severity === 'warn');
  const consistent =
    sameIds(r.failed, failedRules.map((x) => x.id)) && sameIds(r.warnings, warnRules.map((x) => x.id)) && r.pass === (r.failed.length === 0) && new Set(r.results.map((x) => x.id)).size === r.results.length;
  if (!consistent) return { ok: false, error: 'inconsistent_report' };
  return {
    ok: true,
    lint: { pass: r.pass, issues: [...failedRules.map((x) => `failed: ${x.id}: ${cleanMessage(x.message)}`), ...warnRules.map((x) => `warning: ${x.id}`)], detailed: true },
    summary: { pass: r.pass ? 1 : 0, failedRules: failedRules.length, warnings: warnRules.length, rulesChecked: r.results.filter((x) => x.status !== 'skip').length },
  };
}
