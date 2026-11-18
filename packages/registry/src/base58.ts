/**
 * Strict Base58Check (Bitcoin alphabet, 4-byte double-SHA-256 checksum), used by Concordium for
 * account addresses (version byte 1) and CIS-2 token addresses (version byte 2).
 */
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesEqual, concatBytes } from './bytes.js';
import { InvalidInputError } from './errors.js';

const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const INDEX = new Map<string, number>([...ALPHABET].map((c, i) => [c, i]));

/** Hard cap on decoded input length; registry identifiers are far shorter. */
const MAX_INPUT = 128;

export function base58Encode(bytes: Uint8Array): string {
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) zeros++;
  // Little-endian base-58 digits of the big-endian number in `bytes`.
  const digits: number[] = [];
  for (let i = zeros; i < bytes.length; i++) {
    let carry = bytes[i] as number;
    for (let j = 0; j < digits.length; j++) {
      carry += (digits[j] as number) << 8;
      digits[j] = carry % 58;
      carry = Math.floor(carry / 58);
    }
    while (carry > 0) {
      digits.push(carry % 58);
      carry = Math.floor(carry / 58);
    }
  }
  let out = '1'.repeat(zeros);
  for (let i = digits.length - 1; i >= 0; i--) out += ALPHABET[digits[i] as number];
  return out;
}

export function base58Decode(s: string): Uint8Array {
  if (s.length === 0 || s.length > MAX_INPUT) throw new InvalidInputError('base58: bad length');
  let zeros = 0;
  while (zeros < s.length && s[zeros] === '1') zeros++;
  // Little-endian base-256 bytes of the number.
  const bytes: number[] = [];
  for (let i = zeros; i < s.length; i++) {
    const v = INDEX.get(s[i] as string);
    if (v === undefined) throw new InvalidInputError('base58: invalid character');
    let carry = v;
    for (let j = 0; j < bytes.length; j++) {
      carry += (bytes[j] as number) * 58;
      bytes[j] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      bytes.push(carry & 0xff);
      carry >>= 8;
    }
  }
  const out = new Uint8Array(zeros + bytes.length);
  for (let i = 0; i < bytes.length; i++) out[out.length - 1 - i] = bytes[i] as number;
  return out;
}

function checksum(payload: Uint8Array): Uint8Array {
  return sha256(sha256(payload)).slice(0, 4);
}

/** Base58Check-encode `version ‖ payload`. */
export function base58CheckEncode(version: number, payload: Uint8Array): string {
  const body = concatBytes(Uint8Array.of(version), payload);
  return base58Encode(concatBytes(body, checksum(body)));
}

/**
 * Decode a Base58Check string, verify the checksum and the version byte, and return the payload
 * (without the version byte).
 */
export function base58CheckDecode(s: string, version: number): Uint8Array {
  const raw = base58Decode(s);
  if (raw.length < 5) throw new InvalidInputError('base58check: too short');
  const body = raw.slice(0, raw.length - 4);
  if (!bytesEqual(checksum(body), raw.slice(raw.length - 4))) {
    throw new InvalidInputError('base58check: bad checksum');
  }
  if (body[0] !== version) throw new InvalidInputError(`base58check: version byte ${body[0]}, expected ${version}`);
  return body.slice(1);
}
