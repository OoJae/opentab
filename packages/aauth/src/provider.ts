/**
 * An AAuth agent provider's published keys (AAuth Protocol §11.2, §11.4): `{issuer}/.well-known/
 * aauth-agent.json` names the `jwks_uri`, whose Ed25519 keys sign the provider's agent tokens.
 *
 * - The metadata's `issuer` must be byte for byte the issuer it was fetched for; `jwks_uri` must be https.
 * - Keys are cached: refetched at most once a minute (also for an unknown `kid`, which is how a
 *   rotation is picked up) and dropped after a day. A failed fetch is never cached; until the next
 *   attempt, keys fetched before keep serving.
 */
import { base64urlDecode } from '@opentab/codec';
import { AAuthError } from './errors.js';

export const AGENT_METADATA_PATH = '/.well-known/aauth-agent.json';
/** §11.4: refetch no more than once a minute. */
export const MIN_REFRESH_MS = 60_000;
/** §11.4: discard cached keys after 24 hours. */
export const MAX_KEY_AGE_MS = 24 * 3_600_000;
/** With no keys held, a failed fetch is tried again after this long. */
export const FAILED_RETRY_MS = 10_000;
/** Largest metadata or JWKS document read, in bytes. */
const MAX_DOCUMENT_BYTES = 64 * 1024;

/** A server identifier (AAuth §11.1.1): `https://` and a lower-case host, with no port, path, query or fragment. */
export function isServerIdentifier(value: string, opts: { readonly allowHttpLoopback?: boolean } = {}): boolean {
  if (/^https:\/\/[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(value) && value.length <= 260) return true;
  // Tests and local runs only: a provider on http://127.0.0.1:<port> or http://localhost:<port>.
  return opts.allowHttpLoopback === true && /^http:\/\/(?:127\.0\.0\.1|localhost)(?::[0-9]{1,5})?$/.test(value);
}

export interface ProviderKeysOptions {
  readonly fetch?: typeof fetch;
  /** ms clock. */
  readonly now?: () => number;
  /** Per-fetch timeout, ms. Default 10 000. */
  readonly timeoutMs?: number;
  /** TEST AND LOCAL ONLY: accept an http loopback issuer (and jwks_uri). */
  readonly allowHttpLoopback?: boolean;
}

async function readJson(res: Response, what: string): Promise<Record<string, unknown>> {
  const text = await res.text();
  if (text.length > MAX_DOCUMENT_BYTES) throw new AAuthError('provider_metadata_invalid', `${what} is over ${MAX_DOCUMENT_BYTES} bytes`);
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    throw new AAuthError('provider_metadata_invalid', `${what} is not JSON`);
  }
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new AAuthError('provider_metadata_invalid', `${what} is not a JSON object`);
  return v as Record<string, unknown>;
}

/** The Ed25519 keys of one provider's JWKS, by `kid`: only `kty` OKP, `crv` Ed25519, 32-byte `x`, `alg` Ed25519 if present. */
export function ed25519Keys(jwks: Record<string, unknown>): Map<string, Uint8Array> {
  const out = new Map<string, Uint8Array>();
  const keys = jwks['keys'];
  if (!Array.isArray(keys)) throw new AAuthError('provider_metadata_invalid', 'the JWKS has no keys array');
  for (const k of keys.slice(0, 32)) {
    if (typeof k !== 'object' || k === null) continue;
    const j = k as Record<string, unknown>;
    if (j['kty'] !== 'OKP' || j['crv'] !== 'Ed25519' || typeof j['kid'] !== 'string' || typeof j['x'] !== 'string') continue;
    if (j['alg'] !== undefined && j['alg'] !== 'Ed25519') continue;
    if (j['use'] !== undefined && j['use'] !== 'sig') continue;
    if ('d' in j) continue;
    let x: Uint8Array;
    try {
      x = base64urlDecode(j['x']);
    } catch {
      continue;
    }
    if (x.length === 32) out.set(j['kid'], x);
  }
  return out;
}

/** One provider's signing keys, fetched and cached as the module comment says. */
export class ProviderKeys {
  readonly issuer: string;
  readonly #fetch: typeof fetch;
  readonly #now: () => number;
  readonly #timeoutMs: number;
  readonly #allowHttp: boolean;
  #keys: Map<string, Uint8Array> | null = null;
  #fetchedAt = Number.NEGATIVE_INFINITY;
  #attemptedAt = Number.NEGATIVE_INFINITY;
  #inflight: Promise<void> | null = null;

  constructor(issuer: string, opts: ProviderKeysOptions = {}) {
    const allowHttp = opts.allowHttpLoopback === true;
    if (!isServerIdentifier(issuer, { allowHttpLoopback: allowHttp })) throw new AAuthError('unknown_issuer', `${issuer} is not an AAuth server identifier`);
    this.issuer = issuer;
    this.#fetch = opts.fetch ?? fetch;
    this.#now = opts.now ?? Date.now;
    this.#timeoutMs = opts.timeoutMs ?? 10_000;
    this.#allowHttp = allowHttp;
  }

  /** The key `kid` names, or null when the provider does not publish it. Throws `provider_unavailable` when no keys could ever be read. */
  async key(kid: string): Promise<Uint8Array | null> {
    const now = this.#now();
    if (this.#keys !== null && now - this.#fetchedAt >= MAX_KEY_AGE_MS) this.#keys = null;
    const known = this.#keys?.get(kid);
    if (known !== undefined) return known;
    // An unknown kid (a rotation) refetches at most once a minute; with no keys at all, a failed
    // fetch is tried again after 10 s, so a provider that is down is not asked on every request.
    const wait = this.#keys === null ? FAILED_RETRY_MS : MIN_REFRESH_MS;
    if (now - this.#attemptedAt >= wait) await this.#refresh();
    if (this.#keys === null) throw new AAuthError('provider_unavailable', `the keys of ${this.issuer} could not be read`);
    return this.#keys.get(kid) ?? null;
  }

  async #refresh(): Promise<void> {
    if (this.#inflight === null) {
      this.#attemptedAt = this.#now();
      this.#inflight = this.#load()
        .then((keys) => {
          this.#keys = keys;
          this.#fetchedAt = this.#now();
        })
        .catch(() => undefined)
        .finally(() => {
          this.#inflight = null;
        });
    }
    await this.#inflight;
  }

  async #get(url: string, what: string): Promise<Record<string, unknown>> {
    let res: Response;
    try {
      res = await this.#fetch(url, { headers: { accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(this.#timeoutMs) });
    } catch {
      throw new AAuthError('provider_unavailable', `${what} could not be fetched`);
    }
    if (res.status !== 200) {
      await res.body?.cancel().catch(() => undefined);
      throw new AAuthError('provider_unavailable', `${what} answered ${res.status}`);
    }
    return readJson(res, what);
  }

  /** Fetches the metadata and the JWKS. Throws an AAuthError. */
  async #load(): Promise<Map<string, Uint8Array>> {
    const meta = await this.#get(`${this.issuer}${AGENT_METADATA_PATH}`, 'the provider metadata');
    if (meta['issuer'] !== this.issuer) throw new AAuthError('provider_metadata_invalid', 'the metadata names another issuer');
    const jwksUri = meta['jwks_uri'];
    if (typeof jwksUri !== 'string' || !(jwksUri.startsWith('https://') || (this.#allowHttp && jwksUri.startsWith('http://')))) {
      throw new AAuthError('provider_metadata_invalid', 'the metadata has no https jwks_uri');
    }
    return ed25519Keys(await this.#get(jwksUri, 'the provider JWKS'));
  }

  /** Metadata and keys, read now (no cache): for checks that show what the provider publishes. */
  async describe(): Promise<{ readonly jwksUri: string; readonly kids: readonly string[] }> {
    const meta = await this.#get(`${this.issuer}${AGENT_METADATA_PATH}`, 'the provider metadata');
    if (meta['issuer'] !== this.issuer) throw new AAuthError('provider_metadata_invalid', 'the metadata names another issuer');
    const jwksUri = meta['jwks_uri'];
    if (typeof jwksUri !== 'string') throw new AAuthError('provider_metadata_invalid', 'the metadata has no jwks_uri');
    return { jwksUri, kids: [...ed25519Keys(await this.#get(jwksUri, 'the provider JWKS')).keys()] };
  }
}
