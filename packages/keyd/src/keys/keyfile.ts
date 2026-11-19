/**
 * keyd key files: one owner-only JSON file per key in KEYD_KEY_DIR (default ~/.opentab/keyd).
 *
 * `<name>.key.json` = { format, name, role, seed (hex), publicKey (hex), createdAt }.
 * Files and the directory must have no group/world access; symlinks are refused; the public key
 * must match the seed. Seeds are never logged.
 */
import { randomBytes } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { bytesEqual, fromHex, fromUtf8, toHex } from '@opentab/codec';
import { z } from 'zod';
import { KeydError } from '../errors.js';
import { assertPrivateDir, ensurePrivateDir, exists, readPrivateFile, writeFileExclusive } from '../fsutil.js';
import { KEY_ROLES, type KeyRole } from '../roles.js';
import { assertKeyName, KEY_NAME_RE, keyFromSeed, type LoadedKey } from './key.js';

export const KEY_FILE_FORMAT = 'opentab-keyd-key/v1';
export const KEY_FILE_SUFFIX = '.key.json';
const MAX_KEY_FILE_BYTES = 4096;

const hex32 = z.string().regex(/^[0-9a-f]{64}$/, 'expected 32 bytes of lowercase hex');

const keyFileSchema = z.strictObject({
  format: z.literal(KEY_FILE_FORMAT),
  name: z.string().regex(KEY_NAME_RE),
  role: z.enum(KEY_ROLES),
  seed: hex32,
  publicKey: hex32,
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

/** Reads and checks one key file (permissions, schema, seed/public key match). */
export async function readKeyFile(file: string): Promise<LoadedKey> {
  const bytes = await readPrivateFile(file, MAX_KEY_FILE_BYTES);
  let json: unknown;
  try {
    json = JSON.parse(fromUtf8(bytes));
  } catch {
    throw new KeydError('key_file_invalid', `${file} is not valid JSON`);
  }
  const parsed = keyFileSchema.safeParse(json);
  if (!parsed.success) throw new KeydError('key_file_invalid', `${file} is not an ${KEY_FILE_FORMAT} key file`);
  const { name, role, seed, publicKey } = parsed.data;
  if (path.basename(file) !== `${name}${KEY_FILE_SUFFIX}`) {
    throw new KeydError('key_file_invalid', `${file} holds key "${name}" but is not named ${name}${KEY_FILE_SUFFIX}`);
  }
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

/** Generates a fresh key and writes it as `<dir>/<name>.key.json` (mode 0600, never overwriting). */
export async function generateKeyFile(dir: string, name: string, role: KeyRole, now: Date = new Date()): Promise<LoadedKey> {
  const file = keyFilePath(dir, name);
  await ensurePrivateDir(dir);
  const seed = new Uint8Array(randomBytes(32));
  try {
    const key = keyFromSeed(name, role, seed);
    const body = {
      format: KEY_FILE_FORMAT,
      name,
      role,
      seed: toHex(seed),
      publicKey: toHex(key.secret.publicKey),
      createdAt: now.toISOString(),
    };
    try {
      await writeFileExclusive(file, `${JSON.stringify(body, null, 2)}\n`, 0o600);
    } catch (err) {
      key.secret.destroy();
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
        throw new KeydError('key_file_invalid', `${file} already exists; keyd never overwrites a key`);
      }
      throw err;
    }
    return key;
  } finally {
    seed.fill(0);
  }
}
