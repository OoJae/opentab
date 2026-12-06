/**
 * keyd key files: one owner-only JSON file per key in KEYD_KEY_DIR (default ~/.opentab/keyd).
 *
 * - `opentab-keyd-key/v1`, an ed25519 key (every role):
 *   `<name>.key.json` = { format, name, role, seed (hex), publicKey (hex), createdAt }.
 * - `opentab-keyd-key/v2`, a secp256k1 key (an EVM buyer session key, spec §1.2):
 *   `<name>.key.json` = { format, name, role: "buyer", keyType: "secp256k1",
 *   namespace: "eip155:<chain id>", secret (hex, 32 bytes), publicKey (hex, 33 bytes compressed),
 *   address (EIP-55), createdAt }.
 *
 * Files and the directory must have no group/world access; symlinks are refused; the public key
 * must match the secret (and a v2 address the public key). Secrets are never logged.
 */
import { randomBytes } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BASE_SEPOLIA_CAIP2, bytesEqual, evmAddress, fromHex, fromUtf8, toHex } from '@opentab/codec';
import { z } from 'zod';
import { KeydError } from '../errors.js';
import { assertPrivateDir, ensurePrivateDir, exists, readPrivateFile, writeFileExclusive } from '../fsutil.js';
import { assertKeyTypeForRole, KEY_ROLES, type KeyRole } from '../roles.js';
import { assertEip155Namespace, assertKeyName, KEY_NAME_RE, keyFromSecp256k1Secret, keyFromSeed, type LoadedKey } from './key.js';
import { type KeyType, Secp256k1Secret } from './secret.js';

/** The format of an ed25519 key file. */
export const KEY_FILE_FORMAT = 'opentab-keyd-key/v1';
/** The format of a secp256k1 (EVM buyer session) key file. */
export const KEY_FILE_FORMAT_V2 = 'opentab-keyd-key/v2';
export const KEY_FILE_SUFFIX = '.key.json';
const MAX_KEY_FILE_BYTES = 4096;

const hex32 = z.string().regex(/^[0-9a-f]{64}$/, 'expected 32 bytes of lowercase hex');
const hex33 = z.string().regex(/^0[23][0-9a-f]{64}$/, 'expected a 33-byte compressed secp256k1 key in lowercase hex');

const keyFileSchema = z.strictObject({
  format: z.literal(KEY_FILE_FORMAT),
  name: z.string().regex(KEY_NAME_RE),
  role: z.enum(KEY_ROLES),
  seed: hex32,
  publicKey: hex32,
  createdAt: z.string().max(64),
});

const keyFileV2Schema = z.strictObject({
  format: z.literal(KEY_FILE_FORMAT_V2),
  name: z.string().regex(KEY_NAME_RE),
  role: z.enum(KEY_ROLES),
  keyType: z.literal('secp256k1'),
  namespace: z.string().regex(/^eip155:[1-9][0-9]{0,31}$/),
  secret: hex32,
  publicKey: hex33,
  address: z.string().regex(/^0x[0-9a-fA-F]{40}$/),
  createdAt: z.string().max(64),
});

/** KEYD_KEY_DIR, else ~/.opentab/keyd. */
export function defaultKeyDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.KEYD_KEY_DIR ?? path.join(os.homedir(), '.opentab', 'keyd');
}

export function keyFilePath(dir: string, name: string): string {
  assertKeyName(name);
  return path.join(dir, `${name}${KEY_FILE_SUFFIX}`);
}

function checkFileName(file: string, name: string): void {
  if (path.basename(file) !== `${name}${KEY_FILE_SUFFIX}`) {
    throw new KeydError('key_file_invalid', `${file} holds key "${name}" but is not named ${name}${KEY_FILE_SUFFIX}`);
  }
}

/** Reads and checks one key file of either format (permissions, schema, secret/public key match). */
export async function readKeyFile(file: string): Promise<LoadedKey> {
  const bytes = await readPrivateFile(file, MAX_KEY_FILE_BYTES);
  let json: unknown;
  try {
    json = JSON.parse(fromUtf8(bytes));
  } catch {
    throw new KeydError('key_file_invalid', `${file} is not valid JSON`);
  }
  if ((json as { format?: unknown } | null)?.format === KEY_FILE_FORMAT_V2) return readKeyFileV2(file, json);
  const parsed = keyFileSchema.safeParse(json);
  if (!parsed.success) throw new KeydError('key_file_invalid', `${file} is not an ${KEY_FILE_FORMAT} key file`);
  const { name, role, seed, publicKey } = parsed.data;
  checkFileName(file, name);
  const seedBytes = fromHex(seed, 32);
  try {
    const key = keyFromSeed(name, role, seedBytes);
    if (!bytesEqual(key.secret.publicKey, fromHex(publicKey, 32))) {
      key.secret.destroy();
      throw new KeydError('key_file_invalid', `${file}: publicKey does not match the seed`);
    }
    return key;
  } finally {
    seedBytes.fill(0);
  }
}

/** A v2 (secp256k1) key file: a buyer key whose public key and address match its secret. */
function readKeyFileV2(file: string, json: unknown): LoadedKey {
  const parsed = keyFileV2Schema.safeParse(json);
  if (!parsed.success) throw new KeydError('key_file_invalid', `${file} is not an ${KEY_FILE_FORMAT_V2} key file`);
  const { name, role, namespace, secret, publicKey, address } = parsed.data;
  checkFileName(file, name);
  assertKeyTypeForRole(role, 'secp256k1', name);
  const secretBytes = fromHex(secret, 32);
  try {
    const key = keyFromSecp256k1Secret(name, role, secretBytes, namespace);
    const mismatch = !bytesEqual(key.secret.publicKey, fromHex(publicKey, 33))
      ? 'publicKey does not match the secret'
      : evmAddress(key.secret.publicKey) !== address
        ? 'address is not the EIP-55 address of the public key'
        : null;
    if (mismatch !== null) {
      key.secret.destroy();
      throw new KeydError('key_file_invalid', `${file}: ${mismatch}`);
    }
    return key;
  } finally {
    secretBytes.fill(0);
  }
}

/** Loads every `*.key.json` in `dir` (which must be a private directory). Key names and public keys must be unique. */
export async function loadKeyDir(dir: string): Promise<LoadedKey[]> {
  if (!(await exists(dir))) throw new KeydError('key_file_invalid', `${dir} does not exist; run keygen first`);
  await assertPrivateDir(dir);
  const names = (await fsp.readdir(dir)).filter((f) => f.endsWith(KEY_FILE_SUFFIX)).sort();
  const keys: LoadedKey[] = [];
  const seen = new Set<string>();
  for (const f of names) {
    const key = await readKeyFile(path.join(dir, f));
    const pub = toHex(key.secret.publicKey);
    if (seen.has(pub)) throw new KeydError('key_file_invalid', `${f}: the same key is loaded twice`);
    seen.add(pub);
    keys.push(key);
  }
  return keys;
}

/** How {@link generateKeyFile} makes a key. */
export interface GenerateKeyOptions {
  /** `ed25519` (default, a v1 file) or `secp256k1` (an EVM buyer session key, a v2 file). */
  keyType?: KeyType;
  /** The `eip155:<chain id>` namespace of a secp256k1 key (default `eip155:84532`, Base Sepolia). */
  namespace?: string;
  /** The file's `createdAt` (default now). */
  now?: Date;
}

/** A fresh secp256k1 secret: 32 random bytes in 1..n-1 (drawn again in the negligible other case). */
function randomSecp256k1Secret(): Uint8Array {
  for (;;) {
    const candidate = new Uint8Array(randomBytes(32));
    try {
      new Secp256k1Secret(candidate).destroy();
      return candidate;
    } catch {
      candidate.fill(0);
    }
  }
}

async function writeKey(file: string, key: LoadedKey, body: Record<string, unknown>): Promise<void> {
  try {
    await writeFileExclusive(file, `${JSON.stringify(body, null, 2)}\n`, 0o600);
  } catch (err) {
    key.secret.destroy();
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new KeydError('key_file_invalid', `${file} already exists; keyd never overwrites a key`);
    }
    throw err;
  }
}

/**
 * Generates a fresh key and writes it as `<dir>/<name>.key.json` (mode 0600, never overwriting): an
 * ed25519 key in a v1 file, or with `keyType: 'secp256k1'` an EVM buyer session key in a v2 file
 * (`role_forbidden` for any other role).
 */
export async function generateKeyFile(dir: string, name: string, role: KeyRole, opts: GenerateKeyOptions = {}): Promise<LoadedKey> {
  const keyType = opts.keyType ?? 'ed25519';
  const now = opts.now ?? new Date();
  const file = keyFilePath(dir, name);
  assertKeyTypeForRole(role, keyType, name);
  if (keyType === 'secp256k1') {
    const namespace = opts.namespace ?? BASE_SEPOLIA_CAIP2;
    assertEip155Namespace(namespace);
    await ensurePrivateDir(dir);
    const secret = randomSecp256k1Secret();
    try {
      const key = keyFromSecp256k1Secret(name, role, secret, namespace);
      await writeKey(file, key, {
        format: KEY_FILE_FORMAT_V2,
        name,
        role,
        keyType,
        namespace,
        secret: toHex(secret),
        publicKey: toHex(key.secret.publicKey),
        address: evmAddress(key.secret.publicKey),
        createdAt: now.toISOString(),
      });
      return key;
    } finally {
      secret.fill(0);
    }
  }
  if (opts.namespace !== undefined) throw new KeydError('invalid_params', 'a namespace is given only for a secp256k1 key');
  await ensurePrivateDir(dir);
  const seed = new Uint8Array(randomBytes(32));
  try {
    const key = keyFromSeed(name, role, seed);
    await writeKey(file, key, {
      format: KEY_FILE_FORMAT,
      name,
      role,
      seed: toHex(seed),
      publicKey: toHex(key.secret.publicKey),
      createdAt: now.toISOString(),
    });
    return key;
  } finally {
    seed.fill(0);
  }
}
