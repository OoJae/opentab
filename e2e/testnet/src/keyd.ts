/**
 * keyd for the run. In CI, infra/entrypoint.mjs starts one keyd with every key (`KEYD_KEY__*`) and
 * sets `KEYD_SOCKET`. Locally the runner starts one `opentab-keyd serve` child process per key
 * directory (buyer, sellers, attestor), each on its own socket in a 0700 directory, so the keys stay
 * in keyd processes and never enter the runner. Keys are found by their public key, never by trust
 * in a file name.
 */
import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync, promises as fsp } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatContractAddress } from '@opentab/codec';
import { type KeyInfo, KeydClient, KeydError } from '@opentab/keyd';
import { BUREAU } from './config.js';
import { log, sleep } from './expect.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const KEYD_BIN = path.join(REPO_ROOT, 'packages', 'keyd', 'bin', 'opentab-keyd.mjs');

export interface KeydDaemon {
  readonly label: string;
  readonly socketPath: string;
  readonly client: KeydClient;
  /** Stops the daemon this runner started (a no-op for the CI daemon). */
  stop(): Promise<void>;
}

/** Creates `dir` with mode 0700 (and checks an existing one is not group/other accessible). */
export async function privateDir(dir: string): Promise<void> {
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  const st = await fsp.stat(dir);
  if ((st.mode & 0o077) !== 0) await fsp.chmod(dir, 0o700);
}

export interface StartKeydOptions {
  readonly label: string;
  readonly keyDir: string;
  readonly stateDir: string;
  /** Unix sockets have a short path limit (104 bytes on macOS): keep it short. */
  readonly socketPath: string;
  /** Owner accounts the CI attestor may attest (KEYD_CI_OWNERS). */
  readonly ciOwners?: readonly string[];
  readonly readyTimeoutMs?: number;
}

/** Spawns `opentab-keyd serve` for one key directory and waits for its socket. */
export async function startKeyd(o: StartKeydOptions): Promise<KeydDaemon> {
  // An empty state directory made just now is keyd's first start on this machine (KEYD_INIT=1);
  // otherwise keyd must find its state, and reports a restore when it does not.
  const fresh = (await fsp.readdir(o.stateDir).catch(() => null)) === null;
  await privateDir(o.stateDir);
  await privateDir(path.dirname(o.socketPath));
  await fsp.rm(o.socketPath, { force: true });
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '',
    HOME: process.env.HOME ?? '',
    KEYD_KEY_DIR: o.keyDir,
    KEYD_STATE_DIR: o.stateDir,
    KEYD_SOCKET: o.socketPath,
    KEYD_BUREAU: formatContractAddress(BUREAU).replace(/[<>]/g, ''),
  };
  if (o.ciOwners !== undefined && o.ciOwners.length > 0) env.KEYD_CI_OWNERS = o.ciOwners.join(',');
  if (fresh) env.KEYD_INIT = '1';
  const child: ChildProcess = spawn(process.execPath, [KEYD_BIN, 'serve'], { env, stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr?.on('data', (d: Buffer) => {
    stderr = (stderr + d.toString('utf8')).slice(-2_000);
  });
  const deadline = Date.now() + (o.readyTimeoutMs ?? 30_000);
  while (!existsSync(o.socketPath)) {
    if (child.exitCode !== null || child.signalCode !== null) throw new Error(`keyd (${o.label}) exited before it was ready: ${stderr.trim()}`);
    if (Date.now() > deadline) {
      child.kill('SIGTERM');
      throw new Error(`keyd (${o.label}) was not ready within ${o.readyTimeoutMs ?? 30_000} ms`);
    }
    await sleep(100);
  }
  // Longer than keyd's worst case for a new tab (three sequential node reads, 15 s deadline each).
  const client = new KeydClient({ socketPath: o.socketPath, timeoutMs: 90_000 });
  log('keyd started', { label: o.label, keyDir: o.keyDir, socket: o.socketPath });
  return {
    label: o.label,
    socketPath: o.socketPath,
    client,
    async stop() {
      client.close();
      if (child.exitCode === null && child.signalCode === null) {
        const exited = new Promise<void>((r) => child.once('exit', () => r()));
        child.kill('SIGTERM');
        await Promise.race([exited, sleep(5_000)]);
      }
    },
  };
}

/** The CI daemon infra/entrypoint.mjs started (`KEYD_SOCKET`). */
export function existingKeyd(socketPath: string): KeydDaemon {
  const client = new KeydClient({ socketPath, timeoutMs: 90_000 });
  return {
    label: 'ci',
    socketPath,
    client,
    async stop() {
      client.close();
    },
  };
}

/** The keyd key (name and role) whose public key is `publicKeyHex`, among the daemons' keys. */
export function findKey(keys: readonly KeyInfo[], publicKeyHex: string): KeyInfo | null {
  const want = publicKeyHex.toLowerCase();
  return keys.find((k) => k.publicKey.toLowerCase() === want) ?? null;
}

/** Every key a daemon serves (public data only). */
export async function keysOf(daemon: KeydDaemon): Promise<KeyInfo[]> {
  return (await daemon.client.status()).keys;
}

/**
 * Whether keyd refused to sign with `unavailable`: it could not read the tab from the node (a
 * transient node failure) and signed nothing, so the call can simply be made again. keyd's client
 * timing out (`did not answer`) is not such a refusal: keyd may still sign that voucher.
 */
export function keydRefusedUnavailable(e: unknown): e is KeydError {
  return e instanceof KeydError && e.code === 'unavailable' && !e.message.includes('did not answer');
}

/** Attempts in all, and the wait before the n-th retry (n × 3 s): about 18 s for a node hiccup to pass. */
const KEYD_ATTEMPTS = 4;
const KEYD_RETRY_MS = 3_000;

/**
 * Makes one paid call, and makes it again while keyd refuses its voucher `unavailable`
 * ({@link keydRefusedUnavailable}), at most {@link KEYD_ATTEMPTS} times in all. `refusalOf` names
 * the keyd error behind what the call threw (default: the thrown error itself): over MCP, the host
 * gets the buyer proxy's JSON-RPC error, not keyd's.
 */
export async function againWhileKeydUnavailable<T>(
  call: () => Promise<T>,
  o: { readonly refusalOf?: (thrown: unknown) => unknown; readonly sleep?: (ms: number) => Promise<void> } = {},
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await call();
    } catch (e) {
      const refusal = o.refusalOf === undefined ? e : o.refusalOf(e);
      if (!keydRefusedUnavailable(refusal) || attempt >= KEYD_ATTEMPTS) throw e;
      log('keyd unavailable, calling again', { attempt, error: refusal.message });
      await (o.sleep ?? sleep)(KEYD_RETRY_MS * attempt);
    }
  }
}
