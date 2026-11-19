#!/usr/bin/env node
/**
 * Container entrypoint of OpenTab's Railway services:
 *
 *   node infra/entrypoint.mjs <command> [args...]
 *
 * Railway has no secret files: secrets arrive as base64 variables. This process
 *
 * 1. materializes them into a fresh 0700 directory on a tmpfs (`/dev/shm` unless
 *    OPENTAB_SECRETS_PARENT names another tmpfs) as 0600 files:
 *    - `SECRET_FILE__<VAR>=<base64>` becomes the file `<dir>/<var>`, and `<VAR>` is set to its path
 *      (for example `SECRET_FILE__SPONSOR_KEY_FILE` sets `SPONSOR_KEY_FILE`);
 *    - `KEYD_KEY__<LABEL>=<base64 of a keyd key file>` becomes `<dir>/keyd/<name>.key.json`, where
 *      `<name>` is the key's own name;
 *    and removes every one of those variables from the environment the children see;
 * 2. when keyd keys were given, starts keyd (`opentab-keyd serve`) on a Unix socket in
 *    `<dir>/run`, with its lane state in KEYD_STATE_DIR (a volume), waits for the socket, deletes
 *    the key files (keyd holds the keys in memory) and sets KEYD_SOCKET for the service;
 * 3. starts the service with the cleaned environment, forwards SIGTERM/SIGINT, and when either
 *    process exits stops the other, deletes the directory and exits with the service's status, so
 *    Railway restarts the container and every secret is materialized afresh.
 *
 * Started as root (the image's default, so a Railway volume is writable), it gives the volume to
 * the run user (OPENTAB_RUN_UID/GID, default 1000, the image's `node` user) and runs keyd and the
 * service as that user. Logs are JSON lines that name variables and sizes, never values.
 */
import { spawn } from 'node:child_process';
import { chmodSync, chownSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SECRET_FILE_PREFIX = 'SECRET_FILE__';
const KEYD_KEY_PREFIX = 'KEYD_KEY__';
/** Largest decoded secret accepted. */
const MAX_SECRET_BYTES = 1024 * 1024;
const TARGET_RE = /^[A-Z][A-Z0-9_]{0,127}$/;
const LABEL_RE = /^[A-Z0-9][A-Z0-9_]{0,63}$/;
const KEY_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
/** Variables a materialized file path must never replace. */
const PROTECTED = /^(PATH|HOME|SHELL|USER|PWD|TMPDIR|NODE_.*|LD_.*|DYLD_.*|KEYD_SOCKET|KEYD_KEY_DIR)$/;
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
/** keyd's own settings, which the service does not get (it gets KEYD_SOCKET and its key name). */
const KEYD_ONLY = /^KEYD_(BUREAU|GENESIS|STATE_DIR|MARKER_PATH|AUDIT_LOG|KEY_DIR|RESTORED|GRPC_HOST|GRPC_PORT|CI_OWNERS|MAX_TAB_LIMIT|MAX_PRICE|MAX_SKEW_MS|READY_TIMEOUT_MS)$/;

/** A configuration problem: reported by name only, and the container stops. */
export class EntrypointError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = 'EntrypointError';
  }
}

/**
 * @param {'info' | 'warn' | 'error'} level
 * @param {string} msg
 * @param {Record<string, unknown>} [fields]
 */
function log(level, msg, fields = {}) {
  process.stderr.write(`${JSON.stringify({ time: new Date().toISOString(), level, name: 'entrypoint', msg, ...fields })}\n`);
}

/**
 * Strict base64 (standard alphabet, whitespace ignored, canonical padding).
 * @param {string} name the variable, for errors
 * @param {string} raw
 * @returns {Buffer}
 */
export function decodeBase64(name, raw) {
  const text = raw.replace(/\s+/g, '');
  if (text === '' || text.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(text)) throw new EntrypointError(`${name} is not base64`);
  const bytes = Buffer.from(text, 'base64');
  if (bytes.toString('base64') !== text) throw new EntrypointError(`${name} is not canonical base64`);
  if (bytes.length > MAX_SECRET_BYTES) throw new EntrypointError(`${name} decodes to more than ${MAX_SECRET_BYTES} bytes`);
  return bytes;
}

/**
 * Whether `dir` is on a tmpfs, from /proc/mounts (the longest mount point containing it).
 * @param {string} dir
 * @param {string} [mounts]
 */
export function onTmpfs(dir, mounts = readFileSync('/proc/mounts', 'utf8')) {
  let best = { point: '', type: '' };
  for (const line of mounts.split('\n')) {
    const [, point, type] = line.split(' ');
    if (point === undefined || type === undefined) continue;
    const p = point.replace(/\\040/g, ' ');
    const inside = dir === p || dir.startsWith(p.endsWith('/') ? p : `${p}/`);
    if (inside && p.length > best.point.length) best = { point: p, type };
  }
  return best.type === 'tmpfs' || best.type === 'ramfs';
}

/**
 * @typedef {Record<string, string | undefined>} Env
 * @typedef {{ variable: string; target: string; bytes: Buffer }} SecretFile
 * @typedef {{ variable: string; keyName: string; bytes: Buffer }} KeydKey
 * @typedef {{ childEnv: Env; files: SecretFile[]; keys: KeydKey[] }} SecretPlan
 * @typedef {{ uid: number; gid: number }} Owner
 */

/**
 * Splits `env` into what the children see and the secrets to write. Throws EntrypointError for a
 * malformed or conflicting variable (fail closed: nothing starts).
 * @param {Env} env
 * @returns {SecretPlan}
 */
export function planSecrets(env) {
  /** @type {Env} */
  const childEnv = { ...env };
  /** @type {SecretFile[]} */
  const files = [];
  /** @type {KeydKey[]} */
  const keys = [];
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (name.startsWith(SECRET_FILE_PREFIX)) {
      const target = name.slice(SECRET_FILE_PREFIX.length);
      if (!TARGET_RE.test(target) || PROTECTED.test(target)) throw new EntrypointError(`${name}: ${target} cannot be set to a secret file`);
      if (env[target] !== undefined && env[target] !== '') throw new EntrypointError(`${name}: ${target} is already set; set one or the other`);
      files.push({ variable: name, target, bytes: decodeBase64(name, value) });
      delete childEnv[name];
    } else if (name.startsWith(KEYD_KEY_PREFIX)) {
      const label = name.slice(KEYD_KEY_PREFIX.length);
      if (!LABEL_RE.test(label)) throw new EntrypointError(`${name}: the label must be upper-case letters, digits and _`);
      const bytes = decodeBase64(name, value);
      /** @type {unknown} */
      let parsed;
      try {
        parsed = JSON.parse(bytes.toString('utf8'));
      } catch {
        throw new EntrypointError(`${name} is not a keyd key file (JSON)`);
      }
      const keyName = typeof parsed === 'object' && parsed !== null ? /** @type {{ name?: unknown }} */ (parsed).name : undefined;
      if (typeof keyName !== 'string' || !KEY_NAME_RE.test(keyName)) throw new EntrypointError(`${name}: the key file has no valid name`);
      if (keys.some((k) => k.keyName === keyName)) throw new EntrypointError(`${name}: a key named ${keyName} is given twice`);
      keys.push({ variable: name, keyName, bytes });
      delete childEnv[name];
    }
  }
  return { childEnv, files, keys };
}

/**
 * Writes the planned secrets into a fresh private directory under `parent` (none when there are no secrets).
 * @param {SecretPlan} plan
 * @param {string} parent
 * @param {Owner | null} owner
 * @returns {{ dir: string | null; env: Env; keyDir: string | null }}
 */
export function materialize(plan, parent, owner) {
  if (plan.files.length === 0 && plan.keys.length === 0) return { dir: null, env: { ...plan.childEnv }, keyDir: null };
  const dir = mkdtempSync(path.join(parent, 'opentab-'));
  chmodSync(dir, 0o700);
  /** @param {string} p */
  const own = (p) => {
    if (owner !== null) chownSync(p, owner.uid, owner.gid);
  };
  own(dir);
  const env = { ...plan.childEnv };
  for (const f of plan.files) {
    const file = path.join(dir, f.target.toLowerCase());
    writeFileSync(file, f.bytes, { mode: 0o600, flag: 'wx' });
    own(file);
    f.bytes.fill(0);
    env[f.target] = file;
    log('info', 'secret file materialized', { variable: f.variable, sets: f.target, bytes: statSync(file).size });
  }
  let keyDir = null;
  if (plan.keys.length > 0) {
    keyDir = path.join(dir, 'keyd');
    mkdirSync(keyDir, { mode: 0o700 });
    own(keyDir);
    for (const k of plan.keys) {
      const file = path.join(keyDir, `${k.keyName}.key.json`);
      writeFileSync(file, k.bytes, { mode: 0o600, flag: 'wx' });
      own(file);
      k.bytes.fill(0);
      log('info', 'keyd key materialized', { variable: k.variable, key: k.keyName });
    }
    const run = path.join(dir, 'run');
    mkdirSync(run, { mode: 0o700 });
    own(run);
  }
  return { dir, env, keyDir };
}

/**
 * The environment keyd gets: its own settings and the basics, nothing of the service's.
 * @param {Env} env
 * @param {string} dir
 * @param {string} keyDir
 * @returns {Record<string, string>}
 */
export function keydEnv(env, dir, keyDir) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const k of ['PATH', 'HOME', 'NODE_ENV', 'TZ']) {
    const v = env[k];
    if (v !== undefined) out[k] = v;
  }
  for (const [k, v] of Object.entries(env)) if (k.startsWith('KEYD_') && v !== undefined) out[k] = v;
  if (out.KEYD_BUREAU === undefined && env.BUREAU !== undefined) out.KEYD_BUREAU = env.BUREAU;
  out.KEYD_KEY_DIR = keyDir;
  out.KEYD_SOCKET = path.join(dir, 'run', 'keyd.sock');
  return out;
}

/**
 * @param {() => boolean} check
 * @param {number} timeoutMs
 * @param {import('node:child_process').ChildProcess} child
 */
async function waitFor(check, timeoutMs, child) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    if (child.exitCode !== null || child.signalCode !== null) throw new EntrypointError('keyd exited before it was ready');
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new EntrypointError(`keyd was not ready within ${timeoutMs} ms`);
}

/**
 * @param {Env} env
 * @returns {Owner | null}
 */
function runOwner(env) {
  if (typeof process.getuid !== 'function' || process.getuid() !== 0) return null;
  const uid = Number(env.OPENTAB_RUN_UID ?? '1000');
  const gid = Number(env.OPENTAB_RUN_GID ?? '1000');
  if (!Number.isInteger(uid) || !Number.isInteger(gid) || uid <= 0 || gid <= 0) throw new EntrypointError('OPENTAB_RUN_UID/GID must be positive integers');
  return { uid, gid };
}

/** @param {string[]} argv */
async function main(argv) {
  const command = argv[0];
  if (command === undefined) throw new EntrypointError('usage: entrypoint.mjs <command> [args...]');
  const owner = runOwner(process.env);
  const volume = process.env.OPENTAB_VOLUME;
  if (owner !== null && volume !== undefined && existsSync(volume)) chownSync(volume, owner.uid, owner.gid);

  const plan = planSecrets(process.env);
  const parent = process.env.OPENTAB_SECRETS_PARENT ?? '/dev/shm';
  if (plan.files.length + plan.keys.length > 0) {
    if (!existsSync(parent)) throw new EntrypointError(`${parent} does not exist; set OPENTAB_SECRETS_PARENT to a tmpfs`);
    const allowDisk = process.env.OPENTAB_SECRETS_ALLOW_DISK === '1';
    let tmpfs = false;
    try {
      tmpfs = onTmpfs(path.resolve(parent));
    } catch {
      tmpfs = false;
    }
    if (!tmpfs && !allowDisk) throw new EntrypointError(`${parent} is not a tmpfs; secrets are never written to disk (OPENTAB_SECRETS_PARENT)`);
    if (!tmpfs) log('warn', 'secrets directory is not on a tmpfs (OPENTAB_SECRETS_ALLOW_DISK=1)', { parent });
  }
  const { dir, env, keyDir } = materialize(plan, parent, owner);
  delete env.OPENTAB_SECRETS_ALLOW_DISK;
  const ids = owner === null ? {} : { uid: owner.uid, gid: owner.gid };
  /** @type {import('node:child_process').ChildProcess[]} */
  const children = [];
  let exiting = false;

  const cleanup = () => {
    if (dir !== null) rmSync(dir, { recursive: true, force: true });
  };
  /** @param {NodeJS.Signals} signal */
  const stopAll = (signal) => {
    for (const c of children) if (c.exitCode === null && c.signalCode === null) c.kill(signal);
  };
  for (const signal of /** @type {const} */ (['SIGTERM', 'SIGINT'])) {
    process.on(signal, () => {
      if (children.length === 0) {
        cleanup();
        process.exit(0);
      }
      stopAll(signal);
    });
  }

  if (dir !== null && keyDir !== null) {
    const kEnv = keydEnv(env, dir, keyDir);
    const keyd = spawn(process.execPath, [path.join(REPO_ROOT, 'packages/keyd/bin/opentab-keyd.mjs'), 'serve'], { env: kEnv, stdio: ['ignore', 'inherit', 'inherit'], ...ids });
    children.push(keyd);
    keyd.on('exit', (code, signal) => {
      if (exiting) return;
      exiting = true;
      log('error', 'keyd exited; stopping the service', { code, signal });
      stopAll('SIGTERM');
      cleanup();
      process.exit(1);
    });
    const socket = path.join(dir, 'run', 'keyd.sock');
    await waitFor(() => existsSync(socket), Number(process.env.KEYD_READY_TIMEOUT_MS ?? '30000'), keyd);
    rmSync(keyDir, { recursive: true, force: true });
    env.KEYD_SOCKET = socket;
    log('info', 'keyd ready; key files removed', { keys: plan.keys.length });
  }
  for (const k of Object.keys(env)) if (KEYD_ONLY.test(k)) delete env[k];

  const service = spawn(command, argv.slice(1), { env, stdio: 'inherit', ...ids });
  children.push(service);
  service.on('error', (e) => {
    log('error', 'the service could not start', { command, error: /** @type {NodeJS.ErrnoException} */ (e).code ?? e.name });
    exiting = true;
    stopAll('SIGTERM');
    cleanup();
    process.exit(127);
  });
  service.on('exit', (code, signal) => {
    if (exiting) return;
    exiting = true;
    log(code === 0 ? 'info' : 'error', 'service exited', { code, signal });
    stopAll('SIGTERM');
    cleanup();
    process.exit(code ?? 1);
  });
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((e) => {
    log('error', 'entrypoint failed', { error: e instanceof EntrypointError ? e.message : (e?.code ?? e?.name ?? 'error') });
    process.exit(1);
  });
}
