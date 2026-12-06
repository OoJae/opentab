/**
 * The hosted Concordium Agent Registry's REST check-badge,
 * `GET https://agent-registry-mcp.concordium.com/v1/check-badge/<badge>?network=testnet`, read with
 * plain fetch. `verify agents` needs only this one verdict, so it loads neither the MCP client nor
 * the cache of @opentab/registry's HostedRegistry. The badge is computed from the token id, so
 * nothing but a testnet CIS-8004 badge reaches the URL; an answer about another network or another
 * agent is refused.
 *
 * A failure in transit (no answer in time, a connection error), an HTTP 429 or 5xx, and a verdict
 * that only says the service's own chain read failed ({@link chainLookupFailure}) are asked again
 * (httpRetry.ts): after the service's Retry-After (at most 10 s), else after a short backoff, four
 * requests at most, each within 15 s. With `deadlineAt` (the command's start + `--timeout`), every
 * request and every wait ends by then, and a check the deadline ended throws an OutOfTimeError
 * (deadline.ts): the agent is then "not checked", not failed. When the retries end any other way on
 * such failures (four attempts, the 60 s budget, a Retry-After over 10 s), it throws a
 * HostedUnavailableError: the service never answered, and `verify agents` reports the badge check
 * "not checked" while the agent's other checks still decide it. An answer that is not a verdict
 * for this badge (another network or agent, not JSON, a 404) is an Error, and fails the check.
 *
 * The verdict is parsed here, not with @opentab/registry's parseHostedBadgeCheck: that parser lives
 * in hosted.ts, beside the MCP client, and importing it puts hosted.ts and its top-level
 * `@modelcontextprotocol/sdk` imports on the `verify agents` path of the published bundle (checked
 * by building it; build/build.test.ts asserts that `verify agents` does not load the MCP SDK). This
 * one refuses what that parser refuses (another network, a `badge_valid` that is not a boolean, a
 * malformed token id or address), bounds every field, and also checks that the verdict is about the
 * badge and token id asked.
 */
import { agentBadge, HOSTED_NETWORK, HOSTED_REST_BASE, parseRetryAfter } from '@opentab/registry';
import { z } from 'zod';
import { OutOfTimeError } from './deadline.js';
import { fetchErrorText, type HttpAttempt, type HttpRetryOptions, retryHttp } from './httpRetry.js';
import { type HostedBadgeVerdict, HostedUnavailableError } from './hostedVerdict.js';

/** Largest verdict accepted, bytes (a verdict is about 2 KiB). */
const MAX_VERDICT_BYTES = 256 * 1024;

const verdictSchema = z
  .object({
    badge_valid: z.boolean(),
    token_id: z.union([z.number().int().nonnegative(), z.string().max(32)]).optional(),
    token_address: z.string().max(128).optional(),
    network: z.string().max(32).optional(),
    card_sha256: z.string().max(128).nullable().optional(),
    issues: z.array(z.unknown()).max(1000).optional(),
  })
  .loose();

export type { HostedBadgeVerdict };

/** Four requests at most, each within 15 s; a Retry-After up to 10 s is waited out, else 0.5–1 s, 1–2 s, then 2–4 s. */
export const CHECK_BADGE_RETRY = { attempts: 4, attemptTimeoutMs: 15_000, baseDelayMs: 1_000, maxDelayMs: 4_000, maxRetryAfterMs: 10_000 } as const satisfies HttpRetryOptions;

export interface CheckBadgeOptions extends Pick<HttpRetryOptions, 'deadlineAt' | 'now' | 'sleep' | 'random'> {
  /** Default {@link HOSTED_REST_BASE}. */
  readonly restBase?: string;
  /** Requests after the first. Default 3. */
  readonly retries?: number;
  /** Longest Retry-After waited out, ms; a longer one fails the check. Default 10 s. */
  readonly maxWaitMs?: number;
  /** Per request, ms (cut to the time left before `deadlineAt`). Default 15 s. */
  readonly timeoutMs?: number;
  /** The signal that ends one request after `ms`. Default AbortSignal.timeout (tests record `ms`). */
  readonly timeoutSignal?: (ms: number) => AbortSignal;
}

const issueText = (i: unknown): string => (typeof i === 'string' ? i : JSON.stringify(i));

/**
 * The service answers `badge_valid: false` when its own read of the chain failed, with an issue like
 * `{"field":"on_chain","message":"on-chain lookup failed: chain RPC failed: … 502 Bad Gateway"}`
 * (seen live, 25 Nov 2026, for an agent whose every on-chain check passed). That says nothing about
 * the badge, so it is asked again like a 5xx; the message, when it is the last answer.
 */
export function chainLookupFailure(issues: readonly unknown[]): string | null {
  for (const i of issues) {
    if (typeof i !== 'object' || i === null) continue;
    const { field, message } = i as { field?: unknown; message?: unknown };
    if (field === 'on_chain' && typeof message === 'string' && /^on-chain lookup failed\b/i.test(message)) return message;
  }
  return null;
}

const clip = (s: string, n: number): string => (s.length <= n ? s : `${s.slice(0, n)}…`);

/** An answer that is not a verdict for this badge: final, never asked again. */
const refused = (error: string): HttpAttempt<HostedBadgeVerdict> => ({ ok: false, transient: false, error });

/** Reads one answer of the check-badge into a verdict about `badge` (token `tokenId`). */
function readVerdict(url: string, body: Uint8Array, badge: string, tokenId: bigint): HttpAttempt<HostedBadgeVerdict> {
  if (body.length > MAX_VERDICT_BYTES) return refused(`${url}: the answer is larger than ${MAX_VERDICT_BYTES} bytes`);
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
  } catch {
    return refused(`${url}: the answer is not JSON`);
  }
  const r = verdictSchema.safeParse(json);
  if (!r.success) return refused(`${url}: not a check-badge verdict (${r.error.issues[0]?.path.join('.') ?? ''} ${r.error.issues[0]?.message ?? ''})`);
  const v = r.data;
  if (v.network !== undefined && v.network !== HOSTED_NETWORK) return refused(`${url}: the verdict is for ${v.network}, not ${HOSTED_NETWORK}`);
  if (v.token_address !== undefined && v.token_address !== badge) return refused(`${url}: the verdict is for badge ${v.token_address}, not ${badge}`);
  if (v.token_id !== undefined && String(v.token_id) !== tokenId.toString()) return refused(`${url}: the verdict is for token ${v.token_id}, not ${tokenId}`);
  const lookup = v.badge_valid ? null : chainLookupFailure(v.issues ?? []);
  if (lookup !== null) return { ok: false, transient: true, error: `${url}: the service could not read the chain (${clip(lookup, 200)})` };
  const sha = v.card_sha256?.toLowerCase() ?? null;
  return { ok: true, value: { url, badgeValid: v.badge_valid, cardSha256: sha !== null && /^[0-9a-f]{64}$/.test(sha) ? sha : null, issues: (v.issues ?? []).map(issueText) } };
}

/** One request to the check-badge, its failure classified for {@link retryHttp}. */
async function askOnce(
  fetchImpl: typeof fetch,
  url: string,
  badge: string,
  tokenId: bigint,
  timeoutMs: number,
  abandoned: AbortSignal,
  opts: { readonly now: () => number; readonly timeoutSignal: (ms: number) => AbortSignal },
): Promise<HttpAttempt<HostedBadgeVerdict>> {
  // The signal also bounds reading the body; `abandoned` ends a request retryHttp gave up on.
  const signal = AbortSignal.any([opts.timeoutSignal(timeoutMs), abandoned]);
  let res: Response;
  try {
    res = await fetchImpl(url, { method: 'GET', headers: { accept: 'application/json' }, signal });
  } catch (err) {
    return { ok: false, transient: true, error: `${url}: ${fetchErrorText(err, timeoutMs)}` };
  }
  if (res.status === 429 || res.status >= 500) {
    await res.body?.cancel().catch(() => undefined);
    const busy = res.status === 429 || res.status === 503;
    return { ok: false, transient: true, error: busy ? `the hosted registry is rate limiting (HTTP ${res.status})` : `${url}: HTTP ${res.status}`, retryAfterMs: parseRetryAfter(res.headers.get('retry-after'), opts.now()) };
  }
  if (Number(res.headers.get('content-length') ?? '0') > MAX_VERDICT_BYTES) {
    await res.body?.cancel().catch(() => undefined);
    return refused(`${url}: the answer is larger than ${MAX_VERDICT_BYTES} bytes`);
  }
  let body: Uint8Array;
  try {
    body = new Uint8Array(await res.arrayBuffer());
  } catch (err) {
    return { ok: false, transient: true, error: `${url}: ${fetchErrorText(err, timeoutMs)}` };
  }
  if (!res.ok) return refused(`${url}: HTTP ${res.status}`);
  return readVerdict(url, body, badge, tokenId);
}

/**
 * Asks the hosted check-badge about agent `tokenId`; throws when it cannot get a usable verdict in
 * time (an {@link OutOfTimeError} when `deadlineAt` ended the retries).
 */
export async function hostedCheckBadge(fetchImpl: typeof fetch, tokenId: bigint, opts: CheckBadgeOptions = {}): Promise<HostedBadgeVerdict> {
  const badge = agentBadge(tokenId);
  const url = `${(opts.restBase ?? HOSTED_REST_BASE).replace(/\/+$/, '')}/v1/check-badge/${badge}?network=${HOSTED_NETWORK}`;
  const now = opts.now ?? Date.now;
  const timeoutSignal = opts.timeoutSignal ?? ((ms: number) => AbortSignal.timeout(ms));
  const r = await retryHttp((timeoutMs, abandoned) => askOnce(fetchImpl, url, badge, tokenId, timeoutMs, abandoned, { now, timeoutSignal }), {
    ...CHECK_BADGE_RETRY,
    attempts: (opts.retries ?? CHECK_BADGE_RETRY.attempts - 1) + 1,
    attemptTimeoutMs: opts.timeoutMs ?? CHECK_BADGE_RETRY.attemptTimeoutMs,
    maxRetryAfterMs: opts.maxWaitMs ?? CHECK_BADGE_RETRY.maxRetryAfterMs,
    deadlineAt: opts.deadlineAt,
    label: url,
    now,
    ...(opts.sleep === undefined ? {} : { sleep: opts.sleep }),
    ...(opts.random === undefined ? {} : { random: opts.random }),
  });
  if (!r.ok) throw r.outOfTime === true ? new OutOfTimeError(r.error) : r.unavailable === true ? new HostedUnavailableError(r.error) : new Error(r.error);
  return r.value;
}
