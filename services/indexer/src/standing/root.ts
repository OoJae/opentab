/**
 * The daily standing root: a Merkle root over every standing record, anchored on chain with
 * RegisterData('OTSTD1' ‖ root).
 *
 * - Leaf: `encodeStandingKey(key) ‖ encodeStanding(standing)` (the contract's own byte layouts, via
 *   the codec), sorted by the encoded key bytes.
 * - Tree: RFC 6962 (Certificate Transparency): leaf hash SHA-256(0x00 ‖ leaf), node hash
 *   SHA-256(0x01 ‖ left ‖ right), split at the largest power of two below n; the empty tree is
 *   SHA-256 of nothing.
 */
import { ascii, concatBytes, encodeStanding, encodeStandingKey, sha256, type Standing, type StandingKey } from '@opentab/codec';

export const ANCHOR_TAG = 'OTSTD1';

export interface StandingRecord {
  readonly key: StandingKey;
  readonly standing: Standing;
}

export function leafBytes(r: StandingRecord): Uint8Array {
  return concatBytes(encodeStandingKey(r.key), encodeStanding(r.standing));
}

function compare(a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const d = (a[i] as number) - (b[i] as number);
    if (d !== 0) return d;
  }
  return a.length - b.length;
}

function mth(leaves: readonly Uint8Array[]): Uint8Array {
  if (leaves.length === 0) return sha256(new Uint8Array(0));
  if (leaves.length === 1) return sha256(Uint8Array.of(0), leaves[0] as Uint8Array);
  let k = 1;
  while (k * 2 < leaves.length) k *= 2;
  return sha256(Uint8Array.of(1), mth(leaves.slice(0, k)), mth(leaves.slice(k)));
}

/** The root over `records`, independent of their order. Keys must be unique. */
export function standingRoot(records: readonly StandingRecord[]): Uint8Array {
  const leaves = records.map((r) => ({ key: encodeStandingKey(r.key), leaf: leafBytes(r) }));
  leaves.sort((a, b) => compare(a.key, b.key));
  for (let i = 1; i < leaves.length; i++) {
    if (compare((leaves[i - 1] as { key: Uint8Array }).key, (leaves[i] as { key: Uint8Array }).key) === 0) throw new Error('duplicate standing key');
  }
  return mth(leaves.map((l) => l.leaf));
}

/** The RegisterData payload: 'OTSTD1' ‖ root (38 bytes). */
export function anchorPayload(root: Uint8Array): Uint8Array {
  if (root.length !== 32) throw new Error('root must be 32 bytes');
  return concatBytes(ascii(ANCHOR_TAG), root);
}
