/**
 * Wire format of the handshake (spec §5) and strict parsing of untrusted bodies.
 *
 * `POST /.well-known/ccd-tab/handshake`
 *   request  `{ "hello": HandshakeHello, "sig": hex(64-byte buyer session key signature) }`; the hello
 *            names an ed25519 key in `iss.sessionKey`, any other buyer session key (an EVM key) in
 *            `iss.sessionKeyId`, and the signature is in that key's scheme
 *   200      `{ "accept": HandshakeAccept, "sig": hex(64-byte seller session key signature) }`
 *   4xx/5xx  `{ "error": "<snake_case_code>", "message": "...", "explain"?: "<url>" }`
 *
 * Both bodies must be the RFC 8785 (JCS) serialization of the envelope, byte for byte. A body that
 * parses but is not canonical (whitespace, key order, duplicate keys, number or escape forms) is
 * refused, so the bytes a party checks are the bytes the other party signed.
 */
import {
  agentTokenAddress,
  type ContractAddress,
  contractAddressEqual,
  fromUtf8,
  type AnyHandshakeHello,
  type HandshakeAccept,
  type HandshakeHelloWithKeyId,
  jcsString,
  parseTokenAddress,
  TabAgreementV1Codec,
  TESTNET_CIS8004,
  U64_MAX,
} from '@opentab/codec';
import { z } from 'zod';

/** The handshake route (spec §5). */
export const HANDSHAKE_PATH = '/.well-known/ccd-tab/handshake';
/**
 * The ccd-tab/v1 A2A extension URI (spec §5): the card extension whose params name a seller's
 * handshake, and the extension a buyer activates for the A2A binding (§5.1). The same value as
 * `CCD_TAB_EXTENSION_URI` of @opentab/agent-kit, which builds the card extension (Meter's tests pin
 * the two together; this package does not depend on agent-kit).
 */
export const CCD_TAB_EXTENSION_URI = 'urn:ccd-tab:v1';
/** `exp - iat` may be at most this many seconds (spec §5). */
export const MAX_HELLO_WINDOW_SEC = 60;
/** Default request body cap. A hello envelope is well under 1 KiB. */
export const DEFAULT_MAX_BODY_BYTES = 8 * 1024;
/** Default response body cap on the initiator. An accept envelope is about 1 KiB. */
export const DEFAULT_MAX_RESPONSE_BYTES = 16 * 1024;

const AGREEMENT_HEX_LENGTH = 2 * (TabAgreementV1Codec.size ?? 0);

const hex = (bytes: number) => z.string().regex(new RegExp(`^[0-9a-f]{${2 * bytes}}$`), `must be ${bytes} bytes of lowercase hex`);

/** Canonical decimal u64: no sign, no leading zeros, at most 2^64 - 1. */
const u64Decimal = z
  .string()
  .regex(/^(0|[1-9][0-9]{0,19})$/, 'must be a canonical decimal u64')
  .refine((s) => BigInt(s) <= U64_MAX, 'exceeds u64');

/** Base58 alphabet only; the badge itself is checked by {@link parseAgentBadge}. */
const badge = z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{6,64}$/, 'must be a CIS-2 token address');
const unixSeconds = z.int().min(0);

const helloBody = {
  aud: z.strictObject({ badge, url: z.string().min(1).max(2048) }),
  terms: z.strictObject({
    limit: u64Decimal,
    cycleMs: z.int().min(1),
    maxLanes: z.int().min(1).max(0xffff),
  }),
  /** 16 to 128 base64url characters (at least 96 bits when random). */
  nonce: z.string().regex(/^[A-Za-z0-9_-]{16,128}$/, 'must be 16 to 128 base64url characters'),
  iat: unixSeconds,
  exp: unixSeconds,
};

/** A hello naming an ed25519 session key in `iss.sessionKey`. */
export const helloSchema = z.strictObject({
  iss: z.strictObject({ badge, lineId: u64Decimal, sessionKey: hex(32) }),
  ...helloBody,
});

/**
 * A hello naming its session key in `iss.sessionKeyId`: the lowercase hex of the serialized
 * ExternalKeyId (spec §5). `helloSessionKeyId` then checks that it is a buyer session key that is
 * not an ed25519 key.
 */
export const keyIdHelloSchema = z.strictObject({
  iss: z.strictObject({
    badge,
    lineId: u64Decimal,
    sessionKeyId: z.string().regex(/^(?:[0-9a-f]{2}){1,256}$/, 'must be the lowercase hex of a serialized ExternalKeyId'),
  }),
  ...helloBody,
}) satisfies z.ZodType<HandshakeHelloWithKeyId>;

export const helloEnvelopeSchema = z.strictObject({ hello: helloSchema, sig: hex(64) });
export const keyIdHelloEnvelopeSchema = z.strictObject({ hello: keyIdHelloSchema, sig: hex(64) });

/** Whether a hello envelope's `hello.iss` names its key by `sessionKeyId` alone. */
function namesKeyId(value: unknown): boolean {
  const iss = ((value as { hello?: unknown } | null)?.hello as { iss?: unknown } | null | undefined)?.iss;
  return typeof iss === 'object' && iss !== null && Object.hasOwn(iss, 'sessionKeyId') && !Object.hasOwn(iss, 'sessionKey');
}

/**
 * Parses a request body (already canonical JSON) into a hello envelope of either form: by
 * {@link keyIdHelloEnvelopeSchema} when `hello.iss` carries `sessionKeyId` and no `sessionKey`,
 * otherwise by {@link helloEnvelopeSchema}, whose issues are those of an ed25519 hello.
 */
export function parseHelloEnvelope(value: unknown): z.ZodSafeParseResult<HelloEnvelope> {
  return namesKeyId(value) ? keyIdHelloEnvelopeSchema.safeParse(value) : helloEnvelopeSchema.safeParse(value);
}

export const acceptSchema = z.strictObject({
  helloHash: hex(32),
  agreement: z.string().regex(new RegExp(`^[0-9a-f]{${AGREEMENT_HEX_LENGTH}}$`), 'must be a hex TabAgreementV1'),
  sellerSig: hex(64),
  iat: unixSeconds,
});

export const acceptEnvelopeSchema = z.strictObject({ accept: acceptSchema, sig: hex(64) });

export const errorBodySchema = z.strictObject({
  error: z.string().regex(/^[a-z0-9_]{1,64}$/),
  message: z.string().max(2048),
  explain: z.string().max(2048).optional(),
});

/** The request body: a hello and the buyer session key's signature over it. */
export interface HelloEnvelope {
  hello: AnyHandshakeHello;
  /** hex of the 64-byte signature over `"CCD-TAB/v1/hello" ‖ JCS(hello)`. */
  sig: string;
}

/** The 200 response body: an accept and the seller session key's signature over it. */
export interface AcceptEnvelope {
  accept: HandshakeAccept;
  /** hex of the 64-byte signature over `"CCD-TAB/v1/accept" ‖ JCS(accept)`. */
  sig: string;
}

export interface ErrorBody {
  error: string;
  message: string;
  explain?: string;
}

export type CanonicalJsonResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly reason: 'malformed_json' | 'non_canonical_json'; readonly message: string };

/**
 * Strict UTF-8 decode, `JSON.parse`, then require that the text is exactly the JCS serialization
 * of what it parsed to.
 */
export function parseCanonicalJson(bytes: Uint8Array): CanonicalJsonResult {
  let text: string;
  let value: unknown;
  try {
    text = fromUtf8(bytes);
    value = JSON.parse(text);
  } catch {
    return { ok: false, reason: 'malformed_json', message: 'body is not UTF-8 JSON' };
  }
  let canonical: string;
  try {
    canonical = jcsString(value);
  } catch {
    return { ok: false, reason: 'non_canonical_json', message: 'body has no canonical JSON form' };
  }
  if (canonical !== text) {
    return { ok: false, reason: 'non_canonical_json', message: 'body is not RFC 8785 (JCS) canonical JSON' };
  }
  return { ok: true, value };
}

/** Joins zod issues into one short message (paths and reasons only, never input values). */
export function describeIssues(error: z.ZodError): string {
  return error.issues
    .slice(0, 5)
    .map((i) => `${i.path.length > 0 ? i.path.join('.') : '$'}: ${i.message}`)
    .join('; ');
}

/**
 * Parses a badge (CIS-2 token address) that must name an agent of `registry` with an 8-byte token
 * id, in its canonical encoding. Returns the token id, or `null`.
 */
export function parseAgentBadge(text: string, registry: ContractAddress = TESTNET_CIS8004): bigint | null {
  try {
    const parsed = parseTokenAddress(text);
    if (!contractAddressEqual(parsed.contract, registry) || parsed.tokenId === null) return null;
    return agentTokenAddress(registry, parsed.tokenId) === text ? parsed.tokenId : null;
  } catch {
    return null;
  }
}

/** True when `url` is an absolute http(s) URL in WHATWG canonical form, without credentials or fragment. */
export function isCanonicalHttpUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  return (
    (parsed.protocol === 'https:' || parsed.protocol === 'http:') &&
    parsed.username === '' &&
    parsed.password === '' &&
    !url.includes('#') &&
    parsed.href === url
  );
}
