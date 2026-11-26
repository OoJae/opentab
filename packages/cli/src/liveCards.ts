/**
 * The live environment's agent-card fetch: https only, through @opentab/registry's SSRF-safe fetch
 * (the host resolved once and pinned to a public address, at most 64 KiB and 3 redirects; a refused
 * address or an oversized card is an answer, never retried). It is @opentab/onboard's
 * SafeCardFetcher without onboarding: live.ts imports this module on first use, so `verify agents`
 * fetches cards without loading onboarding or the MCP client.
 *
 * Unlike SafeCardFetcher's single 5 s attempt, a card is asked again after a transient failure
 * (verify/httpRetry.ts): a timeout, a connection or DNS error, HTTP 429 or 5xx. On a loaded machine
 * the TLS handshake alone can take seconds, and three consecutive `verify agents` runs gave 1, 3 and
 * 6 of 6 agents, every failure a card TIMEOUT at 5 s. Each attempt now has 15 s, and all of them end
 * by the command's deadline.
 */
import { parseRetryAfter, safeFetch, SafeFetchError, type SafeFetchErrorCode, type SafeFetchResponse } from '@opentab/registry';
import { type HttpAttempt, type HttpRetryOptions, retryHttp } from './verify/httpRetry.js';

/** Up to 4 attempts of 15 s each, waits of 0.5–1 s, 1–2 s and 2–4 s; 60 s in all without a deadline. */
export const CARD_RETRY = { attempts: 4, attemptTimeoutMs: 15_000, baseDelayMs: 1_000, maxDelayMs: 4_000, maxRetryAfterMs: 10_000, budgetMs: 60_000 } as const satisfies HttpRetryOptions;

/** safeFetch failures in transit; every other code (a blocked address, a bad URL, too large) is an answer. */
const TRANSIENT_CODES: ReadonlySet<SafeFetchErrorCode> = new Set(['TIMEOUT', 'NETWORK', 'DNS_FAILED']);

/**
 * One SSRF-safe GET with a time limit (safeFetch; tests pass a fake). `signal` aborts when the retry
 * loop abandons the attempt (it has not ended by its time limit), and should end the request.
 */
export type CardGet = (url: string, timeoutMs: number, signal: AbortSignal) => Promise<Pick<SafeFetchResponse, 'status' | 'headers' | 'body'>>;

export interface CardFetchOptions extends HttpRetryOptions {
  readonly get?: CardGet;
}

/** One attempt at the card at `url`, its failure classified for {@link retryHttp}. */
export async function cardAttempt(get: CardGet, url: string, timeoutMs: number, now: () => number, signal: AbortSignal = new AbortController().signal): Promise<HttpAttempt<Uint8Array>> {
  try {
    const res = await get(url, timeoutMs, signal);
    if (res.status === 200) return { ok: true, value: res.body };
    const transient = res.status === 429 || res.status >= 500;
    return { ok: false, transient, error: `HTTP ${res.status}`, retryAfterMs: transient ? parseRetryAfter(res.headers['retry-after'], now()) : undefined };
  } catch (err) {
    if (err instanceof SafeFetchError) return { ok: false, transient: TRANSIENT_CODES.has(err.code), error: err.message };
    return { ok: false, transient: false, error: `fetch failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/** A card, or why there is none; `outOfTime` when `deadlineAt` ended the retries (httpRetry.ts). */
export type CardFetchResult = { readonly ok: true; readonly body: Uint8Array } | { readonly ok: false; readonly error: string; readonly outOfTime?: true };

/** Fetches the card at an on-chain agent_uri (never throws). `opts.deadlineAt` bounds every attempt and wait. */
export async function fetchCard(url: string, opts: CardFetchOptions = {}): Promise<CardFetchResult> {
  if (!url.startsWith('https://')) return { ok: false, error: 'card URLs must be https' };
  const get: CardGet = opts.get ?? ((u, timeoutMs, signal) => safeFetch(u, { timeoutMs, signal }));
  const now = opts.now ?? Date.now;
  const r = await retryHttp((timeoutMs, signal) => cardAttempt(get, url, timeoutMs, now, signal), { ...CARD_RETRY, ...opts, now });
  if (r.ok) return { ok: true, body: r.value };
  return r.outOfTime === true ? { ok: false, error: r.error, outOfTime: true } : { ok: false, error: r.error };
}
