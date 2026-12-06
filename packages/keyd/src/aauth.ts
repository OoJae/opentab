/**
 * `signAAuthRequest`: the buyer session key signs an AAuth request (AAuth Protocol draft -11, an
 * RFC 9421 HTTP message signature), to enrol at an AAuth agent provider and to present the agent
 * token it gets to a seller. Off unless the operator lists the authorities it may sign for.
 *
 * What keeps it apart from every other signature the key makes:
 * - keyd builds the signature base itself from typed fields (codec `aauthSignatureBase`); there is
 *   still no method that signs caller bytes. Every part is checked to be one line of visible ASCII,
 *   so a part cannot add a line to the base.
 * - The base always starts with `"@method": ` (bytes 0x22 0x40), and no other message the key
 *   signs does: ccd-tab messages start with `CCD-TAB/v1/`, the CIS-8 proof with `CIS-8/v1/`, a
 *   card's JWS signing input with `eyJ`, an EVM key's EIP-191 digest is not signed by ed25519 keys.
 *   So an AAuth signature never verifies as a voucher, receipt, hello, close, card or binding.
 * - Policy: the request's authority must be one of `authorities` (exact, lower-case `host[:port]`,
 *   e.g. the provider and the sellers' hosts); `created` must be within keyd's clock skew; an
 *   inline key (`hwk`, enrolment) is always this key; a presented agent token must confirm this
 *   key (`cnf.jwk`), so keyd never signs for a token of another agent. The token's issuer
 *   signature is the verifier's to check: keyd has no network.
 * - Buyer ed25519 keys only (roles.ts): AAuth -11 signs with Ed25519; an EVM buyer key does not
 *   sign AAuth requests.
 */
import {
  aauthPartsFor,
  aauthSignatureBase,
  type AAuthSigningRequest,
  AAUTH_AGENT_TOKEN_TYP,
  base64urlDecode,
  bytesEqual,
  fromUtf8,
} from '@opentab/codec';
import { ensure, KeydError } from './errors.js';
import type { MessageContext } from './validate.js';

/** A lower-case `host[:port]`, as `@authority` reads (RFC 9421 §2.2.3). */
const AUTHORITY_RE = /^(?=.{1,260}$)[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::[0-9]{1,5})?$/;

/**
 * The authorities of a `KEYD_AAUTH_AUTHORITIES` list (comma-separated, `host[:port]` or an https
 * origin, which is reduced to its host): lower-cased, deduplicated. Throws `invalid_params` for an
 * entry that is neither.
 */
export function parseAAuthAuthorities(list: string): string[] {
  const out = new Set<string>();
  for (const raw of list.split(',')) {
    const entry = raw.trim().toLowerCase();
    if (entry === '') continue;
    let host = entry;
    if (entry.includes('://')) {
      let url: URL;
      try {
        url = new URL(entry);
      } catch {
        throw new KeydError('invalid_params', `AAuth authority ${JSON.stringify(entry.slice(0, 80))} is not a host or an https origin`);
      }
      if (url.protocol !== 'https:' || url.pathname !== '/' || url.search !== '' || url.username !== '' || url.password !== '') {
        throw new KeydError('invalid_params', `AAuth authority ${JSON.stringify(entry.slice(0, 80))} must be an https origin with no path`);
      }
      host = url.host;
    }
    if (!AUTHORITY_RE.test(host)) throw new KeydError('invalid_params', `AAuth authority ${JSON.stringify(entry.slice(0, 80))} is not a host[:port]`);
    out.add(host);
  }
  return [...out];
}

/** `cnf.jwk.x` of an agent token, decoded, or null when the token has none (no signature check). */
function tokenKey(token: string): Uint8Array | null {
  const [h, p] = token.split('.');
  if (h === undefined || p === undefined) return null;
  try {
    const header = JSON.parse(fromUtf8(base64urlDecode(h))) as Record<string, unknown>;
    if (header['typ'] !== AAUTH_AGENT_TOKEN_TYP) return null;
    const payload = JSON.parse(fromUtf8(base64urlDecode(p))) as { cnf?: { jwk?: { kty?: unknown; crv?: unknown; x?: unknown } } };
    const jwk = payload.cnf?.jwk;
    if (jwk?.kty !== 'OKP' || jwk.crv !== 'Ed25519' || typeof jwk.x !== 'string') return null;
    return base64urlDecode(jwk.x);
  } catch {
    return null;
  }
}

/**
 * Checks an AAuth request against the policy of the module comment and returns the signature base
 * to sign. `authorities` empty: the method is off (`method_disabled`).
 */
export function aauthSigningBytes(request: AAuthSigningRequest, publicKey: Uint8Array, ctx: MessageContext, authorities: readonly string[]): Uint8Array {
  ensure(authorities.length > 0, 'method_disabled', 'this keyd does not sign AAuth requests (set KEYD_AAUTH_AUTHORITIES to the hosts it may sign for)');
  ensure(
    typeof request.authority === 'string' && authorities.includes(request.authority),
    'method_disabled',
    `this keyd does not sign AAuth requests for ${JSON.stringify(String(request.authority).slice(0, 80))} (not in KEYD_AAUTH_AUTHORITIES)`,
  );
  const createdMs = request.created * 1000;
  ensure(Math.abs(createdMs - ctx.now) <= ctx.maxSkewMs, 'clock_skew', `AAuth created is more than ${ctx.maxSkewMs} ms from keyd's clock`);
  if (request.token !== null) {
    const key = tokenKey(request.token);
    ensure(key !== null && bytesEqual(key, publicKey), 'invalid_message', "the agent token does not confirm this key (cnf.jwk)");
  }
  // aauthSignatureBase checks every part (a CodecError becomes invalid_message in the core).
  return aauthSignatureBase(aauthPartsFor(request, publicKey));
}
