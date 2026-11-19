/**
 * Keyed-hash salting and the Merkle root of a DRP-1 pack.
 *
 * Every scalar value of the pack body (each identifier, amount, time and checklist entry) becomes
 * one leaf, keyed by the pack key:
 *
 * ```
 * leaf = HMAC-SHA256(key, "OTDRP1/leaf" ‖ string(path) ‖ string(JCS(value)))
 * ```
 *
 * where `path` is the value's RFC 6901 JSON Pointer and `string` is the codec's u32-length-prefixed
 * UTF-8. Leaves are ordered by path. The tree is a SHA-256 binary tree with domain-separated nodes
 * (`0x00 ‖ leaf`, `0x01 ‖ left ‖ right`); an odd node is carried up unchanged.
 *
 * Without the key, the anchored root reveals nothing about the pack, even though account
 * addresses are enumerable. The same body and key always give the same root; another key gives
 * another root.
 */
import { ascii, CodecError, hmacSha256, jcsString, sha256, toHex, Writer } from '@opentab/codec';
import { LEAF_TAG, MERKLE_LEAF_PREFIX, MERKLE_NODE_PREFIX, PACK_KEY_LENGTH } from './constants.js';
import { DrpError } from './errors.js';

const LEAF_TAG_BYTES = ascii(LEAF_TAG);

/** One scalar value of the pack body and its JSON Pointer. */
export interface PackField {
  readonly path: string;
  /** RFC 8785 text of the scalar. */
  readonly value: string;
}

function pointerToken(key: string): string {
  return key.replaceAll('~', '~0').replaceAll('/', '~1');
}

/** Every scalar of `body` with its JSON Pointer, ordered by path (UTF-16 code units). */
export function packFields(body: unknown): PackField[] {
  const out: PackField[] = [];
  const walk = (value: unknown, path: string): void => {
    if (Array.isArray(value)) {
      if (value.length === 0) out.push({ path, value: '[]' });
      value.forEach((v, i) => walk(v, `${path}/${i}`));
      return;
    }
    if (value !== null && typeof value === 'object') {
      const entries = Object.entries(value).filter(([, v]) => v !== undefined);
      if (entries.length === 0) out.push({ path, value: '{}' });
      for (const [k, v] of entries) walk(v, `${path}/${pointerToken(k)}`);
      return;
    }
    try {
      out.push({ path, value: jcsString(value) });
    } catch (e) {
      throw new DrpError('invalid_pack', `the value at ${path} is not JSON: ${e instanceof CodecError ? e.message : 'unsupported'}`);
    }
  };
  walk(body, '');
  return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** Throws `invalid_key` unless `key` is a 32-byte pack key. */
export function assertPackKey(key: Uint8Array): void {
  if (!(key instanceof Uint8Array) || key.length !== PACK_KEY_LENGTH) {
    throw new DrpError('invalid_key', `a pack key is ${PACK_KEY_LENGTH} bytes`);
  }
}

/** The keyed leaf of one field. */
export function leafHash(key: Uint8Array, field: PackField): Uint8Array {
  assertPackKey(key);
  const message = new Writer().raw(LEAF_TAG_BYTES).string(field.path, 'path').string(field.value, 'value').toBytes();
  return hmacSha256(key, message);
}

/** The Merkle root over leaves already in order. Throws on an empty list. */
export function merkleRoot(leaves: readonly Uint8Array[]): Uint8Array {
  if (leaves.length === 0) throw new DrpError('invalid_pack', 'a pack has at least one value');
  let level = leaves.map((l) => sha256(Uint8Array.of(MERKLE_LEAF_PREFIX), l));
  while (level.length > 1) {
    const next: Uint8Array[] = [];
    for (let i = 0; i < level.length; i += 2) {
      const left = level[i] as Uint8Array;
      const right = level[i + 1];
      next.push(right === undefined ? left : sha256(Uint8Array.of(MERKLE_NODE_PREFIX), left, right));
    }
    level = next;
  }
  return level[0] as Uint8Array;
}

/** The salted commitment to a pack body: its leaf count and root (hex). */
export function commitBody(body: unknown, key: Uint8Array): { readonly leafCount: number; readonly root: string } {
  const fields = packFields(body);
  return { leafCount: fields.length, root: toHex(merkleRoot(fields.map((f) => leafHash(key, f)))) };
}
