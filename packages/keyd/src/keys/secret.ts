/**
 * Key secrets that cannot leak through logging: each lives in a private field, and `toJSON` and
 * `util.inspect` show only the public key.
 *
 * - {@link Ed25519Secret}: an ed25519 seed (every role).
 * - {@link Secp256k1Secret}: a secp256k1 secret, an EVM buyer session key (spec §1.2, §2.0). It signs
 *   the exact ccd-tab/v1 bytes with EIP-191 `personal_sign` as a 64-byte `r‖s` (low S), and its CIS-8
 *   binding with the 65-byte `r‖s‖v` proof of the `ethereum-personal-sign` scheme.
 */
import { createECDH } from 'node:crypto';
import { inspect } from 'node:util';
import {
  CodecError,
  ED25519_SEED_LENGTH,
  eip191Digest,
  ed25519PublicKey,
  ed25519Sign,
  fromHex,
  SECP256K1_N,
  SECP256K1_SECRET_LENGTH,
  secp256k1PublicKey,
  secp256k1SignEip191,
  toHex,
} from '@opentab/codec';
import { KeydError } from '../errors.js';

/** The key types keyd holds: ed25519 (every role) and secp256k1 (EVM buyer session keys only). */
export const KEY_TYPES = ['ed25519', 'secp256k1'] as const;
export type KeyType = (typeof KEY_TYPES)[number];

export class Ed25519Secret {
  readonly keyType = 'ed25519' as const;
  readonly #seed: Uint8Array;
  /** 32-byte public key. */
  readonly publicKey: Uint8Array;

  /** Copies `seed` (32 bytes); the caller may wipe its own copy afterwards. */
  constructor(seed: Uint8Array) {
    if (!(seed instanceof Uint8Array) || seed.length !== ED25519_SEED_LENGTH) {
      throw new KeydError('key_file_invalid', `an ed25519 seed must be ${ED25519_SEED_LENGTH} bytes`);
    }
    this.#seed = Uint8Array.from(seed);
    this.publicKey = ed25519PublicKey(this.#seed);
  }

  /** Raw ed25519 over `message`. Only keyd's typed signing paths call this. */
  sign(message: Uint8Array): Uint8Array {
    return ed25519Sign(message, this.#seed);
  }

  /** A copy of the seed, for writing a key file. Never log or transmit it. */
  exportSeed(): Uint8Array {
    return Uint8Array.from(this.#seed);
  }

  /** Overwrites the seed in memory (best effort; JS cannot guarantee no other copies exist). */
  destroy(): void {
    this.#seed.fill(0);
  }

  toJSON(): { publicKey: string } {
    return { publicKey: toHex(this.publicKey) };
  }

  [inspect.custom](): string {
    return `Ed25519Secret(${toHex(this.publicKey)})`;
  }
}

function bigOf(bytes: Uint8Array): bigint {
  return BigInt(`0x${toHex(bytes)}`);
}

function modN(x: bigint): bigint {
  const r = x % SECP256K1_N;
  return r < 0n ? r + SECP256K1_N : r;
}

/** `a^-1 mod n` (n is prime). */
function invN(a: bigint): bigint {
  let result = 1n;
  let base = modN(a);
  let e = SECP256K1_N - 2n;
  while (e > 0n) {
    if (e & 1n) result = (result * base) % SECP256K1_N;
    base = (base * base) % SECP256K1_N;
    e >>= 1n;
  }
  return result;
}

export class Secp256k1Secret {
  readonly keyType = 'secp256k1' as const;
  readonly #secret: Uint8Array;
  /** 33-byte SEC1 compressed public key (`02`/`03` ‖ x), the form a CIS-8 key id pins. */
  readonly publicKey: Uint8Array;

  /** Copies `secret` (32 bytes, in 1..n-1); the caller may wipe its own copy afterwards. */
  constructor(secret: Uint8Array) {
    if (!(secret instanceof Uint8Array) || secret.length !== SECP256K1_SECRET_LENGTH) {
      throw new KeydError('key_file_invalid', `a secp256k1 secret must be ${SECP256K1_SECRET_LENGTH} bytes`);
    }
    this.#secret = Uint8Array.from(secret);
    try {
      this.publicKey = secp256k1PublicKey(this.#secret);
    } catch (err) {
      this.#secret.fill(0);
      if (err instanceof CodecError) throw new KeydError('key_file_invalid', 'a secp256k1 secret must be in 1..n-1');
      throw err;
    }
  }

  /**
   * The session signature over `message` (spec §2.0): ECDSA secp256k1 over the EIP-191
   * `personal_sign` digest of the exact bytes, deterministic (RFC 6979), low S, as the 64-byte
   * `r‖s`. Only keyd's typed signing paths call this.
   */
  sign(message: Uint8Array): Uint8Array {
    return secp256k1SignEip191(message, this.#secret);
  }

  /**
   * The CIS-8 `ethereum-personal-sign` proof over the canonical message (the caller builds it with
   * the codec's `cis8EvmCanonicalMessage`): the session signature {@link sign} followed by
   * `v = 27 + recovery id`, 65 bytes `r‖s‖v`, as viem's `signMessage({ message: { raw } })` returns.
   *
   * The recovery id is the parity of the y coordinate of `R = k·G`, where `k = (e + r·d) / s mod n`
   * is the nonce of the low-S signature (the signer knows `d`). `R.x mod n = r` is checked.
   */
  signCis8Proof(canonical: Uint8Array): Uint8Array {
    const rs = this.sign(canonical);
    const r = bigOf(rs.subarray(0, 32));
    const s = bigOf(rs.subarray(32));
    const e = modN(bigOf(eip191Digest(canonical)));
    const k = modN((e + r * bigOf(this.#secret)) * invN(s));
    const ecdh = createECDH('secp256k1');
    const kBytes = fromHex(k.toString(16).padStart(64, '0'), 32);
    try {
      ecdh.setPrivateKey(kBytes);
      const point = ecdh.getPublicKey();
      if (modN(bigOf(point.subarray(1, 33))) !== r) throw new KeydError('internal', 'the CIS-8 proof nonce does not match its signature');
      const v = 27 + ((point[64] ?? 0) & 1);
      const out = new Uint8Array(65);
      out.set(rs, 0);
      out[64] = v;
      return out;
    } finally {
      kBytes.fill(0);
    }
  }

  /** A copy of the secret, for writing a key file. Never log or transmit it. */
  exportSecret(): Uint8Array {
    return Uint8Array.from(this.#secret);
  }

  /** Overwrites the secret in memory (best effort; JS cannot guarantee no other copies exist). */
  destroy(): void {
    this.#secret.fill(0);
  }

  toJSON(): { publicKey: string } {
    return { publicKey: toHex(this.publicKey) };
  }

  [inspect.custom](): string {
    return `Secp256k1Secret(${toHex(this.publicKey)})`;
  }
}

/** The secret of a key keyd holds: ed25519 for every role, secp256k1 for EVM buyer session keys. */
export type SessionSecret = Ed25519Secret | Secp256k1Secret;
