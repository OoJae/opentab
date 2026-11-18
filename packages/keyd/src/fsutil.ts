/**
 * Private-file helpers: owner-only directories, permission-checked reads, and durable atomic
 * writes (write a temp file, fsync it, rename it over the target, fsync the directory).
 */
import { randomBytes } from 'node:crypto';
import { constants, promises as fsp } from 'node:fs';
import path from 'node:path';
import { KeydError, type KeydErrorCode } from './errors.js';

const GROUP_WORLD_BITS = 0o077;

function currentUid(): number | undefined {
  return typeof process.getuid === 'function' ? process.getuid() : undefined;
}

function checkOwnerAndMode(what: string, uid: number, mode: number): void {
  const me = currentUid();
  if (me !== undefined && uid !== me) {
    throw new KeydError('insecure_permissions', `${what} is owned by uid ${uid}, not by this user (${me})`);
  }
  if ((mode & GROUP_WORLD_BITS) !== 0) {
    throw new KeydError(
      'insecure_permissions',
      `${what} has mode ${(mode & 0o777).toString(8)}; group and world must have no access (chmod go-rwx)`,
    );
  }
}

/** Fails unless `dir` is a real directory (not a symlink) owned by this user with no group/world access. */
export async function assertPrivateDir(dir: string): Promise<void> {
  const st = await fsp.lstat(dir);
  if (!st.isDirectory()) throw new KeydError('insecure_permissions', `${dir} is not a directory`);
  checkOwnerAndMode(dir, st.uid, st.mode);
}

/** Creates `dir` (and parents) with mode 0700 when missing, then checks it with {@link assertPrivateDir}. */
export async function ensurePrivateDir(dir: string): Promise<void> {
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  await assertPrivateDir(dir);
}

/**
 * Reads a whole file that must be a regular file (symlinks refused) owned by this user with no
 * group/world access, and at most `maxBytes` long (else `tooLarge`).
 */
export async function readPrivateFile(
  file: string,
  maxBytes: number,
  tooLarge: KeydErrorCode = 'key_file_invalid',
): Promise<Uint8Array> {
  let handle: fsp.FileHandle;
  try {
    handle = await fsp.open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ELOOP') {
      throw new KeydError('insecure_permissions', `${file} is a symlink`);
    }
    throw err;
  }
  try {
    const st = await handle.stat();
    if (!st.isFile()) throw new KeydError('insecure_permissions', `${file} is not a regular file`);
    checkOwnerAndMode(file, st.uid, st.mode);
    if (st.size > maxBytes) throw new KeydError(tooLarge, `${file} is larger than ${maxBytes} bytes`);
    const buf = await handle.readFile();
    if (buf.length > maxBytes) throw new KeydError(tooLarge, `${file} is larger than ${maxBytes} bytes`);
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.length);
  } finally {
    await handle.close();
  }
}

/** fsyncs a directory so a rename or create inside it is durable. */
export async function fsyncDir(dir: string): Promise<void> {
  const handle = await fsp.open(dir, constants.O_RDONLY);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/**
 * Durably replaces `file` with `data`: writes `file.tmp-*` with `mode`, fsyncs it, renames it
 * over `file`, then fsyncs the directory. A crash leaves either the old or the new content.
 */
export async function writeFileAtomic(file: string, data: Uint8Array | string, mode = 0o600): Promise<void> {
  const dir = path.dirname(file);
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
  const handle = await fsp.open(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode);
  try {
    try {
      await handle.writeFile(data);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fsp.rename(tmp, file);
  } catch (err) {
    await fsp.rm(tmp, { force: true });
    throw err;
  }
  await fsyncDir(dir);
}

/** Creates `file` exclusively (never overwrites, never follows a symlink) with `mode`, fsyncs it and its directory. */
export async function writeFileExclusive(file: string, data: Uint8Array | string, mode = 0o600): Promise<void> {
  const handle = await fsp.open(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode);
  try {
    await handle.writeFile(data);
    await handle.sync();
  } finally {
    await handle.close();
  }
  await fsyncDir(path.dirname(file));
}

/** Whether `file` exists (without following a final symlink). */
export async function exists(file: string): Promise<boolean> {
  try {
    await fsp.lstat(file);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
}
