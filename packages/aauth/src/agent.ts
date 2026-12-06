/**
 * The agent side: an agent token for an OpenTab session key, from an AAuth agent provider, and the
 * signed headers that present it on a request.
 *
 * Enrolment (the Concordium AAuth provider's `POST /.well-known/aauth/enroll`): the agent signs a
 * POST with its key, presented inline (`Signature-Key: sig=hwk`), whose JSON body carries a random
 * nonce and an optional hint (`{"hint": {"badge": <CIS-8004 token id>}}`). The provider reads the
 * chain and issues a token only when the key has an Active CIS-8 binding to an account that owns a
 * live badge whose external reference is exactly this key. The token (`aa-agent+jwt`, one hour) is
 * checked here like any verifier would before it is used, and renewed by enrolling again when less
 * than five minutes remain (AAuth Bootstrap §8).
 *
 * The key never leaves its signer: keyd signs the enrolment and every request
 * (`signAAuthRequest`), and builds what it signs itself.
 */
import {
  aauthPartsFor,
  aauthSignatureHeaders,
  type AAuthSigningRequest,
  bytesEqual,
  sha256,
  toHex,
  utf8,
} from '@opentab/codec';
import { randomBytes } from 'node:crypto';
import { AAuthError } from './errors.js';
import { isServerIdentifier } from './provider.js';
import { type AgentTokenClaims, AAuthVerifier } from './verify.js';

/** What signs for the agent: keyd's buyer signer (`signAAuthRequest`), or a test key. */
export interface AAuthSigner {
  publicKey(): Promise<Uint8Array>;
  signAAuthRequest(request: AAuthSigningRequest): Promise<Uint8Array>;
}

/** Where the provider should look on chain. Only a hint: the provider checks every part of it. */
export interface EnrolmentHint {
  /** The CIS-8004 badge (token id) whose external reference is the key. */
  readonly badge?: bigint;
  /** The CIS-8 namespace the key is bound under. */
  readonly namespace?: string;
}

export interface AAuthAgentOptions {
  /** The provider's issuer, e.g. `https://aauth-testnet.agentcards.site`. */
  readonly provider: string;
  readonly signer: AAuthSigner;
  readonly hint?: EnrolmentHint;
  readonly fetch?: typeof fetch;
  /** ms clock. */
  readonly now?: () => number;
  /** Default `/.well-known/aauth/enroll`. */
  readonly enrollPath?: string;
  /** Renew a token with less than this left, seconds. Default 300 (Bootstrap §8). */
  readonly refreshBeforeS?: number;
  /** After a failed enrolment, wait this long before asking again, ms. Default 30 000. */
  readonly retryAfterMs?: number;
  /** Per-request timeout, ms. Default 15 000. */
  readonly timeoutMs?: number;
  /** TEST AND LOCAL ONLY: a provider on http://127.0.0.1 or http://localhost. */
  readonly allowHttpLoopback?: boolean;
  /** Checks each token before it is used. Default: a verifier trusting only `provider`. */
  readonly verifier?: AAuthVerifier;
  /** Told about each new token (for a log line); what it throws is ignored. */
  readonly onToken?: (token: AgentToken) => void;
}

export interface AgentToken {
  readonly token: string;
  readonly claims: AgentTokenClaims;
}

/** What a request to sign is made of. */
export interface RequestToSign {
  readonly method: string;
  readonly url: URL;
  /** The `Content-Type` sent with a body, or null. */
  readonly contentType: string | null;
  /** The body bytes, or null (or empty) without one. */
  readonly body: Uint8Array | null;
}

export const DEFAULT_ENROLL_PATH = '/.well-known/aauth/enroll';

/** The covered parts of a request, for `token` (null: the key inline, for enrolment). */
export function signingRequestFor(req: RequestToSign, token: string | null, created: number): AAuthSigningRequest {
  const hasBody = req.body !== null && req.body.length > 0;
  return {
    method: req.method.toUpperCase(),
    authority: req.url.host,
    path: req.url.pathname === '' ? '/' : req.url.pathname,
    query: req.url.search.length > 1 ? req.url.search.slice(1) : null,
    contentType: hasBody ? req.contentType : null,
    contentDigest: hasBody ? sha256(req.body!) : null,
    token,
    created,
  };
}

function jsonBody(res: Response, text: string): Record<string, unknown> {
  try {
    const v: unknown = JSON.parse(text);
    return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return { status: res.status };
  }
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.length <= 512 ? v : undefined);

export class AAuthAgent {
  readonly provider: string;
  readonly #signer: AAuthSigner;
  readonly #hint: EnrolmentHint;
  readonly #fetch: typeof fetch;
  readonly #now: () => number;
  readonly #enrollUrl: URL;
  readonly #refreshBeforeS: number;
  readonly #retryAfterMs: number;
  readonly #timeoutMs: number;
  readonly #verifier: AAuthVerifier;
  readonly #onToken: ((token: AgentToken) => void) | undefined;
  #current: AgentToken | null = null;
  #inflight: Promise<AgentToken> | null = null;
  #failure: { readonly at: number; readonly error: AAuthError } | null = null;

  constructor(opts: AAuthAgentOptions) {
    const allowHttpLoopback = opts.allowHttpLoopback === true;
    if (!isServerIdentifier(opts.provider, { allowHttpLoopback })) throw new AAuthError('unknown_issuer', `${opts.provider} is not an AAuth server identifier`);
    this.provider = opts.provider;
    this.#signer = opts.signer;
    this.#hint = opts.hint ?? {};
    this.#fetch = opts.fetch ?? fetch;
    this.#now = opts.now ?? Date.now;
    const path = opts.enrollPath ?? DEFAULT_ENROLL_PATH;
    if (!/^\/[!#-[\]-~]*$/.test(path)) throw new AAuthError('provider_metadata_invalid', 'the enrolment path must be an absolute path');
    this.#enrollUrl = new URL(path, opts.provider);
    this.#refreshBeforeS = opts.refreshBeforeS ?? 300;
    this.#retryAfterMs = opts.retryAfterMs ?? 30_000;
    this.#timeoutMs = opts.timeoutMs ?? 15_000;
    this.#onToken = opts.onToken;
    this.#verifier =
      opts.verifier ??
      new AAuthVerifier({
        issuers: [opts.provider],
        ...(opts.fetch === undefined ? {} : { fetch: opts.fetch }),
        ...(opts.now === undefined ? {} : { now: opts.now }),
        allowHttpLoopback,
      });
  }

  /**
   * A token to present: the current one while more than `refreshBeforeS` remain, else a new one.
   * One enrolment at a time; after a failure, the failure is answered again for `retryAfterMs`
   * (while a token that has not expired yet is still used).
   */
  async token(): Promise<AgentToken> {
    const nowMs = this.#now();
    const nowS = Math.floor(nowMs / 1000);
    const cur = this.#current;
    if (cur !== null && cur.claims.expiresAt - nowS > this.#refreshBeforeS) return cur;
    const failed = this.#failure;
    if (failed !== null && nowMs - failed.at < this.#retryAfterMs) {
      if (cur !== null && cur.claims.expiresAt > nowS + 5) return cur;
      throw failed.error;
    }
    this.#inflight ??= this.enroll()
      .then((t) => {
        this.#current = t;
        this.#failure = null;
        try {
          this.#onToken?.(t);
        } catch {
          // a log hook's error changes nothing
        }
        return t;
      })
      .catch((e: unknown) => {
        const error = e instanceof AAuthError ? e : new AAuthError('provider_unavailable', (e as Error).message ?? String(e));
        this.#failure = { at: this.#now(), error };
        throw error;
      })
      .finally(() => {
        this.#inflight = null;
      });
    try {
      return await this.#inflight;
    } catch (e) {
      if (cur !== null && cur.claims.expiresAt > Math.floor(this.#now() / 1000) + 5) return cur;
      throw e;
    }
  }

  /** One enrolment at the provider, uncached. Throws an AAuthError (`enrol_refused` carries the provider's status and reason). */
  async enroll(): Promise<AgentToken> {
    const hint: Record<string, unknown> = {};
    if (this.#hint.badge !== undefined) hint['badge'] = this.#hint.badge <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(this.#hint.badge) : this.#hint.badge.toString();
    if (this.#hint.namespace !== undefined) hint['namespace'] = this.#hint.namespace;
    // A random nonce: ed25519 signatures are deterministic, and the provider refuses a repeated one.
    const body = utf8(JSON.stringify({ nonce: toHex(new Uint8Array(randomBytes(16))), ...(Object.keys(hint).length === 0 ? {} : { hint }) }));
    const headers = await this.#signedHeaders({ method: 'POST', url: this.#enrollUrl, contentType: 'application/json', body }, null);
    let res: Response;
    try {
      res = await this.#fetch(this.#enrollUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json', ...headers },
        body,
        redirect: 'error',
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
    } catch {
      throw new AAuthError('provider_unavailable', `the provider ${this.provider} could not be reached`);
    }
    const text = (await res.text()).slice(0, 16_384);
    const json = jsonBody(res, text);
    if (res.status !== 200) {
      const reason = str(json['reason']) ?? str(json['error']);
      const detail = str(json['detail']);
      const sigError = res.headers.get('signature-error');
      if (res.status === 401 || res.status === 403 || res.status === 400 || res.status === 429) {
        const why = [reason, detail, sigError === null ? undefined : `Signature-Error: ${sigError.slice(0, 200)}`].filter((x) => x !== undefined).join('; ');
        throw new AAuthError('enrol_refused', `the provider refused the enrolment (${res.status}${why === '' ? '' : `: ${why}`})`, {
          status: res.status,
          ...(reason === undefined ? {} : { reason }),
        });
      }
      throw new AAuthError('provider_unavailable', `the provider answered ${res.status}${reason === undefined ? '' : ` (${reason})`}`, { status: res.status });
    }
    const token = json['agent_token'];
    if (typeof token !== 'string' || json['token_type'] !== 'aa-agent+jwt') throw new AAuthError('malformed_token', 'the provider answered no aa-agent+jwt token');
    const claims = await this.#verifier.verifyToken(token);
    if (claims.issuer !== this.provider) throw new AAuthError('bad_claims', 'the token is from another issuer');
    if (!bytesEqual(claims.publicKey, await this.#signer.publicKey())) throw new AAuthError('bad_claims', 'the token confirms another key');
    if (typeof json['agent'] === 'string' && json['agent'] !== claims.agent) throw new AAuthError('bad_claims', 'the token names another agent than the answer');
    return { token, claims };
  }

  /** The AAuth headers (`signature-input`, `signature`, `signature-key`, `content-digest`) for a request, presenting the current token. */
  async sign(req: RequestToSign): Promise<Record<string, string>> {
    const { token } = await this.token();
    return this.#signedHeaders(req, token);
  }

  async #signedHeaders(req: RequestToSign, token: string | null): Promise<Record<string, string>> {
    const request = signingRequestFor(req, token, Math.floor(this.#now() / 1000));
    let signature: Uint8Array;
    try {
      signature = await this.#signer.signAAuthRequest(request);
    } catch (e) {
      const code = (e as { code?: unknown }).code;
      throw new AAuthError('signer_refused', `the signer refused the AAuth request${typeof code === 'string' ? ` (${code})` : ''}: ${(e as Error).message ?? String(e)}`);
    }
    return aauthSignatureHeaders(aauthPartsFor(request, await this.#signer.publicKey()), signature);
  }
}
