/**
 * Loading 32-byte secrets (attestor seeds, the subject-key HMAC key, the audit encryption key) from
 * files that live outside the repository.
 *
 * A file holds either exactly 32 raw bytes or 64 hex characters (an optional trailing newline is
 * allowed). It must be a regular file readable by its owner only (no group or other permission
 * bits), so a mis-permissioned key fails the service at startup instead of running exposed.
 */
import { readFileSync, statSync } from 'node:fs';

export const SECRET_LENGTH = 32;
const MAX_FILE_BYTES = 128;

export class SecretFileError extends Error {
  override readonly name = 'SecretFileError';
}

/** Parses secret file contents: 32 raw bytes, or 64 hex characters with an optional newline. */
export function parseSecret(contents: Uint8Array, what: string): Uint8Array {
  if (contents.length === SECRET_LENGTH) return Uint8Array.from(contents);
  const text = new TextDecoder('utf-8', { fatal: false }).decode(contents).replace(/\r?\n$/, '');
  if (/^[0-9a-fA-F]{64}$/.test(text)) {
    const out = new Uint8Array(SECRET_LENGTH);
    for (let i = 0; i < SECRET_LENGTH; i++) out[i] = Number.parseInt(text.slice(2 * i, 2 * i + 2), 16);
    return out;
  }
  throw new SecretFileError(`${what}: expected 32 raw bytes or 64 hex characters`);
}

/** Reads and validates a secret file. Never includes the contents in an error. */
export function readSecretFile(path: string, what: string): Uint8Array {
  let st;
  try {
    st = statSync(path);
  } catch {
    throw new SecretFileError(`${what}: cannot read ${path}`);
  }
  if (!st.isFile()) throw new SecretFileError(`${what}: ${path} is not a regular file`);
  if ((st.mode & 0o077) !== 0) {
    throw new SecretFileError(`${what}: ${path} must not be readable by group or others (chmod 600)`);
  }
  if (st.size > MAX_FILE_BYTES) throw new SecretFileError(`${what}: ${path} is too large for a key file`);
  return parseSecret(readFileSync(path), what);
}
