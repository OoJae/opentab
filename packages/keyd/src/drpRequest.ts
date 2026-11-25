/**
 * DrpRequestV1: a claimant seller's short-lived, single-use proof that it holds its pinned seller
 * session key, bound to the exact body of a DRP-1 case request (services/drp; the Bureau serves it
 * at `POST /v1/drp/packs`). keyd signs it with `signDrpRequest`, for seller keys only.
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
 * 126 bytes, sent as `CCD-TAB-DRP: <hex(DrpRequestV1)>.<hex(signature)>`; the route checks the
 * signature against `sellerOf(seller_token).session_key`. services/drp (`src/request.ts`) defines
 * the message; this encoder must match it byte for byte (tested against it). No other ccd-tab/v1
 * domain tag is a prefix of `"CCD-TAB/v1/drp"` or has it as a prefix. Specified in spec §2.11
 * (spec/ccd-tab-v1.md), with what keyd checks before it signs; golden vector
 * spec/vectors/offchain/DrpRequestV1.json.
 */
import { randomBytes } from 'node:crypto';
import { ascii, type ContractAddress, sha256, toHex, Writer } from '@opentab/codec';

export const DRP_REQUEST_TAG = 'CCD-TAB/v1/drp';
const TAG = ascii(DRP_REQUEST_TAG);
export const DRP_NONCE_LENGTH = 16;
/** tag (14) ‖ genesis (32) ‖ bureau (16) ‖ seller_token (8) ‖ body_hash (32) ‖ nonce (16) ‖ issued_at (8). */
export const DRP_REQUEST_SIZE = TAG.length + 32 + 16 + 8 + 32 + DRP_NONCE_LENGTH + 8;
/** The request header of a DRP-1 case request. */
export const DRP_AUTH_HEADER = 'CCD-TAB-DRP';
/** How far `issued_at` may be from the route's clock either way; keyd signs no request outside it. */
export const DRP_REQUEST_MAX_SKEW_MS = 60_000;

export interface DrpRequestV1 {
  readonly genesis: Uint8Array;
  readonly bureau: ContractAddress;
  readonly sellerToken: bigint;
  /** SHA-256 of the exact HTTP body bytes. */
  readonly bodyHash: Uint8Array;
  /** 16 random bytes, used once. */
  readonly nonce: Uint8Array;
  /** ms since the Unix epoch. */
  readonly issuedAt: bigint;
}

/** The exact bytes a seller key signs. Throws a codec error on a field of the wrong size or range. */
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

/** `<hex(request)>.<hex(signature)>`, the value of the {@link DRP_AUTH_HEADER} header. */
export function encodeDrpAuthHeader(request: Uint8Array, signature: Uint8Array): string {
  return `${toHex(request)}.${toHex(signature)}`;
}

export interface NewDrpRequest {
  readonly genesis: Uint8Array;
  readonly bureau: ContractAddress;
  readonly sellerToken: bigint;
  /** The exact HTTP body that will be sent (the DRP-1 case JSON). */
  readonly body: Uint8Array;
  /** ms since the Unix epoch; normally now. */
  readonly issuedAt: bigint;
}

/** A request bound to `body`, with a fresh random nonce. */
export function newDrpRequest(input: NewDrpRequest): DrpRequestV1 {
  return {
    genesis: input.genesis,
    bureau: input.bureau,
    sellerToken: input.sellerToken,
    bodyHash: sha256(input.body),
    nonce: new Uint8Array(randomBytes(DRP_NONCE_LENGTH)),
    issuedAt: input.issuedAt,
  };
}
