#!/usr/bin/env node
/**
 * Container entrypoint of OpenTab's Railway services:
 *
 *   node infra/entrypoint.mjs <command> [args...]
 *
 * Railway has no secret files: secrets arrive as base64 variables. This process
 *
 * 1. materializes them into a fresh directory on a tmpfs (`/dev/shm` unless
 *    OPENTAB_SECRETS_PARENT names another tmpfs) as 0600 files:
 *    - `SECRET_FILE__<VAR>=<base64>` becomes the file `<dir>/<var>`, and `<VAR>` is set to its path
 *      (for example `SECRET_FILE__SPONSOR_KEY_FILE` sets `SPONSOR_KEY_FILE`);
 *    - `KEYD_KEY__<LABEL>=<base64 of a keyd key file>` becomes `<dir>/keyd/<name>.key.json`, where
 *      `<name>` is the key's own name;
 * 2. re-executes itself (`process.execve`, same PID) with an environment that holds none of those
 *    variables, so no long-lived process keeps them in its initial environment
 *    (`/proc/<pid>/environ`), the entrypoint included;
 * 3. when keyd keys were given, starts keyd (`opentab-keyd serve`) on a Unix socket in
 *    `<dir>/run`, with its lane state in KEYD_STATE_DIR (a volume), waits for the socket, deletes
 *    the key files (keyd holds the keys in memory) and sets KEYD_SOCKET for the service;
 * 4. starts the service, forwards SIGTERM/SIGINT, and when either process exits stops the other,
 *    deletes the directory and exits with the service's status, so Railway restarts the container
 *    and every secret is materialized afresh. SIGTERM/SIGINT goes to the service first; keyd keeps
 *    signing (a tab-gate's receipts for the calls in flight) until the service has exited, then
 *    gets SIGTERM, and the entrypoint waits (at most OPENTAB_STOP_GRACE_MS, default 8000) for it
 *    and exits with the service's status. A signal sent to the whole process group (a terminal's
 *    Ctrl-C) reaches keyd at once too; keyd stopping is then expected. keyd exiting on its own is a
 *    failure: the service is stopped and the entrypoint exits 1.
 *
 * Started as root (the image's default, so a Railway volume is writable), it runs the service as
 * OPENTAB_RUN_UID/GID (default 1000, the image's `node` user) and keyd as OPENTAB_KEYD_UID/GID
 * (default 1001), a different user and group: the service reaches keyd only through its socket and
 * cannot read keyd's memory, key files or lane state. Not started as root, it refuses to start keyd
 * (keyd and the service would share a uid) unless OPENTAB_KEYD_SHARED_UID=1, which is for local
 * tests only. Logs are JSON lines that name variables and sizes, never values.
 */
import { spawn } from 'node:child_process';
import {
  chmodSync,
  chownSync,
  existsSync,
  lchownSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SECRET_FILE_PREFIX = 'SECRET_FILE__';
const KEYD_KEY_PREFIX = 'KEYD_KEY__';
/** Set by the entrypoint on its re-execution: the directory it materialized the secrets into. */
const SECRETS_DIR_VAR = 'OPENTAB_SECRETS_DIR';
/** What `mkdtemp(<parent>/opentab-)` names a secrets directory. */
const SECRETS_DIR_NAME_RE = /^opentab-[A-Za-z0-9]{6}$/;
/** Largest decoded secret accepted. */
const MAX_SECRET_BYTES = 1024 * 1024;
const TARGET_RE = /^[A-Z][A-Z0-9_]{0,127}$/;
const LABEL_RE = /^[A-Z0-9][A-Z0-9_]{0,63}$/;
const KEY_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
/** Variables a materialized file path must never replace. */
const PROTECTED = /^(PATH|HOME|SHELL|USER|PWD|TMPDIR|NODE_.*|LD_.*|DYLD_.*|KEYD_SOCKET|KEYD_KEY_DIR|OPENTAB_.*)$/;
const ENTRYPOINT = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(ENTRYPOINT), '..');
/**
 * keyd's own settings, which the service does not get (it gets KEYD_SOCKET and its key name). The
 * spend-alert URL is a capability (an ntfy topic, a webhook token): only keyd sees it.
 */
const KEYD_ONLY = /^KEYD_(BUREAU|GENESIS|STATE_DIR|MARKER_PATH|AUDIT_LOG|KEY_DIR|RESTORED|GRPC_HOST|GRPC_PORT|CI_OWNERS|MAX_TAB_LIMIT|MAX_PRICE|MAX_SKEW_MS|AAUTH_AUTHORITIES|READY_TIMEOUT_MS|ALERT_URL|ALERT_AT|ALERT_WEB_URL)$/;
/** The entrypoint's own settings, which neither child gets. */
const ENTRYPOINT_ONLY = /^OPENTAB_(SECRETS_DIR|SECRETS_PARENT|SECRETS_ALLOW_DISK|KEYD_SHARED_UID|RUN_UID|RUN_GID|KEYD_UID|KEYD_GID|STOP_GRACE_MS|COMMIT_FILE)$/;
/**
 * Where `git archive` writes the commit it archives (infra/.gitattributes marks the file
 * export-subst): a deployment uploaded with `railway up` of a `git archive` knows its commit.
 */
const COMMIT_FILE = path.join(REPO_ROOT, 'infra', 'commit.txt');
const COMMIT_RE = /^[0-9a-f]{40}$/;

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
 * Whether `dir` is itself a mount point in /proc/mounts (not merely inside one).
 * @param {string} dir
 * @param {string} [mounts]
 */
export function isMountPoint(dir, mounts = readFileSync('/proc/mounts', 'utf8')) {
  const want = path.resolve(dir);
  for (const line of mounts.split('\n')) {
    const point = line.split(' ')[1];
    if (point !== undefined && path.resolve(point.replace(/\\040/g, ' ')) === want) return true;
  }
  return false;
}

/**
 * @typedef {Record<string, string | undefined>} Env
 * @typedef {{ variable: string; target: string; bytes: Buffer }} SecretFile
 * @typedef {{ variable: string; keyName: string; bytes: Buffer }} KeydKey
 * @typedef {{ childEnv: Env; files: SecretFile[]; keys: KeydKey[] }} SecretPlan
 * @typedef {{ uid: number; gid: number }} Owner
 * @typedef {{ service: Owner; keyd: Owner }} RunIds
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
 * The users the children run as. Null when the entrypoint is not root: everything runs as the
 * current user. As root, the service runs as OPENTAB_RUN_UID/GID (default 1000) and keyd as
 * OPENTAB_KEYD_UID/GID (default 1001); keyd's user and group must both differ from the service's.
 * @param {Env} env
 * @param {boolean} isRoot
 * @returns {RunIds | null}
 */
export function runIds(env, isRoot) {
  if (!isRoot) return null;
  /** @param {string} name @param {string} fallback */
  const id = (name, fallback) => {
    const text = env[name] ?? fallback;
    const v = /^[1-9][0-9]{0,9}$/.test(text) ? Number(text) : NaN;
    if (!Number.isSafeInteger(v) || v > 0x7fffffff) throw new EntrypointError(`${name} must be a positive integer`);
    return v;
  };
  const service = { uid: id('OPENTAB_RUN_UID', '1000'), gid: id('OPENTAB_RUN_GID', '1000') };
  const keyd = { uid: id('OPENTAB_KEYD_UID', '1001'), gid: id('OPENTAB_KEYD_GID', '1001') };
  if (keyd.uid === service.uid || keyd.gid === service.gid) {
    throw new EntrypointError('OPENTAB_KEYD_UID/GID must differ from OPENTAB_RUN_UID/GID: the service must not share keyd’s user or group');
  }
  return { service, keyd };
}

/**
 * Whether keyd may start, and how: `separate` (root: keyd gets its own user) or `shared` (not root,
 * with OPENTAB_KEYD_SHARED_UID=1, local tests only: the service could read keyd's memory).
 * @param {RunIds | null} ids
 * @param {Env} env
 * @returns {'separate' | 'shared'}
 */
export function keydMode(ids, env) {
  if (ids !== null) return 'separate';
  if (env.OPENTAB_KEYD_SHARED_UID === '1') return 'shared';
  throw new EntrypointError(
    'keyd runs only when the entrypoint starts as root, so that keyd and the service run as different users (as one user the service could read keyd’s keys); OPENTAB_KEYD_SHARED_UID=1 allows it for local tests',
  );
}

/**
 * Writes the planned secrets into a fresh private directory under `parent` (none when there are no
 * secrets). Not root (`ids` null): the directory is 0700 and everything belongs to this user. As
 * root: the directory is root's, 0711 (each child reaches its own entries but cannot list it), the
 * service's files are the service user's, and `keyd/` and `run/` are keyd's, all 0600/0700.
 * @param {SecretPlan} plan
 * @param {string} parent
 * @param {RunIds | null} ids
 * @returns {{ dir: string | null; env: Env; keyDir: string | null }}
 */
export function materialize(plan, parent, ids) {
  if (plan.files.length === 0 && plan.keys.length === 0) return { dir: null, env: { ...plan.childEnv }, keyDir: null };
  const dir = mkdtempSync(path.join(parent, 'opentab-'));
  chmodSync(dir, ids === null ? 0o700 : 0o711);
  /** @param {string} p @param {keyof RunIds} who */
  const own = (p, who) => {
    if (ids !== null) chownSync(p, ids[who].uid, ids[who].gid);
  };
  const env = { ...plan.childEnv };
  for (const f of plan.files) {
    const file = path.join(dir, f.target.toLowerCase());
    writeFileSync(file, f.bytes, { mode: 0o600, flag: 'wx' });
    own(file, 'service');
    f.bytes.fill(0);
    env[f.target] = file;
    log('info', 'secret file materialized', { variable: f.variable, sets: f.target, bytes: statSync(file).size });
  }
  let keyDir = null;
  if (plan.keys.length > 0) {
    keyDir = path.join(dir, 'keyd');
    mkdirSync(keyDir, { mode: 0o700 });
    own(keyDir, 'keyd');
    for (const k of plan.keys) {
      const file = path.join(keyDir, `${k.keyName}.key.json`);
      writeFileSync(file, k.bytes, { mode: 0o600, flag: 'wx' });
      own(file, 'keyd');
      k.bytes.fill(0);
      log('info', 'keyd key materialized', { variable: k.variable, key: k.keyName });
    }
    const run = path.join(dir, 'run');
    mkdirSync(run, { mode: 0o700 });
    own(run, 'keyd');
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
 * The secrets directory the first run handed over in OPENTAB_SECRETS_DIR, checked: a directory
 * (not a link) named like ours directly in `parent`, and root's when the entrypoint is root.
 * @param {Env} env
 * @param {string} parent
 * @param {boolean} isRoot
 * @returns {string | null}
 */
export function handedOverDir(env, parent, isRoot) {
  const dir = env[SECRETS_DIR_VAR];
  if (dir === undefined) return null;
  const ok = (() => {
    if (!path.isAbsolute(dir) || path.dirname(dir) !== path.resolve(parent) || !SECRETS_DIR_NAME_RE.test(path.basename(dir))) return false;
    const st = lstatSync(dir, { throwIfNoEntry: false });
    return st !== undefined && st.isDirectory() && (!isRoot || st.uid === 0);
  })();
  if (!ok) throw new EntrypointError(`${SECRETS_DIR_VAR} is set only by the entrypoint itself`);
  return dir;
}

/**
 * Gives `tree` (a directory and everything in it, links not followed) to `owner`.
 * @param {string} tree
 * @param {Owner} owner
 */
function chownTree(tree, owner) {
  lchownSync(tree, owner.uid, owner.gid);
  const st = lstatSync(tree);
  if (!st.isDirectory()) return;
  for (const entry of readdirSync(tree)) chownTree(path.join(tree, entry), owner);
}

/**
 * Whether no one but root can rename or replace `p`: every directory from its parent up to `/` is
 * root's and either writable by root only or sticky.
 * @param {string} p
 */
function guardedPath(p) {
  for (let dir = path.dirname(p); ; dir = path.dirname(dir)) {
    const st = lstatSync(dir);
    if (!st.isDirectory() || st.uid !== 0 || ((st.mode & 0o022) !== 0 && (st.mode & 0o1000) === 0)) return false;
    if (dir === path.dirname(dir)) return true;
  }
}

/**
 * Root only: gives the volume to the service, makes keyd's lane state directory keyd's (0700) and
 * keeps the service from moving it aside. When KEYD_STATE_DIR is directly in the volume, the volume
 * becomes root's with the service's group, mode 01771: the service creates and replaces its own
 * files there, keyd passes through, and the sticky bit stops the service from renaming or deleting
 * what is not its own (keyd's state directory). A KEYD_STATE_DIR that already exists must be keyd's
 * own directory (or root's): a link, or a directory another user made (the service could have put
 * one there under a new KEYD_STATE_DIR name, with lane state it wrote), is never handed to keyd.
 * With keyd, the image's volume (OPENTAB_VOLUME) must be mounted: keyd started on the image's own
 * empty directory would sign from lane state it does not have, and a later boot with the volume
 * back would not notice (COR-12). keyd is never started with --init here.
 * Exported for tests.
 * @param {Env} env
 * @param {RunIds} ids
 * @param {boolean} withKeyd
 * @param {string} [mounts] /proc/mounts (read when needed)
 */
export function prepareVolume(env, ids, withKeyd, mounts) {
  const volume = env.OPENTAB_VOLUME === undefined ? null : path.resolve(env.OPENTAB_VOLUME);
  const state = env.KEYD_STATE_DIR;
  if (withKeyd && (state === undefined || !path.isAbsolute(state))) throw new EntrypointError('KEYD_STATE_DIR must be an absolute path (keyd’s lane state, on the volume)');
  if (withKeyd && volume !== null && !isMountPoint(volume, mounts)) {
    throw new EntrypointError(`OPENTAB_VOLUME (${volume}) is not a mounted volume: keyd’s lane state must live on the service’s volume; attach it and deploy again`);
  }
  const stateInVolume = withKeyd && volume !== null && path.dirname(path.resolve(/** @type {string} */ (state))) === volume;
  if (volume !== null && existsSync(volume)) {
    if (stateInVolume) {
      chownSync(volume, 0, ids.service.gid);
      chmodSync(volume, 0o1771);
    } else {
      chownSync(volume, ids.service.uid, ids.service.gid);
    }
  }
  if (!withKeyd || state === undefined) return;
  if (!existsSync(path.dirname(state))) throw new EntrypointError('the directory of KEYD_STATE_DIR does not exist (put it directly in the volume)');
  const existing = lstatSync(state, { throwIfNoEntry: false });
  if (existing !== undefined && (!existing.isDirectory() || (existing.uid !== ids.keyd.uid && existing.uid !== 0))) {
    throw new EntrypointError('KEYD_STATE_DIR already exists and is not keyd’s own directory (a link, or made by another user); check it and move it aside');
  }
  if (!guardedPath(state)) throw new EntrypointError('KEYD_STATE_DIR must be directly in the volume (OPENTAB_VOLUME) or under directories only root can change');
  mkdirSync(state, { recursive: true, mode: 0o700 });
  chownTree(state, ids.keyd);
  chmodSync(state, 0o700);
}

/**
 * The commit the service reports in /healthz (OPENTAB_COMMIT): the one the image was built with
 * (`--build-arg OPENTAB_COMMIT=…`), else the one `git archive` substituted into `file`. Null when
 * neither names one (a checkout's file still reads `$Format:%H$`).
 * @param {Env} env
 * @param {string} file
 * @returns {string | null}
 */
export function commitFor(env, file) {
  const built = env.OPENTAB_COMMIT?.trim() ?? '';
  if (built !== '') return built;
  let text;
  try {
    text = readFileSync(file, 'utf8').trim();
  } catch {
    return null;
  }
  return COMMIT_RE.test(text) ? text : null;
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

/** Resolves once everything written to stdout and stderr has been handed to the OS. */
function flushStdio() {
  return Promise.all([process.stdout, process.stderr].map((s) => new Promise((resolve) => s.write('', () => resolve(undefined)))));
}

/** The secrets directory to remove if the entrypoint fails before its children run. */
let pendingDir = /** @type {string | null} */ (null);

/** @param {string[]} argv */
async function main(argv) {
  const command = argv[0];
  if (command === undefined) throw new EntrypointError('usage: entrypoint.mjs <command> [args...]');
  const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
  const ids = runIds(process.env, isRoot);
  const parent = process.env.OPENTAB_SECRETS_PARENT ?? '/dev/shm';

  const plan = planSecrets(process.env);
  if (plan.files.length + plan.keys.length > 0) {
    // First run: write the secrets, then replace this process with one whose environment holds
    // none of them.
    if (process.env[SECRETS_DIR_VAR] !== undefined) throw new EntrypointError(`${SECRETS_DIR_VAR} is set only by the entrypoint itself`);
    if (plan.keys.length > 0) keydMode(ids, process.env);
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
    if (typeof process.execve !== 'function') throw new EntrypointError('process.execve is missing (Node.js 23.11 or later); the secrets would stay in this process’s environment');
    const { dir, env } = materialize(plan, path.resolve(parent), ids);
    pendingDir = dir;
    /** @type {Record<string, string>} */
    const next = {};
    for (const [k, v] of Object.entries(env)) if (v !== undefined) next[k] = v;
    next[SECRETS_DIR_VAR] = /** @type {string} */ (dir);
    log('info', 're-executing without the secret variables', { variables: plan.files.length + plan.keys.length });
    await flushStdio();
    process.execve(process.execPath, [process.execPath, ...process.execArgv, ENTRYPOINT, ...argv], next);
    return;
  }

  // Second run (or no secrets at all): the environment holds no secret variable.
  const dir = handedOverDir(process.env, parent, isRoot);
  pendingDir = dir;
  const keyDir = dir === null ? null : path.join(dir, 'keyd');
  const withKeyd = keyDir !== null && existsSync(keyDir);
  const mode = withKeyd ? keydMode(ids, process.env) : null;
  if (mode === 'shared') log('warn', 'keyd runs as the service’s user (OPENTAB_KEYD_SHARED_UID=1, local tests only)');

  /** @type {Env} */
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (ENTRYPOINT_ONLY.test(k)) delete env[k];
  const commit = commitFor(process.env, process.env.OPENTAB_COMMIT_FILE ?? COMMIT_FILE);
  if (commit !== null) env.OPENTAB_COMMIT = commit;

  if (ids !== null) prepareVolume(process.env, ids, withKeyd);

  const service = ids === null ? {} : ids.service;
  /** @type {import('node:child_process').ChildProcess[]} */
  const children = [];
  /** The service, once started (keyd, when there is one, starts first). */
  let serviceChild = /** @type {import('node:child_process').ChildProcess | null} */ (null);
  let exiting = false;
  /** A stop was requested (SIGTERM/SIGINT): keyd exiting is then expected, not a failure. */
  let stopping = false;
  const graceMs = Number(process.env.OPENTAB_STOP_GRACE_MS ?? '8000');

  const cleanup = () => {
    if (dir !== null) rmSync(dir, { recursive: true, force: true });
  };
  /** @param {import('node:child_process').ChildProcess} c */
  const running = (c) => c.exitCode === null && c.signalCode === null;
  /** @param {NodeJS.Signals} signal */
  const stopAll = (signal) => {
    for (const c of children) if (running(c)) c.kill(signal);
  };
  /**
   * Stops whatever still runs, waits (at most graceMs) for every child to exit, so the service
   * finishes its own shutdown and keyd its last commit, then removes the secrets and exits.
   * @param {number} code
   */
  const finish = async (code) => {
    if (exiting) return;
    exiting = true;
    stopAll('SIGTERM');
    const deadline = Date.now() + graceMs;
    while (Date.now() < deadline && children.some(running)) {
      await new Promise((r) => setTimeout(r, 50));
    }
    cleanup();
    process.exit(code);
  };
  for (const signal of /** @type {const} */ (['SIGTERM', 'SIGINT'])) {
    process.on(signal, () => {
      if (children.length === 0) {
        cleanup();
        process.exit(0);
      }
      stopping = true;
      // The service first: it finishes the requests in flight, and a seller's tab-gate signs their
      // receipts through keyd, so keyd keeps running until the service has exited (`finish` stops
      // it then). Before the service has started there is only keyd to stop.
      if (serviceChild !== null && running(serviceChild)) serviceChild.kill(signal);
      else stopAll(signal);
    });
  }

  if (dir !== null && keyDir !== null && withKeyd) {
    const keys = readdirSync(keyDir).length;
    const kEnv = keydEnv(process.env, dir, keyDir);
    // A known umask makes the socket's mode a readiness signal: keyd sets it to 0600 once it listens.
    if (ids !== null) process.umask(0o022);
    const keyd = spawn(process.execPath, [path.join(REPO_ROOT, 'packages/keyd/bin/opentab-keyd.mjs'), 'serve'], {
      env: kEnv,
      stdio: ['ignore', 'inherit', 'inherit'],
      ...(ids === null ? {} : ids.keyd),
    });
    children.push(keyd);
    keyd.on('exit', (code, signal) => {
      if (exiting) return;
      if (stopping) {
        // Asked to stop: keyd is done; the service's own exit decides the status (or, if the
        // stop came before the service started, there is nothing left to wait for).
        log('info', 'keyd stopped', { code, signal });
        if (children.length === 1) void finish(0);
        return;
      }
      log('error', 'keyd exited; stopping the service', { code, signal });
      void finish(1);
    });
    const run = path.join(dir, 'run');
    const socket = path.join(run, 'keyd.sock');
    const listening = () => {
      const st = lstatSync(socket, { throwIfNoEntry: false });
      return st !== undefined && st.isSocket() && (st.mode & 0o777) === 0o600;
    };
    await waitFor(listening, Number(process.env.KEYD_READY_TIMEOUT_MS ?? '30000'), keyd);
    if (ids !== null) {
      // The service reaches the socket through its group; it cannot list or change run/.
      chownSync(run, ids.keyd.uid, ids.service.gid);
      chmodSync(run, 0o710);
      chownSync(socket, ids.keyd.uid, ids.service.gid);
      chmodSync(socket, 0o660);
    }
    rmSync(keyDir, { recursive: true, force: true });
    env.KEYD_SOCKET = socket;
    log('info', 'keyd ready; key files removed', { keys, ...(ids === null ? {} : { keydUid: ids.keyd.uid, serviceUid: ids.service.uid }) });
  }
  for (const k of Object.keys(env)) if (KEYD_ONLY.test(k)) delete env[k];

  const child = spawn(command, argv.slice(1), { env, stdio: 'inherit', ...service });
  children.push(child);
  serviceChild = child;
  child.on('error', (e) => {
    log('error', 'the service could not start', { command, error: /** @type {NodeJS.ErrnoException} */ (e).code ?? e.name });
    exiting = true;
    stopAll('SIGTERM');
    cleanup();
    process.exit(127);
  });
  child.on('exit', (code, signal) => {
    if (exiting) return;
    log(code === 0 ? 'info' : 'error', 'service exited', { code, signal });
    void finish(code ?? 1);
  });
  pendingDir = null;
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === ENTRYPOINT) {
  main(process.argv.slice(2)).catch((e) => {
    log('error', 'entrypoint failed', { error: e instanceof EntrypointError ? e.message : (e?.code ?? e?.name ?? 'error') });
    if (pendingDir !== null) rmSync(pendingDir, { recursive: true, force: true });
    process.exit(1);
  });
}
