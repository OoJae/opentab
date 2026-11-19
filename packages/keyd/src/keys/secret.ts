/**
 * An ed25519 secret seed that cannot leak through logging: it lives in a private field, and
 * `toJSON` and `util.inspect` show only the public key.
 */
import { inspect } from 'node:util';
import { ED25519_SEED_LENGTH, ed25519PublicKey, ed25519Sign, toHex } from '@opentab/codec';
import { KeydError } from '../errors.js';

export class Ed25519Secret {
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
