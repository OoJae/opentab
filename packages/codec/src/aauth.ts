/**
 * AAuth request signatures (AAuth Protocol draft -11 §11.3, over RFC 9421 HTTP Message Signatures
 * and the HTTP Signature Keys draft): the signature base an agent's key signs, and the header
 * values that carry it.
 *
 * An OpenTab buyer may present an AAuth agent token for its session key (opt-in; see
 * `@opentab/aauth`). keyd signs the base for it (`signAAuthRequest`), and keyd builds the base
 * itself from typed parts, so the bytes it signs always start with `"@method": `. No ccd-tab
 * message (`CCD-TAB/v1/…`), CIS-8 canonical message (`CIS-8/v1/…`), agent card signing input
 * (`eyJ…`) or EIP-191 digest input (`\x19Ethereum…`) starts that way: an AAuth signature can never
 * be taken for any of them, nor one of them for an AAuth signature.
 *
 * The forms are the ones the reference AAuth SDK (`@aauth/agent`, `@hellocoop/httpsig`) sends and
 * the Concordium AAuth provider and the reference resource (`whoami`) accept:
 *
 *   Signature-Input: sig=("@method" "@authority" "@path" "content-type" "content-digest" "signature-key");created=1795734518
 *   Signature:       sig=:<base64 of the 64-byte ed25519 signature>:
 *   Signature-Key:   sig=hwk;alg="Ed25519";kty="OKP";crv="Ed25519";x="<base64url key>"     (enrolment)
 *                    sig=jwt;jwt="<agent token>"                                           (every other request)
 *   Content-Digest:  sha-256=:<base64 of SHA-256(body)>:                                    (with a body)
 *
 * `@query` is covered too when the request has a query (AAuth requires only `@method`,
 * `@authority`, `@path` and `signature-key`; covering more is allowed).
 */
import { base64urlEncode } from './agentCard.js';
import { ascii, CodecError } from './bytes.js';

/** The signature label every AAuth header uses here. */
export const AAUTH_SIGNATURE_LABEL = 'sig';
/** JOSE `typ` of an AAuth agent token. */
export const AAUTH_AGENT_TOKEN_TYP = 'aa-agent+jwt';
/** The fully specified JOSE `alg` AAuth uses for ed25519 (RFC 9864); the polymorphic `EdDSA` is not allowed. */
export const AAUTH_JWS_ALG = 'Ed25519';
/** The `dwk` claim of an agent token: the provider metadata document's name under `/.well-known/`. */
export const AAUTH_AGENT_DWK = 'aauth-agent.json';
/** AAuth §11.3.4: a signature's `created` must be within this many seconds of the verifier's clock. */
export const AAUTH_SIGNATURE_WINDOW_S = 60;
/** Largest agent token a signature carries, in characters. */
export const MAX_AAUTH_TOKEN_CHARS = 8192;

/** How the signing key is presented: inline (`hwk`, enrolment only) or by an agent token (`jwt`). */
export type AAuthSignatureKey =
  | { readonly scheme: 'hwk'; readonly publicKey: Uint8Array }
  | { readonly scheme: 'jwt'; readonly token: string };

/** What an AAuth request signature covers, except the key. */
interface AAuthRequestFields {
  /** Upper-case method, e.g. `GET`. */
  readonly method: string;
  /** The target's host as dialled, lower case, with the port only when it is not the default. */
  readonly authority: string;
  /** The absolute path as sent (percent-encoded), starting with `/`. */
  readonly path: string;
  /** The query without its `?`, or null when the request has none. */
  readonly query: string | null;
  /** The `Content-Type` sent, covered when not null (a request with a body should send one). */
  readonly contentType: string | null;
  /** SHA-256 of the body (32 bytes), covered as `Content-Digest` when not null; null without a body. */
  readonly contentDigest: Uint8Array | null;
  /** Unix seconds. */
  readonly created: number;
}

/** What an AAuth request signature covers. */
export interface AAuthRequestParts extends AAuthRequestFields {
  readonly signatureKey: AAuthSignatureKey;
}

/**
 * What a caller asks keyd to sign (`signAAuthRequest`): the request, and the agent token to present,
 * or null to present the key inline (`hwk`, for enrolment at the provider). keyd puts its own key in
 * an `hwk` presentation, so a caller can never have it present another key.
 */
export interface AAuthSigningRequest extends AAuthRequestFields {
  readonly token: string | null;
}

/** The parts a signer with `publicKey` signs for `request`. */
export function aauthPartsFor(request: AAuthSigningRequest, publicKey: Uint8Array): AAuthRequestParts {
  const { token, ...fields } = request;
  return { ...fields, signatureKey: token === null ? { scheme: 'hwk', publicKey } : { scheme: 'jwt', token } };
}

// ---------------------------------------------------------------------------
// base64 (RFC 4648 §4, padded): RFC 8941 byte sequences

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const B64_INDEX: ReadonlyMap<string, number> = new Map([...B64].map((c, i) => [c, i]));

export function base64Encode(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const n = ((bytes[i] ?? 0) << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
    const left = bytes.length - i;
    out += B64[(n >> 18) & 63]! + B64[(n >> 12) & 63]!;
    out += left > 1 ? B64[(n >> 6) & 63]! : '=';
    out += left > 2 ? B64[n & 63]! : '=';
  }
  return out;
}

/** Decodes padded base64. Refuses any other character, a wrong length or padding, and non-zero trailing bits. */
export function base64Decode(text: string): Uint8Array {
  if (text.length % 4 !== 0) throw new CodecError('invalid base64 length');
  const pad = text.endsWith('==') ? 2 : text.endsWith('=') ? 1 : 0;
  const body = text.slice(0, text.length - pad);
  const out = new Uint8Array((text.length / 4) * 3 - pad);
  let acc = 0;
  let bits = 0;
  let o = 0;
  for (const c of body) {
    const v = B64_INDEX.get(c);
    if (v === undefined) throw new CodecError('invalid base64 character');
    acc = ((acc << 6) | v) & 0xffffff;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[o++] = (acc >> bits) & 0xff;
    }
  }
  if ((acc & ((1 << bits) - 1)) !== 0) throw new CodecError('base64 has non-zero trailing bits');
  return out;
}

// ---------------------------------------------------------------------------
// Checks on every part: each becomes one line of the base, so none may break a line

const METHOD_RE = /^[A-Z]{1,16}$/;
/** A DNS name or IPv4 literal in lower case, with an optional port. */
const AUTHORITY_RE = /^(?=.{1,260}$)[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::[0-9]{1,5})?$/;
/** Visible ASCII without `"` and `\` (a percent-encoded URL never needs them). */
const PATH_RE = /^\/[!#-[\]-~]{0,4095}$/;
const QUERY_RE = /^[!#-[\]-~]{0,4096}$/;
/** A media type: visible ASCII and spaces, no `"` or `\` (keyd signs only what this allows). */
const CONTENT_TYPE_RE = /^[!#-[\]-~][ !#-[\]-~]{0,254}$/;
const JWS_RE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

/** Throws a CodecError unless every part is well formed (the checks keyd applies before signing). */
export function checkAAuthRequestParts(p: AAuthRequestParts): void {
  if (typeof p.method !== 'string' || !METHOD_RE.test(p.method)) throw new CodecError('AAuth method must be an upper-case token');
  if (typeof p.authority !== 'string' || !AUTHORITY_RE.test(p.authority)) throw new CodecError('AAuth authority must be a lower-case host[:port]');
  if (typeof p.path !== 'string' || !PATH_RE.test(p.path)) throw new CodecError('AAuth path must be an absolute path of visible ASCII');
  if (p.query !== null && (typeof p.query !== 'string' || !QUERY_RE.test(p.query))) throw new CodecError('AAuth query must be visible ASCII');
  if (p.contentType !== null && (typeof p.contentType !== 'string' || !CONTENT_TYPE_RE.test(p.contentType))) {
    throw new CodecError('AAuth content-type must be a media type of visible ASCII');
  }
  if (p.contentDigest !== null && (!(p.contentDigest instanceof Uint8Array) || p.contentDigest.length !== 32)) {
    throw new CodecError('AAuth content digest must be 32 bytes (SHA-256)');
  }
  if (!Number.isSafeInteger(p.created) || p.created < 0 || p.created > 2 ** 40) throw new CodecError('AAuth created must be Unix seconds');
  const k = p.signatureKey;
  if (k.scheme === 'hwk') {
    if (!(k.publicKey instanceof Uint8Array) || k.publicKey.length !== 32) throw new CodecError('an hwk key is a 32-byte ed25519 key');
  } else if (k.scheme === 'jwt') {
    if (typeof k.token !== 'string' || k.token.length > MAX_AAUTH_TOKEN_CHARS || !JWS_RE.test(k.token)) {
      throw new CodecError('an AAuth agent token is a compact JWS of at most 8192 characters');
    }
  } else {
    throw new CodecError('AAuth signature key scheme must be hwk or jwt');
  }
}

// ---------------------------------------------------------------------------
// Header values and the signature base

/** The `Signature-Key` value: the key inline (`hwk`), or the agent token (`jwt`). */
export function aauthSignatureKeyValue(key: AAuthSignatureKey): string {
  if (key.scheme === 'hwk') {
    return `${AAUTH_SIGNATURE_LABEL}=hwk;alg="${AAUTH_JWS_ALG}";kty="OKP";crv="Ed25519";x="${base64urlEncode(key.publicKey)}"`;
  }
  return `${AAUTH_SIGNATURE_LABEL}=jwt;jwt="${key.token}"`;
}

/** The `Content-Digest` value (RFC 9530) of a body's SHA-256. */
export function contentDigestValue(digest: Uint8Array): string {
  if (digest.length !== 32) throw new CodecError('a SHA-256 digest is 32 bytes');
  return `sha-256=:${base64Encode(digest)}:`;
}

/** The covered components, in the order the reference SDK lists them. */
export function aauthCoveredComponents(p: Pick<AAuthRequestParts, 'query' | 'contentType' | 'contentDigest'>): string[] {
  return [
    '@method',
    '@authority',
    '@path',
    ...(p.query === null ? [] : ['@query']),
    ...(p.contentType === null ? [] : ['content-type']),
    ...(p.contentDigest === null ? [] : ['content-digest']),
    'signature-key',
  ];
}

/** An RFC 8941 inner list of component names with its `created` parameter: the `@signature-params` value. */
export function signatureParamsValue(components: readonly string[], created: number): string {
  for (const c of components) if (!/^@?[a-z0-9-]{1,64}$/.test(c)) throw new CodecError(`invalid component name ${JSON.stringify(c)}`);
  if (!Number.isSafeInteger(created) || created < 0) throw new CodecError('created must be Unix seconds');
  return `(${components.map((c) => `"${c}"`).join(' ')});created=${created}`;
}

/**
 * The RFC 9421 signature base of `components` (name and value, in order) under `signatureParams`.
 * Values are taken as given; a value with a line break is refused (it would forge another line).
 */
export function httpSignatureBase(components: readonly (readonly [string, string])[], signatureParams: string): Uint8Array {
  const lines: string[] = [];
  for (const [name, value] of components) {
    if (/[\r\n]/.test(value) || /[^\x20-\x7e]/.test(value)) throw new CodecError(`component ${name} is not one line of visible ASCII`);
    lines.push(`"${name}": ${value}`);
  }
  if (/[\r\n]/.test(signatureParams)) throw new CodecError('signature params must be one line');
  lines.push(`"@signature-params": ${signatureParams}`);
  return ascii(lines.join('\n'));
}

/** Each covered component's value for `p`, in {@link aauthCoveredComponents} order. */
export function aauthComponentValues(p: AAuthRequestParts): [string, string][] {
  const values: Record<string, string> = {
    '@method': p.method,
    '@authority': p.authority,
    '@path': p.path,
    '@query': `?${p.query ?? ''}`,
    'content-type': p.contentType ?? '',
    'content-digest': p.contentDigest === null ? '' : contentDigestValue(p.contentDigest),
    'signature-key': aauthSignatureKeyValue(p.signatureKey),
  };
  return aauthCoveredComponents(p).map((c) => [c, values[c]!]);
}

/**
 * The bytes an agent's key signs for an AAuth request. They always start with `"@method": `, so
 * they are never a ccd-tab, CIS-8, agent card or EIP-191 message. Throws a CodecError for a
 * malformed part.
 */
export function aauthSignatureBase(p: AAuthRequestParts): Uint8Array {
  checkAAuthRequestParts(p);
  return httpSignatureBase(aauthComponentValues(p), signatureParamsValue(aauthCoveredComponents(p), p.created));
}

/** The headers that carry an AAuth signature of `p` (names in lower case). */
export function aauthSignatureHeaders(p: AAuthRequestParts, signature: Uint8Array): Record<string, string> {
  checkAAuthRequestParts(p);
  if (!(signature instanceof Uint8Array) || signature.length !== 64) throw new CodecError('an ed25519 signature is 64 bytes');
  return {
    'signature-input': `${AAUTH_SIGNATURE_LABEL}=${signatureParamsValue(aauthCoveredComponents(p), p.created)}`,
    signature: `${AAUTH_SIGNATURE_LABEL}=:${base64Encode(signature)}:`,
    'signature-key': aauthSignatureKeyValue(p.signatureKey),
    ...(p.contentDigest === null ? {} : { 'content-digest': contentDigestValue(p.contentDigest) }),
  };
}
