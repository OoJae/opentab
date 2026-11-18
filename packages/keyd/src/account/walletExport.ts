/**
 * Concordium Browser Wallet account key exports (web-sdk `WalletExportFormat`), loaded from a path
 * supplied at runtime that must be an owner-only file. Every key pair is checked (the verify key
 * must match the sign key) and the sign keys are held as {@link Ed25519Secret}s, never as strings.
 */
import { accountAddressFromBase58, bytesEqual, fromHex, fromUtf8 } from '@opentab/codec';
import { z } from 'zod';
import { KeydError } from '../errors.js';
import { readPrivateFile } from '../fsutil.js';
import { Ed25519Secret } from '../keys/secret.js';

const MAX_EXPORT_BYTES = 64 * 1024;
const hex32 = z.string().regex(/^[0-9a-fA-F]{64}$/);
const index = z.string().regex(/^(0|[1-9][0-9]{0,2})$/).transform(Number).refine((n) => n <= 255);

const exportSchema = z.object({
  type: z.string().max(128),
  v: z.number().int(),
  environment: z.string().max(32),
  value: z.object({
    address: z.string().max(64),
    accountKeys: z.object({
      keys: z.record(z.string(), z.object({ keys: z.record(z.string(), z.object({ signKey: hex32, verifyKey: hex32 })), threshold: z.number().int() })),
      threshold: z.number().int(),
    }),
    credentials: z.record(z.string(), z.string()),
  }),
});

export interface WalletKey {
  credential: number;
  key: number;
  secret: Ed25519Secret;
}

export interface LoadedWallet {
  /** Base58check account address. */
  address: string;
  /** 32-byte account address. */
  addressBytes: Uint8Array;
  environment: string;
  /** Every key pair in the export, ordered by (credential, key). */
  keys: WalletKey[];
}

export interface WalletLoadOptions {
  /** Required export environment (default `testnet`). */
  environment?: string;
}

/** Parses an already-read export; see {@link loadWalletExport}. */
export function parseWalletExport(json: unknown, opts: WalletLoadOptions = {}): LoadedWallet {
  const parsed = exportSchema.safeParse(json);
  if (!parsed.success) throw new KeydError('key_file_invalid', 'not a Concordium wallet key export');
  const { environment, value } = parsed.data;
  const want = opts.environment ?? 'testnet';
  if (environment !== want) throw new KeydError('wrong_network', `the wallet export is for ${environment}, not ${want}`);
  let addressBytes: Uint8Array;
  try {
    addressBytes = accountAddressFromBase58(value.address);
  } catch {
    throw new KeydError('key_file_invalid', 'the wallet export has an invalid account address');
  }
  const keys: WalletKey[] = [];
  for (const [cred, credKeys] of Object.entries(value.accountKeys.keys)) {
    for (const [key, pair] of Object.entries(credKeys.keys)) {
      const credential = index.safeParse(cred);
      const keyIndex = index.safeParse(key);
      if (!credential.success || !keyIndex.success) throw new KeydError('key_file_invalid', 'invalid credential or key index');
      const seed = fromHex(pair.signKey.toLowerCase(), 32);
      const secret = new Ed25519Secret(seed);
      seed.fill(0);
      if (!bytesEqual(secret.publicKey, fromHex(pair.verifyKey.toLowerCase(), 32))) {
        secret.destroy();
        throw new KeydError('key_file_invalid', `key ${cred}:${key}: verifyKey does not match signKey`);
      }
      keys.push({ credential: credential.data, key: keyIndex.data, secret });
    }
  }
  if (keys.length === 0) throw new KeydError('key_file_invalid', 'the wallet export holds no keys');
  keys.sort((a, b) => a.credential - b.credential || a.key - b.key);
  return { address: value.address, addressBytes, environment, keys };
}

/** Reads a Browser Wallet key export from `file` (owner-only, no symlinks) and parses it. */
export async function loadWalletExport(file: string, opts: WalletLoadOptions = {}): Promise<LoadedWallet> {
  const bytes = await readPrivateFile(file, MAX_EXPORT_BYTES);
  let json: unknown;
  try {
    json = JSON.parse(fromUtf8(bytes));
  } catch {
    throw new KeydError('key_file_invalid', `${file} is not valid JSON`);
  } finally {
    bytes.fill(0);
  }
  return parseWalletExport(json, opts);
}

/** Wipes the wallet's keys from memory (best effort). */
export function destroyWallet(wallet: LoadedWallet): void {
  for (const k of wallet.keys) k.secret.destroy();
}
