/**
 * The hosted Concordium Agent Registry's REST check-badge,
 * `GET https://agent-registry-mcp.concordium.com/v1/check-badge/<badge>?network=testnet`, read with
 * plain fetch. `verify agents` needs only this one verdict, so it loads neither the MCP client nor
 * the cache of @opentab/registry's HostedRegistry. The badge is computed from the token id, so
 * nothing but a testnet CIS-8004 badge reaches the URL; an answer about another network or another
 * agent is refused. An HTTP 429 or 503 is waited out (its Retry-After, at most 10 s) and asked again
 * twice at most.
 */
import { agentBadge, HOSTED_NETWORK, HOSTED_REST_BASE, parseRetryAfter } from '@opentab/registry';
import { z } from 'zod';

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

export interface HostedBadgeVerdict {
  /** The URL asked. */
  readonly url: string;
  readonly badgeValid: boolean;
  /** SHA-256 of the card the service fetched (lowercase hex), when it says. */
  readonly cardSha256: string | null;
  /** The service's issues, as text. */
  readonly issues: readonly string[];
}

export interface CheckBadgeOptions {
  /** Default {@link HOSTED_REST_BASE}. */
  readonly restBase?: string;
  /** Requests after an HTTP 429 or 503. Default 2. */
  readonly retries?: number;
  /** Longest Retry-After waited out, ms; a longer one fails the check. Default 10 s. */
  readonly maxWaitMs?: number;
  /** Per request, ms. Default 15 s. */
  readonly timeoutMs?: number;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
}

const issueText = (i: unknown): string => (typeof i === 'string' ? i : JSON.stringify(i));

/** Asks the hosted check-badge about agent `tokenId`; throws when it cannot get a usable verdict. */
export async function hostedCheckBadge(fetchImpl: typeof fetch, tokenId: bigint, opts: CheckBadgeOptions = {}): Promise<HostedBadgeVerdict> {
  const badge = agentBadge(tokenId);
  const url = `${(opts.restBase ?? HOSTED_REST_BASE).replace(/\/+$/, '')}/v1/check-badge/${badge}?network=${HOSTED_NETWORK}`;
  const retries = opts.retries ?? 2;
  const maxWaitMs = opts.maxWaitMs ?? 10_000;
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (let attempt = 0; ; attempt++) {
    const res = await fetchImpl(url, { method: 'GET', headers: { accept: 'application/json' }, signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000) });
    if (res.status === 429 || res.status === 503) {
      await res.body?.cancel();
      const wait = parseRetryAfter(res.headers.get('retry-after'), now()) ?? 1_000;
      if (attempt >= retries || wait > maxWaitMs) throw new Error(`the hosted registry is rate limiting (HTTP ${res.status}); run again in ${Math.max(1, Math.ceil(wait / 1000))} s`);
      await sleep(wait);
      continue;
    }
    if (Number(res.headers.get('content-length') ?? '0') > MAX_VERDICT_BYTES) throw new Error(`${url}: the answer is larger than ${MAX_VERDICT_BYTES} bytes`);
    const body = new Uint8Array(await res.arrayBuffer());
    if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
    if (body.length > MAX_VERDICT_BYTES) throw new Error(`${url}: the answer is larger than ${MAX_VERDICT_BYTES} bytes`);
    let json: unknown;
    try {
      json = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
    } catch {
      throw new Error(`${url}: the answer is not JSON`);
    }
    const r = verdictSchema.safeParse(json);
    if (!r.success) throw new Error(`${url}: not a check-badge verdict (${r.error.issues[0]?.path.join('.') ?? ''} ${r.error.issues[0]?.message ?? ''})`);
    const v = r.data;
    if (v.network !== undefined && v.network !== HOSTED_NETWORK) throw new Error(`${url}: the verdict is for ${v.network}, not ${HOSTED_NETWORK}`);
    if (v.token_address !== undefined && v.token_address !== badge) throw new Error(`${url}: the verdict is for badge ${v.token_address}, not ${badge}`);
    if (v.token_id !== undefined && String(v.token_id) !== tokenId.toString()) throw new Error(`${url}: the verdict is for token ${v.token_id}, not ${tokenId}`);
    const sha = v.card_sha256?.toLowerCase() ?? null;
    return { url, badgeValid: v.badge_valid, cardSha256: sha !== null && /^[0-9a-f]{64}$/.test(sha) ? sha : null, issues: (v.issues ?? []).map(issueText) };
  }
}
