/**
 * EVM-CI's keyd key file, for the setup steps only: create it (a keyd secp256k1 buyer key, as
 * `opentab-keyd create --role buyer --key-type secp256k1 --namespace eip155:84532 evm-ci` does), read
 * its public key, and sign its CIS-8 binding with the 65-byte `ethereum-personal-sign` proof (as
 * `opentab-keyd cis8-proof` does). Like @opentab/onboard's KeydSessionKeys, the key file is read by
 * path with keyd's own key-file code, the secret is wiped right after, and nothing secret is
 * returned or logged. Every voucher, agreement and close is signed by a keyd daemon the run starts
 * on this key directory.
 */
import { existsSync } from 'node:fs';
import { CIS8_CANONICAL_TAG, evmAddress, type ExternalKeyId, fromUtf8, parseEthereumSignature, secp256k1VerifyEip191 } from '@opentab/codec';
import { generateKeyFile, keyFilePath, type LoadedKey, readKeyFile } from '@opentab/keyd';

/** EVM-CI's public facts. */
export interface EvmKeyInfo {
  readonly name: string;
  readonly keyId: ExternalKeyId;
  /** EIP-55 address of the key. */
  readonly address: string;
}

function infoOf(key: LoadedKey, namespace: string): EvmKeyInfo {
  if (key.role !== 'buyer') throw new Error(`keyd key ${key.name} has role ${key.role}, not buyer`);
  if (key.secret.keyType !== 'secp256k1') throw new Error(`keyd key ${key.name} is not a secp256k1 key`);
  if (key.keyId.namespace !== namespace) throw new Error(`keyd key ${key.name} is bound under ${key.keyId.namespace}, not ${namespace}`);
  const keyId = { namespace: key.keyId.namespace, keyType: key.keyId.keyType, publicKey: Uint8Array.from(key.keyId.publicKey) };
  return { name: key.name, keyId, address: evmAddress(keyId.publicKey) };
}

export class EvmKeyFiles {
  readonly dir: string;

  constructor(dir: string) {
    this.dir = dir;
  }

  /** The key file of `name` (the dry run checks that it exists, and never opens it). */
  file(name: string): string {
    return keyFilePath(this.dir, name);
  }

  exists(name: string): boolean {
    return existsSync(this.file(name));
  }

  /**
   * The key `name`: loaded when its file exists (it must be a secp256k1 buyer key under
   * `namespace`), else created (mode 0600 in a 0700 directory, never overwriting).
   */
  async ensure(name: string, namespace: string): Promise<EvmKeyInfo & { readonly created: boolean }> {
    let key: LoadedKey;
    let created = false;
    try {
      key = await readKeyFile(this.file(name));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
      key = await generateKeyFile(this.dir, name, 'buyer', { keyType: 'secp256k1', namespace });
      created = true;
    }
    try {
      return { ...infoOf(key, namespace), created };
    } finally {
      key.secret.destroy();
    }
  }

  /**
   * The CIS-8 `ethereum-personal-sign` proof of key `name` over `canonical` (the codec's
   * `cis8EvmCanonicalMessage`): 65 bytes `r‖s‖v`. Only CIS-8 canonical bytes are signed, and the
   * proof is checked before it is returned.
   */
  async signCis8Proof(name: string, canonical: Uint8Array): Promise<Uint8Array> {
    if (fromUtf8(canonical.subarray(0, CIS8_CANONICAL_TAG.length)) !== CIS8_CANONICAL_TAG) throw new Error('not a CIS-8 canonical message');
    const key = await readKeyFile(this.file(name));
    try {
      if (key.secret.keyType !== 'secp256k1') throw new Error(`keyd key ${name} is not a secp256k1 key`);
      const proof = key.secret.signCis8Proof(canonical);
      parseEthereumSignature(proof);
      if (!secp256k1VerifyEip191(proof.subarray(0, 64), canonical, key.keyId.publicKey)) throw new Error('the CIS-8 proof does not verify under the key');
      return proof;
    } finally {
      key.secret.destroy();
    }
  }
}
