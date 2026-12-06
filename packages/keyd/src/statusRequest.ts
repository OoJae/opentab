/**
 * TabStatusRequestV1: a buyer's short-lived proof that it holds the line's pinned session key,
 * for a seller's `GET /tab/:id` (receipts, outstanding and past-due amounts are the buyer's
 * business only). spec/ccd-tab-v1.md §2.10 defines it, and §4 the `CCD-TAB-AUTH` header and its
 * 60 s window on `GET /tab/:id`.
 *
 * ```
 * TabStatusRequestV1 ::= "CCD-TAB/v1/status"   (17 bytes)
 *                        genesis: Hash
 *                        bureau: ContractAddress
 *                        tab_id: u64
 *                        issued_at: Timestamp      the seller accepts it for 60 s either way
 * ```
 *
 * No other ccd-tab/v1 domain tag is a prefix of this one or has it as a prefix. It is sent as
 * `CCD-TAB-AUTH: <hex(TabStatusRequestV1)>.<hex(signature)>`; a seller checks the signature
 * against the line's pinned session key in that key's scheme (ed25519, or EIP-191 for an EVM key:
 * the codec's `verifySessionSignature`), exactly as it checks vouchers. Both signatures are 64 bytes.
 */
import { bytesEqual, CodecError, type ContractAddress, contractAddress, fromHex, toHex, utf8 } from '@opentab/codec';

export const TAB_STATUS_REQUEST_TAG = 'CCD-TAB/v1/status';
const TAG = utf8(TAB_STATUS_REQUEST_TAG);
/** tag (17) ‖ genesis (32) ‖ bureau (16) ‖ tab_id (8) ‖ issued_at (8). */
export const TAB_STATUS_REQUEST_SIZE = TAG.length + 32 + 16 + 8 + 8;
/** The request header of an authenticated `GET /tab/:id`. */
export const TAB_AUTH_HEADER = 'CCD-TAB-AUTH';

export interface TabStatusRequestV1 {
  readonly genesis: Uint8Array;
  readonly bureau: ContractAddress;
  readonly tabId: bigint;
  /** ms since the Unix epoch. */
  readonly issuedAt: bigint;
}

const U64_MAX = (1n << 64n) - 1n;

function u64(value: bigint, what: string): bigint {
  if (typeof value !== 'bigint' || value < 0n || value > U64_MAX) throw new CodecError(`${what} is not a u64`);
  return value;
}

/** The exact bytes a buyer key signs. */
export function encodeTabStatusRequestV1(r: TabStatusRequestV1): Uint8Array {
  if (!(r.genesis instanceof Uint8Array) || r.genesis.length !== 32) throw new CodecError('genesis must be 32 bytes');
  const out = new Uint8Array(TAB_STATUS_REQUEST_SIZE);
  const view = new DataView(out.buffer);
  out.set(TAG, 0);
  out.set(r.genesis, TAG.length);
  let at = TAG.length + 32;
  for (const [value, what] of [
    [r.bureau.index, 'bureau index'],
    [r.bureau.subindex, 'bureau subindex'],
    [r.tabId, 'tab_id'],
    [r.issuedAt, 'issued_at'],
  ] as const) {
    view.setBigUint64(at, u64(value, what), true);
    at += 8;
  }
  return out;
}

/** Decodes the exact bytes (tag, length) or throws {@link CodecError}. */
export function decodeTabStatusRequestV1(bytes: Uint8Array): TabStatusRequestV1 {
  if (bytes.length !== TAB_STATUS_REQUEST_SIZE) throw new CodecError(`a TabStatusRequestV1 is ${TAB_STATUS_REQUEST_SIZE} bytes`);
  if (!bytesEqual(bytes.subarray(0, TAG.length), TAG)) throw new CodecError('not a TabStatusRequestV1 (domain tag)');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const at = TAG.length + 32;
  return {
    genesis: Uint8Array.from(bytes.subarray(TAG.length, at)),
    bureau: contractAddress(view.getBigUint64(at, true), view.getBigUint64(at + 8, true)),
    tabId: view.getBigUint64(at + 16, true),
    issuedAt: view.getBigUint64(at + 24, true),
  };
}

/** `<hex(request)>.<hex(signature)>`. */
export function encodeTabAuthHeader(request: Uint8Array, signature: Uint8Array): string {
  return `${toHex(request)}.${toHex(signature)}`;
}

/** The request and signature of a CCD-TAB-AUTH value, or null when it is malformed. */
export function parseTabAuthHeader(value: string | undefined | null): { request: TabStatusRequestV1; bytes: Uint8Array; sig: Uint8Array } | null {
  if (typeof value !== 'string') return null;
  const m = new RegExp(`^([0-9a-f]{${TAB_STATUS_REQUEST_SIZE * 2}})\\.([0-9a-f]{128})$`).exec(value.trim());
  if (m === null) return null;
  const bytes = fromHex(m[1] as string, TAB_STATUS_REQUEST_SIZE);
  try {
    return { request: decodeTabStatusRequestV1(bytes), bytes, sig: fromHex(m[2] as string, 64) };
  } catch {
    return null;
  }
}
