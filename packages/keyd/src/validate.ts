/**
 * Context checks keyd applies before signing any message, the same for in-process signers and
 * the daemon: the message is for this network and bureau, its times are sane, and it is the kind
 * of message the key's role may sign.
 */
import {
  type AnyHandshakeHello,
  bytesEqual,
  CodecError,
  type ConsentAttestationV1,
  type ContractAddress,
  contractAddressEqual,
  decodeTabAgreementV1,
  ed25519Verify,
  type ExternalKeyId,
  fromHex,
  type HandshakeAccept,
  type HandshakeHello,
  type HandshakeHelloWithKeyId,
  helloSessionKeyId,
  MAX_LANES,
  type ReceiptV1,
  sessionKeyIdHex,
  type TabAgreementV1,
  toHex,
  zeroHash,
} from '@opentab/codec';
import { z } from 'zod';
import { DRP_REQUEST_MAX_SKEW_MS } from './drpRequest.js';
import { ensure, KeydError } from './errors.js';

export interface MessageContext {
  genesis: Uint8Array;
  bureau: ContractAddress;
  /** keyd's clock, ms. */
  now: number;
  maxSkewMs: number;
}

/** Longest a hello may live (spec §5: exp - iat <= 60 s). */
export const MAX_HELLO_TTL_S = 60;

const u64Decimal = z
  .string()
  .regex(/^(0|[1-9][0-9]{0,19})$/)
  .refine((s) => BigInt(s) < 1n << 64n, 'out of u64 range');
const hexOf = (bytes: number) => z.string().regex(new RegExp(`^[0-9a-f]{${bytes * 2}}$`));
const unixSeconds = z.number().int().min(0).max(2 ** 40);

const helloBody = {
  aud: z.strictObject({ badge: z.string().min(1).max(256), url: z.string().min(1).max(2048) }),
  terms: z.strictObject({
    limit: u64Decimal,
    cycleMs: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
    maxLanes: z.number().int().min(1).max(MAX_LANES),
  }),
  nonce: z.string().min(8).max(128),
  iat: unixSeconds,
  exp: unixSeconds,
};

/**
 * Strict shape of a handshake hello (spec §5) whose `iss` names an ed25519 key (`sessionKey`);
 * extra fields are refused because they would be signed.
 */
export const helloSchema = z.strictObject({
  iss: z.strictObject({ badge: z.string().min(1).max(256), lineId: u64Decimal, sessionKey: hexOf(32) }),
  ...helloBody,
}) satisfies z.ZodType<HandshakeHello>;

/**
 * Strict shape of a hello whose `iss` names its key by `sessionKeyId` (an EVM key, spec §5): the
 * lowercase hex of the serialized ExternalKeyId, at most 256 bytes.
 */
export const keyIdHelloSchema = z.strictObject({
  iss: z.strictObject({ badge: z.string().min(1).max(256), lineId: u64Decimal, sessionKeyId: z.string().regex(/^(?:[0-9a-f]{2}){1,256}$/) }),
  ...helloBody,
}) satisfies z.ZodType<HandshakeHelloWithKeyId>;

/** Whether a hello names its key by `iss.sessionKeyId` alone (else it is read as the `sessionKey` form). */
function namesKeyId(value: unknown): boolean {
  const iss = (value as { iss?: unknown } | null)?.iss;
  return typeof iss === 'object' && iss !== null && Object.hasOwn(iss, 'sessionKeyId') && !Object.hasOwn(iss, 'sessionKey');
}

/** The schema of `value`'s form: {@link keyIdHelloSchema} when `iss` names `sessionKeyId` alone, else {@link helloSchema}. */
export function helloSchemaOf(value: unknown): typeof helloSchema | typeof keyIdHelloSchema {
  return namesKeyId(value) ? keyIdHelloSchema : helloSchema;
}

/** A hello of either form, parsed strictly by {@link helloSchemaOf} (the `sessionKey` form's issues are unchanged). */
export const anyHelloSchema = z.unknown().transform((value, ctx): AnyHandshakeHello => {
  const parsed = helloSchemaOf(value).safeParse(value);
  if (parsed.success) return parsed.data;
  for (const issue of parsed.error.issues) ctx.addIssue({ code: 'custom', message: issue.message, path: issue.path });
  return z.NEVER;
});

/** Strict shape of a handshake accept (spec §5). */
export const acceptSchema = z.strictObject({
  helloHash: hexOf(32),
  agreement: z.string().regex(/^(?:[0-9a-f]{2}){1,1024}$/),
  sellerSig: hexOf(64),
  iat: unixSeconds,
}) satisfies z.ZodType<HandshakeAccept>;

/** genesis and bureau of any §2 message. */
export function checkDomain(msg: { genesis: Uint8Array; bureau: ContractAddress }, ctx: MessageContext, what: string): void {
  ensure(bytesEqual(msg.genesis, ctx.genesis), 'wrong_network', `${what} is for another network (genesis)`);
  ensure(contractAddressEqual(msg.bureau, ctx.bureau), 'wrong_bureau', `${what} names another bureau`);
}

function checkSkewMs(t: bigint, ctx: MessageContext, what: string, maxSkewMs: number = ctx.maxSkewMs): void {
  const d = t - BigInt(ctx.now);
  const skew = BigInt(maxSkewMs);
  ensure(d <= skew && d >= -skew, 'clock_skew', `${what} is more than ${maxSkewMs} ms from keyd's clock`);
}

/** A status request (TabStatusRequestV1): this network and bureau, issued_at within keyd's clock skew. */
export function checkStatusRequest(r: { genesis: Uint8Array; bureau: ContractAddress; issuedAt: bigint }, ctx: MessageContext): void {
  checkDomain(r, ctx, 'status request');
  checkSkewMs(r.issuedAt, ctx, 'status request issued_at');
}

/**
 * A DRP-1 claimant request (DrpRequestV1): this network and bureau, issued_at within the window the
 * DRP route accepts (60 s, or keyd's clock skew when smaller), and a non-zero nonce and body hash
 * (a zero one is a caller bug, never a real request). Field sizes are the encoder's to check.
 */
export function checkDrpRequest(
  r: { genesis: Uint8Array; bureau: ContractAddress; bodyHash: Uint8Array; nonce: Uint8Array; issuedAt: bigint },
  ctx: MessageContext,
): void {
  checkDomain(r, ctx, 'DRP request');
  checkSkewMs(r.issuedAt, ctx, 'DRP request issued_at', Math.min(ctx.maxSkewMs, DRP_REQUEST_MAX_SKEW_MS));
  ensure(r.nonce instanceof Uint8Array && r.nonce.some((b) => b !== 0), 'invalid_message', 'DRP request nonce must be random, not zero');
  ensure(r.bodyHash instanceof Uint8Array && r.bodyHash.some((b) => b !== 0), 'invalid_message', 'DRP request body_hash must be the hash of the body');
}

/**
 * Longest a LimitV1 may stay valid after keyd signs it. `raiseLimit` is single use (the contract
 * records its hash), but an unsent grant stays usable by whoever holds it until it expires, so
 * keyd signs only grants the seller is about to send: enough for a dry run, the send and
 * finalization on a slow node.
 */
export const MAX_LIMIT_TTL_MS = 15 * 60_000;

/**
 * A limit raise (LimitV1): this network and bureau, a positive limit within the operator cap, and
 * an expiry in the future but no further than {@link MAX_LIMIT_TTL_MS}. Whether the tab is this
 * key's is checked against the tab directory (`signLimit` in core.ts); the cap ladder, line
 * headroom and per-seller maximum are the contract's to enforce.
 */
export function checkLimit(
  m: { genesis: Uint8Array; bureau: ContractAddress; newLimit: bigint; expiry: bigint },
  ctx: MessageContext,
  maxTabLimit: bigint | undefined,
): void {
  checkDomain(m, ctx, 'limit raise');
  ensure(m.newLimit > 0n, 'invalid_message', 'limit raise new_limit must be positive');
  ensure(maxTabLimit === undefined || m.newLimit <= maxTabLimit, 'over_limit_cap', `limit raise new_limit exceeds keyd's cap ${maxTabLimit}`);
  ensure(m.expiry > BigInt(ctx.now), 'expired', 'limit raise has expired');
  ensure(
    m.expiry - BigInt(ctx.now) <= BigInt(MAX_LIMIT_TTL_MS),
    'invalid_message',
    `limit raise expiry is more than ${MAX_LIMIT_TTL_MS / 60_000} minutes away; keyd signs only raises about to be sent`,
  );
}

function checkSkewSeconds(seconds: number, ctx: MessageContext, what: string): void {
  checkSkewMs(BigInt(seconds) * 1000n, ctx, what);
}

/**
 * A hello names this key as its issuer, lives at most 60 s, and is current. Returns the parsed copy
 * to sign. An ed25519 session key is named by `iss.sessionKey`, any other key (an EVM key) by
 * `iss.sessionKeyId`, the hex of its whole key id (spec §5).
 */
export function checkHello(hello: AnyHandshakeHello, keyId: ExternalKeyId, ctx: MessageContext): AnyHandshakeHello {
  const parsed = helloSchemaOf(hello).safeParse(hello);
  if (!parsed.success) throw new KeydError('invalid_message', `hello: ${parsed.error.issues[0]?.message ?? 'malformed'}`);
  const h = parsed.data;
  if ('sessionKey' in h.iss) {
    ensure(h.iss.sessionKey === toHex(keyId.publicKey), 'invalid_message', 'hello.iss.sessionKey is not this key');
  } else {
    let named: ExternalKeyId;
    try {
      named = helloSessionKeyId(h);
    } catch (err) {
      if (err instanceof CodecError) throw new KeydError('invalid_message', err.message);
      throw err;
    }
    ensure(sessionKeyIdHex(named) === sessionKeyIdHex(keyId), 'invalid_message', 'hello.iss.sessionKeyId is not this key');
  }
  let url: URL;
  try {
    url = new URL(h.aud.url);
  } catch {
    throw new KeydError('invalid_message', 'hello.aud.url is not an absolute URL');
  }
  ensure(url.protocol === 'https:' || url.protocol === 'http:', 'invalid_message', 'hello.aud.url must be http(s)');
  ensure(h.exp > h.iat && h.exp - h.iat <= MAX_HELLO_TTL_S, 'invalid_message', `hello must expire within ${MAX_HELLO_TTL_S} s of iat`);
  checkSkewSeconds(h.iat, ctx, 'hello.iat');
  ensure(BigInt(h.exp) * 1000n > BigInt(ctx.now), 'expired', 'hello has expired');
  return h;
}

/** An agreement is for this network and bureau, has 1..=16 lanes, a positive limit, sane cycles, and has not expired. */
export function checkAgreement(a: TabAgreementV1, ctx: MessageContext, maxTabLimit: bigint | undefined): void {
  checkDomain(a, ctx, 'agreement');
  ensure(a.maxLanes >= 1 && a.maxLanes <= MAX_LANES, 'invalid_message', `agreement max_lanes must be 1..${MAX_LANES}`);
  ensure(a.limit > 0n, 'invalid_message', 'agreement limit must be positive');
  ensure(maxTabLimit === undefined || a.limit <= maxTabLimit, 'over_limit_cap', `agreement limit exceeds keyd's cap ${maxTabLimit}`);
  ensure(a.cycleMs > 0n && a.graceMs <= a.cycleMs, 'invalid_message', 'agreement cycle_ms must be positive and grace_ms <= cycle_ms');
  ensure(a.expiry > BigInt(ctx.now), 'expired', 'agreement has expired');
}

/** An accept embeds a valid agreement this seller key already signed, and is current. Returns the parsed copy to sign. */
export function checkAccept(
  accept: HandshakeAccept,
  publicKey: Uint8Array,
  ctx: MessageContext,
  maxTabLimit: bigint | undefined,
): HandshakeAccept {
  const parsed = acceptSchema.safeParse(accept);
  if (!parsed.success) throw new KeydError('invalid_message', `accept: ${parsed.error.issues[0]?.message ?? 'malformed'}`);
  const bytes = fromHex(parsed.data.agreement);
  let agreement: TabAgreementV1;
  try {
    agreement = decodeTabAgreementV1(bytes);
  } catch (err) {
    if (err instanceof CodecError) throw new KeydError('invalid_message', `accept.agreement: ${err.message}`);
    throw err;
  }
  checkAgreement(agreement, ctx, maxTabLimit);
  ensure(
    ed25519Verify(fromHex(parsed.data.sellerSig, 64), bytes, publicKey),
    'invalid_message',
    "accept.sellerSig must be this key's signature over the agreement",
  );
  checkSkewSeconds(parsed.data.iat, ctx, 'accept.iat');
  return parsed.data;
}

/** A receipt is for this network and bureau, charges no more than its cumulative, and is current. */
export function checkReceipt(r: ReceiptV1, ctx: MessageContext): void {
  checkDomain(r, ctx, 'receipt');
  ensure(r.seq >= 1n, 'invalid_message', 'receipt seq starts at 1');
  ensure(r.charged <= r.chargedCumulative, 'invalid_message', 'receipt charged exceeds charged_cumulative');
  checkSkewMs(r.issuedAt, ctx, 'receipt issued_at');
}

/** Default and largest `KEYD_MAX_ATTESTATION_TTL_MS`: the verifier's own cap on an attestation's life (7 days). */
export const MAX_ATTESTATION_TTL_MS = 7 * 24 * 60 * 60_000;

/**
 * An attestation is for this network and bureau, has a valid tier and subject key, and is valid
 * now and for at most `maxTtlMs` (plus the clock skew) from keyd's clock. It names its proofs: a
 * non-zero statements hash, and for the production attestor non-zero request (`vra_tx`) and audit
 * (`vaa_tx`) anchors. CI lines are attested without an ID proof, so the CI attestor may leave the
 * anchors zero. The CI attestor key signs only for CI owners, and the production attestor never
 * does, so CI lines always carry the flagged attestor.
 *
 * The TTL bounds what a brief compromise of the verifier could mint: every attestation keyd signs
 * stops being usable within `maxTtlMs`.
 */
export function checkAttestation(
  a: ConsentAttestationV1,
  ctx: MessageContext,
  isCiKey: boolean,
  ciOwners: readonly Uint8Array[],
  maxTtlMs: number = MAX_ATTESTATION_TTL_MS,
): void {
  checkDomain(a, ctx, 'attestation');
  ensure(a.tier <= 2, 'invalid_message', 'attestation tier must be 0, 1 or 2');
  const zeroBytes = zeroHash();
  const zero = bytesEqual(a.subjectKey, zeroBytes);
  ensure(a.tier === 0 ? zero : !zero, 'invalid_message', 'T0 needs a zero subject_key and T1/T2 a non-zero one');
  ensure(!bytesEqual(a.statementsHash, zeroBytes), 'invalid_message', 'attestation statements_hash must be the hash of the statements, not zero');
  if (!isCiKey) {
    ensure(
      !bytesEqual(a.vraTx, zeroBytes) && !bytesEqual(a.vaaTx, zeroBytes),
      'invalid_message',
      'attestation vra_tx and vaa_tx must name the request and audit anchors, not zero',
    );
  }
  ensure(a.validUntil > BigInt(ctx.now), 'expired', 'attestation valid_until has passed');
  ensure(
    a.validUntil - BigInt(ctx.now) <= BigInt(maxTtlMs) + BigInt(ctx.maxSkewMs),
    'invalid_message',
    `attestation valid_until is more than ${maxTtlMs} ms away; keyd signs attestations valid for at most that long`,
  );
  const ciOwner = ciOwners.some((o) => bytesEqual(o, a.owner));
  if (isCiKey) ensure(ciOwner, 'ci_key_misuse', 'the CI attestor key signs only for configured CI owners');
  else ensure(!ciOwner, 'ci_key_misuse', 'CI owners must be attested by the CI attestor key');
}
