/**
 * DrpRequestV1: a claimant seller's short-lived, single-use proof that it holds its pinned seller
 * session key, bound to the exact request body. Only the claimant receives a pack.
 *
 * ```
 * DrpRequestV1 ::= "CCD-TAB/v1/drp"     (14 bytes)
 *                  genesis: Hash
 *                  bureau: ContractAddress
 *                  seller_token: u64     the claimant seller agent
 *                  body_hash: Hash       H(the exact HTTP body bytes)
 *                  nonce: [u8; 16]       single use
 *                  issued_at: Timestamp  accepted for 60 s either way
 * ```
 *
 * Sent as `CCD-TAB-DRP: <hex(DrpRequestV1)>.<hex(signature)>`, an ed25519 signature by the key
 * `sellerOf(seller_token).session_key` pins. No ccd-tab/v1 domain tag is a prefix of this one or
 * has it as a prefix. Specified in spec §2.11 (spec/ccd-tab-v1.md), which also gives the route's
 * order of checks; golden vector spec/vectors/offchain/DrpRequestV1.json.
 */
import {
  ascii,
  bytesEqual,
  type ContractAddress,
  contractAddress,
  ed25519Verify,
  fromHex,
  Reader,
  sha256,
  toHex,
  Writer,
} from '@opentab/codec';
import { DrpError } from './errors.js';

export const DRP_REQUEST_TAG = 'CCD-TAB/v1/drp';
const TAG = ascii(DRP_REQUEST_TAG);
export const DRP_NONCE_LENGTH = 16;
/** tag (14) ‖ genesis (32) ‖ bureau (16) ‖ seller_token (8) ‖ body_hash (32) ‖ nonce (16) ‖ issued_at (8). */
export const DRP_REQUEST_SIZE = TAG.length + 32 + 16 + 8 + 32 + DRP_NONCE_LENGTH + 8;
export const DRP_AUTH_HEADER = 'CCD-TAB-DRP';
/** How far `issued_at` may be from the server clock, either way. */
export const DRP_REQUEST_MAX_SKEW_MS = 60_000;

export interface DrpRequestV1 {
  readonly genesis: Uint8Array;
  readonly bureau: ContractAddress;
  readonly sellerToken: bigint;
  readonly bodyHash: Uint8Array;
  readonly nonce: Uint8Array;
  /** ms since the Unix epoch. */
  readonly issuedAt: bigint;
}

/** The exact bytes the claimant's seller key signs. */
export function encodeDrpRequestV1(r: DrpRequestV1): Uint8Array {
  return new Writer()
    .raw(TAG)
    .fixed(r.genesis, 32, 'genesis')
    .u64(r.bureau.index, 'bureau index')
    .u64(r.bureau.subindex, 'bureau subindex')
    .u64(r.sellerToken, 'seller_token')
    .fixed(r.bodyHash, 32, 'body_hash')
    .fixed(r.nonce, DRP_NONCE_LENGTH, 'nonce')
    .u64(r.issuedAt, 'issued_at')
    .toBytes();
}

/** Decodes the exact bytes or throws a codec error. */
export function decodeDrpRequestV1(bytes: Uint8Array): DrpRequestV1 {
  const r = new Reader(bytes);
  r.expect(TAG, 'DrpRequestV1 domain tag');
  const genesis = r.raw(32, 'genesis');
  const bureau = contractAddress(r.u64('bureau index'), r.u64('bureau subindex'));
  const sellerToken = r.u64('seller_token');
  const bodyHash = r.raw(32, 'body_hash');
  const nonce = r.raw(DRP_NONCE_LENGTH, 'nonce');
  const issuedAt = r.u64('issued_at');
  r.end('DrpRequestV1');
  return { genesis, bureau, sellerToken, bodyHash, nonce, issuedAt };
}

/** `<hex(request)>.<hex(signature)>`. */
export function encodeDrpAuthHeader(request: Uint8Array, signature: Uint8Array): string {
  return `${toHex(request)}.${toHex(signature)}`;
}

/** The request and signature of a header value, or null when it is malformed. */
export function parseDrpAuthHeader(value: string | null | undefined): { readonly request: DrpRequestV1; readonly bytes: Uint8Array; readonly sig: Uint8Array } | null {
  if (typeof value !== 'string') return null;
  const m = new RegExp(`^([0-9a-f]{${DRP_REQUEST_SIZE * 2}})\\.([0-9a-f]{128})$`).exec(value.trim());
  if (m === null) return null;
  const bytes = fromHex(m[1] as string, DRP_REQUEST_SIZE);
  try {
    return { request: decodeDrpRequestV1(bytes), bytes, sig: fromHex(m[2] as string, 64) };
  } catch {
    return null;
  }
}

/** Single-use nonces. `remember` returns false when the nonce was seen; throws when it cannot store it. */
export interface NonceStore {
  remember(nonceHex: string, expiresAtMs: number): boolean;
}

export interface AuthorizeInput {
  readonly header: string | null | undefined;
  readonly body: Uint8Array;
  readonly genesis: Uint8Array;
  readonly bureau: ContractAddress;
  readonly now: number;
  readonly nonces: NonceStore;
  /** The claimant seller's pinned session key (32 bytes), or null when the seller is unknown. */
  readonly sellerKey: (sellerToken: bigint) => Promise<Uint8Array | null>;
}

/**
 * Checks a claimant request: header shape, network and bureau, freshness, body binding, the
 * signature against the seller's pinned session key, then the single-use nonce. Returns the
 * authenticated seller token. Throws `unauthorized` or `replayed` (or `replay_store_full`).
 */
export async function authorizeDrpRequest(input: AuthorizeInput): Promise<bigint> {
  const parsed = parseDrpAuthHeader(input.header);
  if (parsed === null) throw new DrpError('unauthorized', `missing or malformed ${DRP_AUTH_HEADER} header`);
  const { request, bytes, sig } = parsed;
  if (!bytesEqual(request.genesis, input.genesis) || request.bureau.index !== input.bureau.index || request.bureau.subindex !== input.bureau.subindex) {
    throw new DrpError('unauthorized', 'the request names another network or bureau');
  }
  const skew = Number(request.issuedAt) - input.now;
  if (Math.abs(skew) > DRP_REQUEST_MAX_SKEW_MS) throw new DrpError('unauthorized', 'the request has expired or is dated in the future');
  if (!bytesEqual(request.bodyHash, sha256(input.body))) throw new DrpError('unauthorized', 'the request is not bound to this body');
  const key = await input.sellerKey(request.sellerToken);
  if (key === null || !ed25519Verify(sig, bytes, key)) throw new DrpError('unauthorized', 'the signature does not verify against the claimant seller key');
  if (!input.nonces.remember(toHex(request.nonce), nonceExpiry(Number(request.issuedAt), input.now))) {
    throw new DrpError('replayed', 'this request was already used');
  }
  return request.sellerToken;
}

/**
 * When an accepted nonce may be forgotten: after the last instant its request is fresh
 * (`issued_at + 60 s`, so the store, which drops a nonce once `expires_at <= now`, still holds it
 * then), and never sooner than 120 s after acceptance. Counting only from acceptance left one
 * instant open: a request dated 60 s ahead and accepted at once was forgotten exactly when it was
 * last fresh.
 */
export function nonceExpiry(issuedAtMs: number, acceptedAtMs: number): number {
  return Math.max(acceptedAtMs + 2 * DRP_REQUEST_MAX_SKEW_MS, issuedAtMs + DRP_REQUEST_MAX_SKEW_MS + 1);
}

/** An in-memory {@link NonceStore} with expiry and a size cap (it refuses new nonces when full). */
export class MemoryNonceStore implements NonceStore {
  readonly #seen = new Map<string, number>();
  readonly #max: number;
  readonly #now: () => number;

  constructor(opts: { readonly maxEntries?: number; readonly now?: () => number } = {}) {
    this.#max = opts.maxEntries ?? 100_000;
    this.#now = opts.now ?? Date.now;
  }

  remember(nonceHex: string, expiresAtMs: number): boolean {
    const now = this.#now();
    for (const [nonce, exp] of this.#seen) {
      if (exp > now) break;
      this.#seen.delete(nonce);
    }
    const exp = this.#seen.get(nonceHex);
    if (exp !== undefined && exp > now) return false;
    if (this.#seen.size >= this.#max) throw new DrpError('replay_store_full', 'too many requests in flight; retry later');
    this.#seen.set(nonceHex, expiresAtMs);
    return true;
  }
}
