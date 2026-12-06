/**
 * Verifying AAuth agent tokens and the requests that present them, as an AAuth resource does
 * (AAuth Protocol draft -11 §11.3.4, §11.5.2, §5.3.3), for a fixed set of trusted issuers:
 *
 * 1. `Signature-Input`, `Signature` and `Signature-Key` are present, under one label;
 * 2. the signature covers `@method`, `@authority`, `@path` and `signature-key` (and `content-digest`
 *    when the request has a body, whose SHA-256 it must match);
 * 3. `created` is within 60 s of the verifier's clock;
 * 4. the key is presented as an agent token (`Signature-Key` scheme `jwt`);
 * 5. the token is `typ` `aa-agent+jwt`, `alg` `Ed25519`, from a trusted issuer, with `dwk`
 *    `aauth-agent.json`, signed by a key of that issuer's JWKS;
 * 6. it has not expired (no allowance) and was not issued more than 60 s ahead;
 * 7. `sub` is an agent identifier and `cnf.jwk` an Ed25519 public key with `alg` `Ed25519`;
 * 8. the HTTP signature verifies under `cnf.jwk`.
 *
 * The `concordium` claim (the badge the provider read on chain) is returned when it is well formed;
 * nothing here relies on it. Verified tokens are cached until they expire.
 */
import {
  AAUTH_AGENT_DWK,
  AAUTH_AGENT_TOKEN_TYP,
  AAUTH_JWS_ALG,
  AAUTH_SIGNATURE_WINDOW_S,
  base64urlDecode,
  bytesEqual,
  ed25519Verify,
  httpSignatureBase,
  sha256,
} from '@opentab/codec';
import { AAuthError } from './errors.js';
import { decodeJws } from './jws.js';
import { isServerIdentifier, ProviderKeys, type ProviderKeysOptions } from './provider.js';
import { isToken, parseDictionary, serializeInnerList, type SfInnerList } from './sfv.js';

/** The badge an agent token names, as the Concordium AAuth provider writes it. */
export interface ConcordiumClaim {
  /** CAIP-2 network, e.g. `ccd:4221332d34e1694168c2a0c0b3fd0f27`. */
  readonly network: string;
  /** The badge owner's account (Base58Check). */
  readonly owner: string;
  /** The badge's CAIP-19 id, `ccd:<network>/cis-2:<token address>`. */
  readonly badge: string;
  /** The CIS-8 key the agent signed with: its namespace and key type. */
  readonly cis8?: { readonly namespace: string; readonly keyType: string };
}

export interface AgentTokenClaims {
  readonly issuer: string;
  /** The agent identifier, `aauth:<local>@<domain>`. */
  readonly agent: string;
  readonly jti: string | null;
  /** Unix seconds. */
  readonly issuedAt: number;
  readonly expiresAt: number;
  /** `cnf.jwk`: the agent's Ed25519 public key (32 bytes). */
  readonly publicKey: Uint8Array;
  readonly concordium: ConcordiumClaim | null;
}

/** A request as received, with the authority its sender dialled (behind a proxy, the public one). */
export interface SignedRequest {
  readonly method: string;
  readonly authority: string;
  /** The path as received, percent-encoded. */
  readonly path: string;
  /** The query without `?`, or null. */
  readonly query: string | null;
  readonly headers: Headers;
  /** The body bytes; null or empty without a body. */
  readonly body: Uint8Array | null;
}

export interface VerifiedRequest {
  readonly token: AgentTokenClaims;
  /** The components the signature covers. */
  readonly covered: readonly string[];
  /** Unix seconds. */
  readonly created: number;
}

export interface AAuthVerifierOptions extends ProviderKeysOptions {
  /** The issuers whose tokens are accepted, exactly as their `iss` reads (e.g. `https://aauth-testnet.agentcards.site`). */
  readonly issuers: readonly string[];
  /** Require `content-digest` to be covered (and to match) on a request with a body. Default true. */
  readonly requireContentDigest?: boolean;
  /** Verified tokens kept, at most. Default 1024. */
  readonly maxCachedTokens?: number;
}

/** AAuth §5.2: `aauth:<local>@<domain>`; the local part is lower case here (whoami's rule, which the provider follows). */
const AGENT_ID_RE = /^aauth:[a-z0-9\-_+.]{1,255}@[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::[0-9]{1,5})?$/;
const REQUIRED = ['@method', '@authority', '@path', 'signature-key'] as const;
const DERIVED = new Set(['@method', '@authority', '@path', '@query']);

function claimString(o: Record<string, unknown>, k: string): string | null {
  const v = o[k];
  return typeof v === 'string' && v.length > 0 && v.length <= 512 ? v : null;
}

/** The `concordium` claim when it is well formed, else null. */
export function concordiumClaim(payload: Readonly<Record<string, unknown>>): ConcordiumClaim | null {
  const c = payload['concordium'];
  if (typeof c !== 'object' || c === null || Array.isArray(c)) return null;
  const o = c as Record<string, unknown>;
  const network = claimString(o, 'network');
  const owner = claimString(o, 'owner');
  const badge = claimString(o, 'badge');
  if (network === null || owner === null || badge === null) return null;
  const k = o['cis8'];
  let cis8: ConcordiumClaim['cis8'];
  if (typeof k === 'object' && k !== null && !Array.isArray(k)) {
    const ns = claimString(k as Record<string, unknown>, 'namespace');
    const kt = claimString(k as Record<string, unknown>, 'key_type');
    if (ns !== null && kt !== null) cis8 = { namespace: ns, keyType: kt };
  }
  return { network, owner, badge, ...(cis8 === undefined ? {} : { cis8 }) };
}

/** `cnf.jwk` as a 32-byte Ed25519 public key; null when it is not one AAuth allows. */
export function confirmationKey(payload: Readonly<Record<string, unknown>>): Uint8Array | null {
  const cnf = payload['cnf'];
  if (typeof cnf !== 'object' || cnf === null) return null;
  const jwk = (cnf as Record<string, unknown>)['jwk'];
  if (typeof jwk !== 'object' || jwk === null) return null;
  const j = jwk as Record<string, unknown>;
  if (j['kty'] !== 'OKP' || j['crv'] !== 'Ed25519' || j['alg'] !== AAUTH_JWS_ALG || typeof j['x'] !== 'string' || 'd' in j) return null;
  try {
    const x = base64urlDecode(j['x']);
    return x.length === 32 ? x : null;
  } catch {
    return null;
  }
}

export class AAuthVerifier {
  readonly issuers: readonly string[];
  readonly #providers: ReadonlyMap<string, ProviderKeys>;
  readonly #now: () => number;
  readonly #requireDigest: boolean;
  readonly #maxCached: number;
  readonly #tokens = new Map<string, AgentTokenClaims>();

  constructor(opts: AAuthVerifierOptions) {
    if (opts.issuers.length === 0) throw new AAuthError('unknown_issuer', 'an AAuth verifier needs at least one issuer');
    for (const iss of opts.issuers) {
      if (!isServerIdentifier(iss, { allowHttpLoopback: opts.allowHttpLoopback === true })) throw new AAuthError('unknown_issuer', `${iss} is not an AAuth server identifier`);
    }
    this.issuers = [...opts.issuers];
    this.#providers = new Map(opts.issuers.map((iss) => [iss, new ProviderKeys(iss, opts)]));
    this.#now = opts.now ?? Date.now;
    this.#requireDigest = opts.requireContentDigest ?? true;
    this.#maxCached = opts.maxCachedTokens ?? 1024;
  }

  /** Verifies an agent token (steps 5 to 7 of the module comment). Throws an AAuthError. */
  async verifyToken(token: string): Promise<AgentTokenClaims> {
    const nowS = Math.floor(this.#now() / 1000);
    const cached = this.#tokens.get(token);
    if (cached !== undefined) {
      if (cached.expiresAt > nowS) return cached;
      this.#tokens.delete(token);
      throw new AAuthError('token_expired', 'the agent token has expired');
    }
    const jws = decodeJws(token);
    const h = jws.header;
    if (h['typ'] !== AAUTH_AGENT_TOKEN_TYP) throw new AAuthError('unsupported_token', `the token's typ is not ${AAUTH_AGENT_TOKEN_TYP}`);
    if (h['alg'] !== AAUTH_JWS_ALG) throw new AAuthError('unsupported_token', `the token's alg is not ${AAUTH_JWS_ALG}`);
    if (typeof h['kid'] !== 'string' || h['kid'].length === 0 || h['kid'].length > 256) throw new AAuthError('unsupported_token', 'the token names no kid');
    if (h['crit'] !== undefined) throw new AAuthError('unsupported_token', 'the token has critical header parameters');
    const p = jws.payload;
    const iss = p['iss'];
    if (typeof iss !== 'string' || !this.#providers.has(iss)) throw new AAuthError('unknown_issuer', 'the token is not from a trusted issuer');
    if (p['dwk'] !== AAUTH_AGENT_DWK) throw new AAuthError('bad_claims', `the token's dwk is not ${AAUTH_AGENT_DWK}`);
    const key = await this.#providers.get(iss)!.key(h['kid']);
    if (key === null) throw new AAuthError('unknown_key', 'the issuer does not publish the key the token names');
    if (!ed25519Verify(jws.signature, jws.signingInput, key)) throw new AAuthError('bad_token_signature', "the token's signature does not verify");
    const exp = p['exp'];
    const iat = p['iat'];
    if (typeof exp !== 'number' || !Number.isSafeInteger(exp)) throw new AAuthError('bad_claims', 'the token has no exp');
    if (typeof iat !== 'number' || !Number.isSafeInteger(iat)) throw new AAuthError('bad_claims', 'the token has no iat');
    if (exp <= nowS) throw new AAuthError('token_expired', 'the agent token has expired');
    if (iat > nowS + AAUTH_SIGNATURE_WINDOW_S) throw new AAuthError('token_not_yet_valid', 'the agent token is issued in the future');
    const sub = p['sub'];
    if (typeof sub !== 'string' || !AGENT_ID_RE.test(sub)) throw new AAuthError('bad_claims', 'the token names no agent identifier');
    const publicKey = confirmationKey(p);
    if (publicKey === null) throw new AAuthError('bad_claims', "the token's cnf.jwk is not an Ed25519 key with alg Ed25519");
    const claims: AgentTokenClaims = {
      issuer: iss,
      agent: sub,
      jti: typeof p['jti'] === 'string' ? p['jti'] : null,
      issuedAt: iat,
      expiresAt: exp,
      publicKey,
      concordium: concordiumClaim(p),
    };
    if (this.#tokens.size >= this.#maxCached) {
      for (const [t, c] of this.#tokens) if (c.expiresAt <= nowS) this.#tokens.delete(t);
      if (this.#tokens.size >= this.#maxCached) this.#tokens.delete(this.#tokens.keys().next().value!);
    }
    this.#tokens.set(token, claims);
    return claims;
  }

  /** Verifies an AAuth-signed request (every step of the module comment). Throws an AAuthError. */
  async verifyRequest(req: SignedRequest): Promise<VerifiedRequest> {
    const sigInput = req.headers.get('signature-input');
    const sigValue = req.headers.get('signature');
    const sigKey = req.headers.get('signature-key');
    if (sigInput === null || sigValue === null || sigKey === null) throw new AAuthError('missing_signature', 'the request carries no AAuth signature');
    const keys = parseDictionary(sigKey);
    if (keys.size !== 1) throw new AAuthError('malformed_signature', 'Signature-Key must name exactly one signature');
    const [label, presented] = [...keys][0]!;
    if (presented.kind !== 'item' || !isToken(presented.value)) throw new AAuthError('malformed_signature', 'Signature-Key names no scheme');
    if (presented.value.token !== 'jwt') throw new AAuthError('unsupported_scheme', 'an agent presents its key to a resource as an agent token (scheme jwt)');
    const token = presented.params.get('jwt');
    if (typeof token !== 'string') throw new AAuthError('malformed_signature', 'Signature-Key carries no jwt parameter');
    const input = parseDictionary(sigInput).get(label);
    if (input === undefined || input.kind !== 'list') throw new AAuthError('malformed_signature', `Signature-Input has no inner list labelled ${label}`);
    const sig = parseDictionary(sigValue).get(label);
    if (sig === undefined || sig.kind !== 'item' || !(sig.value instanceof Uint8Array) || sig.value.length !== 64) {
      throw new AAuthError('malformed_signature', `Signature has no 64-byte signature labelled ${label}`);
    }
    const covered = this.#covered(input, req);
    const created = input.params.get('created');
    if (typeof created !== 'number') throw new AAuthError('malformed_signature', 'the signature has no created parameter');
    const nowS = Math.floor(this.#now() / 1000);
    if (Math.abs(nowS - created) > AAUTH_SIGNATURE_WINDOW_S) throw new AAuthError('stale_signature', `created is more than ${AAUTH_SIGNATURE_WINDOW_S} s from this clock`);
    const expires = input.params.get('expires');
    if (expires !== undefined && (typeof expires !== 'number' || expires <= nowS)) throw new AAuthError('stale_signature', 'the signature has expired');
    const claims = await this.verifyToken(token);
    let base: Uint8Array;
    try {
      base = httpSignatureBase(
        covered.map((c) => [c, this.#componentValue(c, req)] as const),
        serializeInnerList(input),
      );
    } catch (e) {
      if (e instanceof AAuthError) throw e;
      throw new AAuthError('malformed_signature', 'a covered component is not one line of visible ASCII');
    }
    if (!ed25519Verify(sig.value, base, claims.publicKey)) throw new AAuthError('bad_signature', 'the request signature does not verify under the token key');
    return { token: claims, covered, created };
  }

  /** The covered component names, after the coverage and digest checks. */
  #covered(input: SfInnerList, req: SignedRequest): string[] {
    const covered: string[] = [];
    for (const item of input.items) {
      if (typeof item.value !== 'string' || item.params.size > 0) throw new AAuthError('unsupported_component', 'components with parameters are not supported');
      const name = item.value;
      if (name.startsWith('@') ? !DERIVED.has(name) : !/^[a-z0-9-]{1,64}$/.test(name)) {
        throw new AAuthError('unsupported_component', `component ${JSON.stringify(name)} is not supported`);
      }
      if (covered.includes(name)) throw new AAuthError('malformed_signature', `component ${name} is listed twice`);
      covered.push(name);
    }
    const missing: string[] = REQUIRED.filter((c) => !covered.includes(c));
    const hasBody = req.body !== null && req.body.length > 0;
    if (hasBody && this.#requireDigest && !covered.includes('content-digest')) missing.push('content-digest');
    if (missing.length > 0) throw new AAuthError('missing_components', `the signature must cover ${missing.join(', ')}`);
    if (covered.includes('content-digest')) {
      const header = req.headers.get('content-digest');
      const digest = header === null ? undefined : parseDictionary(header).get('sha-256');
      if (digest === undefined || digest.kind !== 'item' || !(digest.value instanceof Uint8Array)) {
        throw new AAuthError('digest_mismatch', 'Content-Digest carries no sha-256 digest');
      }
      if (!bytesEqual(digest.value, sha256(req.body ?? new Uint8Array()))) throw new AAuthError('digest_mismatch', 'Content-Digest does not match the body');
    }
    return covered;
  }

  #componentValue(name: string, req: SignedRequest): string {
    switch (name) {
      case '@method':
        return req.method.toUpperCase();
      case '@authority':
        return req.authority.toLowerCase();
      case '@path':
        return req.path === '' ? '/' : req.path;
      case '@query':
        return `?${req.query ?? ''}`;
      default: {
        const v = req.headers.get(name);
        if (v === null) throw new AAuthError('missing_components', `the signature covers ${name}, which the request does not carry`);
        return v.trim();
      }
    }
  }
}
