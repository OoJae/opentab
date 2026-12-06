/**
 * EVM key files (`opentab-evm-key/v1`): `{format, name, chain, address, publicKeyCompressed,
 * privateKey, createdAt}`, mode 0600, under OPENTAB_KEYS_DIR (default ~/opentab-keys) as
 * `<name>.evm.json`.
 *
 * Two ways in, kept apart on purpose:
 * - {@link readEvmKeyPublic} reads the public fields only (dry runs, addresses, plans); the private
 *   key is never copied out of the parsed file;
 * - {@link loadEvmSigner} loads the private key into a viem account. Callers use it under
 *   `--execute` only. Nothing here prints or returns the private key.
 */
import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { BASE_SEPOLIA_CAIP2, bytesEqual, compressSecp256k1, evmAddress, type ExternalKeyId, fromHex, secp256k1KeyId, toHex } from '@opentab/codec';
import { type Hex, recoverMessageAddress } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

export const EVM_KEY_FORMAT = 'opentab-evm-key/v1';
const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export interface EvmKeyPublic {
  readonly file: string;
  readonly name: string;
  readonly chain: string;
  /** EIP-55. */
  readonly address: string;
  readonly publicKeyCompressed: Uint8Array;
  /** The CIS-8 key id: (eip155:84532, secp256k1-compressed, pk33). */
  readonly keyId: ExternalKeyId;
}

export class EvmKeyError extends Error {
  override readonly name = 'EvmKeyError';
}

export const defaultKeysDir = (): string => process.env.OPENTAB_KEYS_DIR ?? join(homedir(), 'opentab-keys');
export const evmKeyPath = (name: string, dir: string = defaultKeysDir()): string => {
  if (!NAME_RE.test(name)) throw new EvmKeyError(`invalid key name ${JSON.stringify(name)}`);
  return join(dir, `${name}.evm.json`);
};

/** The public part of a key file's JSON text; checks that the address is the public key's. */
export function parseEvmKeyPublic(text: string, file: string): EvmKeyPublic {
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new EvmKeyError(`${file} is not JSON`);
  }
  if (raw === null || typeof raw !== 'object') throw new EvmKeyError(`${file} is not a key file`);
  if (raw.format !== EVM_KEY_FORMAT) throw new EvmKeyError(`${file} is not ${EVM_KEY_FORMAT}`);
  const name = raw.name;
  const chain = raw.chain;
  const address = raw.address;
  const pk = raw.publicKeyCompressed;
  if (typeof name !== 'string' || !NAME_RE.test(name)) throw new EvmKeyError(`${file}: bad name`);
  if (chain !== BASE_SEPOLIA_CAIP2) throw new EvmKeyError(`${file}: chain is ${String(chain)}, not ${BASE_SEPOLIA_CAIP2}`);
  if (typeof pk !== 'string' || !/^0x0[23][0-9a-f]{64}$/.test(pk)) throw new EvmKeyError(`${file}: publicKeyCompressed is not 0x + 33 bytes of lowercase hex`);
  const publicKeyCompressed = fromHex(pk, 33);
  const derived = evmAddress(publicKeyCompressed);
  if (address !== derived) throw new EvmKeyError(`${file}: address ${String(address)} is not the public key's address ${derived}`);
  return { file, name, chain, address: derived, publicKeyCompressed, keyId: secp256k1KeyId(publicKeyCompressed) };
}

async function checkMode(file: string): Promise<void> {
  const s = await stat(file);
  if (!s.isFile()) throw new EvmKeyError(`${file} is not a file`);
  if ((s.mode & 0o077) !== 0) throw new EvmKeyError(`${file} is readable by group or others (mode ${(s.mode & 0o777).toString(8)}); chmod 600 it`);
}

/** Reads a key file's public fields (and checks its mode). The private key is not used. */
export async function readEvmKeyPublic(file: string): Promise<EvmKeyPublic> {
  await checkMode(file);
  return parseEvmKeyPublic(await readFile(file, 'utf8'), file);
}

/** An EVM signer loaded from a key file: signs transactions and raw EIP-191 messages. */
export interface EvmSigner {
  readonly address: string;
  readonly publicKeyCompressed: Uint8Array;
  signTransaction(tx: {
    chainId: number;
    nonce: bigint;
    to: string;
    data: Uint8Array;
    value: bigint;
    gas: bigint;
    maxFeePerGas: bigint;
    maxPriorityFeePerGas: bigint;
  }): Promise<string>;
  /** EIP-191 `personal_sign` over `message`: 65 bytes r‖s‖v. */
  signMessageRaw(message: Uint8Array): Promise<Uint8Array>;
}

/**
 * Loads the private key of `file` into a viem account, after checking the file's mode, format and
 * that the key derives the file's public key and address. Use under `--execute` only.
 */
export async function loadEvmSigner(file: string): Promise<EvmSigner> {
  await checkMode(file);
  const text = await readFile(file, 'utf8');
  const pub = parseEvmKeyPublic(text, file);
  const secret = (JSON.parse(text) as { privateKey?: unknown }).privateKey;
  if (typeof secret !== 'string' || !/^0x[0-9a-f]{64}$/.test(secret)) throw new EvmKeyError(`${file}: privateKey is not 0x + 32 bytes of lowercase hex`);
  const account = privateKeyToAccount(secret as Hex);
  if (!bytesEqual(compressSecp256k1(fromHex(account.publicKey, 65)), pub.publicKeyCompressed) || account.address !== pub.address) {
    throw new EvmKeyError(`${file}: the private key does not match the file's public key`);
  }
  return {
    address: pub.address,
    publicKeyCompressed: pub.publicKeyCompressed,
    async signTransaction(tx) {
      return account.signTransaction({
        type: 'eip1559',
        chainId: tx.chainId,
        nonce: Number(tx.nonce),
        to: tx.to as Hex,
        data: `0x${toHex(tx.data)}`,
        value: tx.value,
        gas: tx.gas,
        maxFeePerGas: tx.maxFeePerGas,
        maxPriorityFeePerGas: tx.maxPriorityFeePerGas,
      });
    },
    async signMessageRaw(message) {
      return fromHex(await account.signMessage({ message: { raw: message } }), 65);
    },
  };
}

/** The address that signed `message` with EIP-191 `personal_sign` (65-byte r‖s‖v), via viem. */
export async function recoverPersonalSignAddress(message: Uint8Array, signature: Uint8Array): Promise<string> {
  return recoverMessageAddress({ message: { raw: message }, signature: `0x${toHex(signature)}` });
}
