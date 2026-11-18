/**
 * The attestor's signing port.
 *
 * `KeyIdentity` and `AttestorSigner` come from `@opentab/keyd`; production passes keyd's signer
 * (the daemon over its socket, see main.ts). {@link SeedAttestorSigner} signs in-process from a
 * 32-byte seed read from a file outside the repository, for dev, CI and tests.
 */
import {
  ATTESTOR_KEY_NAMESPACE,
  type ConsentAttestationV1,
  ConsentAttestationV1Codec,
  ed25519KeyId,
  ed25519PublicKey,
  type ExternalKeyId,
} from '@opentab/codec';
import type { AttestorSigner } from '@opentab/keyd';

export type { AttestorSigner, KeyIdentity } from '@opentab/keyd';

/** An in-process attestor signer bound under `ccdtab:attestor-v1`. For dev, CI and tests. */
export class SeedAttestorSigner implements AttestorSigner {
  readonly #seed: Uint8Array;
  readonly #publicKey: Uint8Array;

  constructor(seed: Uint8Array) {
    this.#seed = Uint8Array.from(seed);
    this.#publicKey = ed25519PublicKey(this.#seed);
  }

  async keyId(): Promise<ExternalKeyId> {
    return ed25519KeyId(this.#publicKey, ATTESTOR_KEY_NAMESPACE);
  }

  async publicKey(): Promise<Uint8Array> {
    return Uint8Array.from(this.#publicKey);
  }

  async signAttestation(attestation: ConsentAttestationV1): Promise<Uint8Array> {
    return ConsentAttestationV1Codec.sign(attestation, this.#seed);
  }
}
