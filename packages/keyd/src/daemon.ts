/**
 * Daemon configuration (environment variables, overridable by CLI flags) and startup: load the
 * key files, open the policy state and the audit log, and serve the socket. A running daemon also
 * drops Closed tabs from its state once a day, and reports when keyd stops signing (`failure`), so
 * `serve` can exit non-zero and be restarted.
 */
import os from 'node:os';
import path from 'node:path';
import { ConcordiumGRPCNodeClient, credentials } from '@concordium/web-sdk/nodejs';
import {
  accountAddressFromBase58,
  type ContractAddress,
  fromHex,
  parseContractAddress,
  TESTNET_GENESIS_HEX,
} from '@opentab/codec';
import { parseAAuthAuthorities } from './aauth.js';
import { AlertLedger, alertUrlHost, DEFAULT_ALERT_THRESHOLDS, DEFAULT_ALERT_WEB_URL, parseAlertThresholds, SpendAlerts } from './alerts.js';
import { FileAuditLog } from './audit/log.js';
import { BureauTabDirectory } from './chain/bureauTabDirectory.js';
import { KeydCore } from './core.js';
import { KeydError } from './errors.js';
import { defaultKeyDir, loadKeyDir } from './keys/keyfile.js';
import { isRestoreFlag } from './policy/state.js';
import { FileStateStore, type FileStateStoreOptions, RESTORE_FLAG_EXAMPLE, stateExists } from './policy/store.js';
import type { TabDirectory } from './policy/tabs.js';
import { KeydServer } from './rpc/server.js';
import { MAX_ATTESTATION_TTL_MS } from './validate.js';

/** How often a daemon drops Closed tabs from its state by default (KEYD_PRUNE_INTERVAL_MS; 0 turns it off). */
export const DEFAULT_PRUNE_INTERVAL_MS = 24 * 60 * 60_000;
/** The first prune runs this long after startup, off the startup path. */
const FIRST_PRUNE_DELAY_MS = 60_000;
/** Shortest KEYD_PRUNE_INTERVAL_MS (other than 0): each run reads every tab in the state from the node. */
export const MIN_PRUNE_INTERVAL_MS = 60_000;

export interface DaemonConfig {
  keyDir: string;
  stateDir: string;
  /** Generation marker; keep it outside backups (default `<stateDir>/generation.json`). */
  markerPath: string | undefined;
  auditLog: string;
  socketPath: string;
  bureau: ContractAddress;
  genesis: Uint8Array;
  grpcHost: string;
  grpcPort: number;
  ciOwners: Uint8Array[];
  maxTabLimit: bigint | undefined;
  maxPricePerCall: bigint | undefined;
  maxSkewMs: number | undefined;
  /**
   * The operator restored the state from a backup (KEYD_RESTORED=<when>, `serve --restored <when>`):
   * the restore's date and time, for example `2026-11-29T10:00Z`, new for each restore. One-shot:
   * the state records the value it applied, so a flag left set does nothing on later starts (status
   * warns until it is removed), and a value used before is not applied again.
   */
  restoreFlag: string | undefined;
  /**
   * This is keyd's first start (KEYD_INIT=1, `serve --init`): no state is expected. Without it, a
   * missing state and marker count as a lost volume (lanes of older tabs need a resync). Once a
   * state exists it is ignored, and status warns until it is removed.
   */
  init: boolean;
  /** Longest validity of an attestation keyd signs, ms (KEYD_MAX_ATTESTATION_TTL_MS; default and most 7 days). */
  maxAttestationTtlMs: number | undefined;
  /** How often Closed tabs are dropped from the state, ms (KEYD_PRUNE_INTERVAL_MS: 0 turns it off, else at least 60 000). */
  pruneIntervalMs: number;
  /** Serve `signCard` over the socket (`KEYD_SIGN_CARDS=1`). Off by default: only the offline card scripts sign cards. */
  signCards: boolean;
  /**
   * The hosts `signAAuthRequest` may sign AAuth requests for (`KEYD_AAUTH_AUTHORITIES`, comma-separated
   * `host[:port]` or https origins: the AAuth agent provider and the sellers). Empty by default: off.
   */
  aauthAuthorities: readonly string[];
  /**
   * Where spend alerts go (`KEYD_ALERT_URL`, https: an ntfy topic URL or any webhook); undefined
   * turns them off. A capability: never logged, only its host.
   */
  alertUrl: string | undefined;
  /** Alert thresholds, percent (`KEYD_ALERT_AT`, default 50,80,100). */
  alertAt: readonly number[];
  /**
   * The web app an alert's close link points at: `KEYD_ALERT_WEB_URL`, else
   * `OPENTAB_PUBLIC_BASE_URL` (the CLI's name for it), else https://app.useopentab.com.
   */
  alertWebUrl: string;
}

function decimal(name: string, value: string | undefined): bigint | undefined {
  if (value === undefined || value === '') return undefined;
  if (!/^(0|[1-9][0-9]{0,19})$/.test(value)) throw new KeydError('invalid_params', `${name} must be a decimal microCCD amount`);
  return BigInt(value);
}

function int(name: string, value: string | undefined): number | undefined {
  if (value === undefined || value === '') return undefined;
  if (!/^[0-9]{1,9}$/.test(value)) throw new KeydError('invalid_params', `${name} must be a small non-negative integer`);
  return Number(value);
}

function restoreFlag(value: string | undefined): string | undefined {
  if (value === undefined || value === '') return undefined;
  if (!isRestoreFlag(value)) {
    throw new KeydError(
      'invalid_params',
      `KEYD_RESTORED must be the restore's date and time, for example ${RESTORE_FLAG_EXAMPLE}: a new value for each restore, because keyd applies a value once`,
    );
  }
  return value;
}

function pruneInterval(value: number | undefined): number | undefined {
  if (value === undefined || value === 0 || value >= MIN_PRUNE_INTERVAL_MS) return value;
  throw new KeydError('invalid_params', `KEYD_PRUNE_INTERVAL_MS must be 0 (off) or at least ${MIN_PRUNE_INTERVAL_MS}`);
}

function attestationTtl(value: string | undefined): number | undefined {
  const ttl = int('KEYD_MAX_ATTESTATION_TTL_MS', value);
  if (ttl === undefined) return undefined;
  if (ttl < 1 || ttl > MAX_ATTESTATION_TTL_MS) {
    throw new KeydError('invalid_params', `KEYD_MAX_ATTESTATION_TTL_MS must be 1..${MAX_ATTESTATION_TTL_MS} (at most 7 days)`);
  }
  return ttl;
}

function alertUrl(value: string | undefined): string | undefined {
  if (value === undefined || value === '') return undefined;
  if (alertUrlHost(value) === null) throw new KeydError('invalid_params', 'KEYD_ALERT_URL must be an https URL without credentials in it');
  return value;
}

function alertThresholds(value: string | undefined): readonly number[] {
  if (value === undefined || value === '') return DEFAULT_ALERT_THRESHOLDS;
  try {
    return parseAlertThresholds(value);
  } catch (err) {
    throw new KeydError('invalid_params', (err as Error).message);
  }
}

function alertWebUrl(env: NodeJS.ProcessEnv): string {
  for (const name of ['KEYD_ALERT_WEB_URL', 'OPENTAB_PUBLIC_BASE_URL'] as const) {
    const value = env[name];
    if (value === undefined || value === '') continue;
    let u: URL;
    try {
      u = new URL(value);
    } catch {
      throw new KeydError('invalid_params', `${name} is not a URL`);
    }
    const local = u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1');
    if ((u.protocol !== 'https:' && !local) || u.username !== '' || u.password !== '' || u.search !== '' || u.hash !== '') {
      throw new KeydError('invalid_params', `${name} must be the web app's https origin (http only for localhost), for example ${DEFAULT_ALERT_WEB_URL}`);
    }
    return value.replace(/\/+$/, '');
  }
  return DEFAULT_ALERT_WEB_URL;
}

/** Default socket: KEYD_SOCKET, else ~/.opentab/run/keyd.sock (its directory is kept at 0700). */
export function defaultSocketPath(env: NodeJS.ProcessEnv = process.env): string {
  return env.KEYD_SOCKET ?? path.join(os.homedir(), '.opentab', 'run', 'keyd.sock');
}

/**
 * Reads the daemon configuration:
 * KEYD_KEY_DIR, KEYD_STATE_DIR, KEYD_MARKER_PATH, KEYD_AUDIT_LOG, KEYD_SOCKET, KEYD_BUREAU (required,
 * `index,subindex`), KEYD_GENESIS, KEYD_GRPC_HOST, KEYD_GRPC_PORT, KEYD_CI_OWNERS (comma-separated
 * account addresses), KEYD_MAX_TAB_LIMIT, KEYD_MAX_PRICE, KEYD_MAX_SKEW_MS, KEYD_MAX_ATTESTATION_TTL_MS,
 * KEYD_RESTORED=<restore date and time>, KEYD_INIT=1, KEYD_PRUNE_INTERVAL_MS, KEYD_SIGN_CARDS=1,
 * KEYD_AAUTH_AUTHORITIES, KEYD_ALERT_URL, KEYD_ALERT_AT, KEYD_ALERT_WEB_URL (else OPENTAB_PUBLIC_BASE_URL).
 */
export function daemonConfigFromEnv(env: NodeJS.ProcessEnv, overrides: Partial<DaemonConfig> = {}): DaemonConfig {
  const stateDir = overrides.stateDir ?? env.KEYD_STATE_DIR ?? path.join(os.homedir(), '.opentab', 'keyd-state');
  const bureauText = env.KEYD_BUREAU;
  const bureau =
    overrides.bureau ??
    (bureauText === undefined || bureauText === ''
      ? undefined
      : (() => {
          try {
            return parseContractAddress(bureauText);
          } catch {
            throw new KeydError('invalid_params', 'KEYD_BUREAU must be `index,subindex`');
          }
        })());
  if (bureau === undefined) throw new KeydError('invalid_params', 'KEYD_BUREAU (or --bureau) is required: the tab_bureau instance');
  let ciOwners: Uint8Array[];
  try {
    ciOwners = (env.KEYD_CI_OWNERS ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s !== '')
      .map(accountAddressFromBase58);
  } catch {
    throw new KeydError('invalid_params', 'KEYD_CI_OWNERS must be comma-separated account addresses');
  }
  let genesis: Uint8Array;
  try {
    genesis = fromHex(env.KEYD_GENESIS ?? TESTNET_GENESIS_HEX, 32);
  } catch {
    throw new KeydError('invalid_params', 'KEYD_GENESIS must be 32 bytes of hex');
  }
  return {
    keyDir: overrides.keyDir ?? defaultKeyDir(env),
    stateDir,
    markerPath: overrides.markerPath ?? env.KEYD_MARKER_PATH,
    auditLog: overrides.auditLog ?? env.KEYD_AUDIT_LOG ?? path.join(stateDir, 'audit.jsonl'),
    socketPath: overrides.socketPath ?? defaultSocketPath(env),
    bureau,
    genesis,
    grpcHost: env.KEYD_GRPC_HOST ?? 'grpc.testnet.concordium.com',
    grpcPort: int('KEYD_GRPC_PORT', env.KEYD_GRPC_PORT) ?? 20000,
    ciOwners,
    maxTabLimit: decimal('KEYD_MAX_TAB_LIMIT', env.KEYD_MAX_TAB_LIMIT),
    maxPricePerCall: decimal('KEYD_MAX_PRICE', env.KEYD_MAX_PRICE),
    maxSkewMs: int('KEYD_MAX_SKEW_MS', env.KEYD_MAX_SKEW_MS),
    restoreFlag: restoreFlag('restoreFlag' in overrides ? overrides.restoreFlag : env.KEYD_RESTORED),
    init: overrides.init ?? env.KEYD_INIT === '1',
    maxAttestationTtlMs: overrides.maxAttestationTtlMs ?? attestationTtl(env.KEYD_MAX_ATTESTATION_TTL_MS),
    pruneIntervalMs:
      overrides.pruneIntervalMs ?? pruneInterval(int('KEYD_PRUNE_INTERVAL_MS', env.KEYD_PRUNE_INTERVAL_MS)) ?? DEFAULT_PRUNE_INTERVAL_MS,
    signCards: overrides.signCards ?? env.KEYD_SIGN_CARDS === '1',
    aauthAuthorities: overrides.aauthAuthorities ?? parseAAuthAuthorities(env.KEYD_AAUTH_AUTHORITIES ?? ''),
    alertUrl: 'alertUrl' in overrides ? overrides.alertUrl : alertUrl(env.KEYD_ALERT_URL),
    alertAt: overrides.alertAt ?? alertThresholds(env.KEYD_ALERT_AT),
    alertWebUrl: overrides.alertWebUrl ?? alertWebUrl(env),
  };
}

export interface RunningDaemon {
  core: KeydCore;
  server: KeydServer;
  /**
   * Resolves with the reason once keyd stops signing (persisting the state or appending to the
   * audit log failed). It never signs again in this process: the caller should exit non-zero so
   * its supervisor restarts it, which reloads the state from disk.
   */
  failure: Promise<string>;
  close(): Promise<void>;
}

export interface StartDaemonOptions {
  /** Operator log lines (prune results, storage warnings, spend alerts); default: none. */
  log?: (line: string) => void;
  /** The fetch spend alerts POST with (default: global fetch; tests). */
  alertFetch?: typeof fetch;
}

/**
 * grpc-js channel options for keyd's node client, which sits idle between tabs (the same values as
 * `TESTNET_CHANNEL_OPTIONS` in @opentab/registry, which keyd does not depend on). The public node
 * sits behind a load balancer that drops HTTP/2 connections idle for about 10 minutes without
 * telling the client; a read sent on such a connection hangs until its 15 s deadline, and the
 * channel can take a minute or more to notice. On 6 Dec 2026 the EVM line run read a tab right
 * after waiting 10 minutes for its report window, and every read of it failed that way for about
 * 90 s. Keepalive pings find a dead connection within about 10 s, and a channel idle for 4 minutes
 * reconnects on its next call.
 */
export const KEYD_GRPC_CHANNEL_OPTIONS = Object.freeze({
  'grpc.keepalive_time_ms': 60_000,
  'grpc.keepalive_timeout_ms': 10_000,
  'grpc.keepalive_permit_without_calls': 1,
  'grpc.client_idle_timeout_ms': 240_000,
});

/** A TLS gRPC client to the configured node, read-only use. */
function grpcTabDirectory(cfg: DaemonConfig): TabDirectory {
  const client = new ConcordiumGRPCNodeClient(cfg.grpcHost, cfg.grpcPort, credentials.createSsl(), {
    timeout: 15_000,
    clientOptions: { ...KEYD_GRPC_CHANNEL_OPTIONS },
  });
  return new BureauTabDirectory(client, { bureau: cfg.bureau, expectGenesis: cfg.genesis });
}

/** Starts keyd: keys, state (with restore detection), audit log, then the socket. `tabs` overrides the gRPC directory (tests). */
export async function startDaemon(cfg: DaemonConfig, tabs?: TabDirectory, opts: StartDaemonOptions = {}): Promise<RunningDaemon> {
  const keys = await loadKeyDir(cfg.keyDir);
  if (keys.length === 0) throw new KeydError('key_file_invalid', `no key files in ${cfg.keyDir}; run keygen first`);
  let audit: FileAuditLog;
  let core: KeydCore;
  let failed!: (reason: string) => void;
  const failure = new Promise<string>((resolve) => {
    failed = resolve;
  });
  const storeOpts: FileStateStoreOptions = {
    dir: cfg.stateDir,
    firstStart: cfg.init,
    ...(cfg.restoreFlag === undefined ? {} : { restoreFlag: cfg.restoreFlag }),
    ...(cfg.markerPath === undefined ? {} : { markerPath: cfg.markerPath }),
  };
  const notices: string[] = [];
  const directory = tabs ?? grpcTabDirectory(cfg);
  let alerts: SpendAlerts | undefined;
  try {
    if (cfg.init && (await stateExists(storeOpts))) {
      notices.push('KEYD_INIT is set but a policy state (or its marker) exists, so it was ignored; remove it, so that a lost volume is detected');
    }
    audit = await FileAuditLog.open(cfg.auditLog);
    if (cfg.alertUrl !== undefined) {
      // What was sent sits beside the policy state, so a restart does not send it again.
      const ledger = await AlertLedger.open(path.join(cfg.stateDir, 'alerts.json'), opts.log);
      alerts = SpendAlerts.create({
        url: cfg.alertUrl,
        thresholds: cfg.alertAt,
        webUrl: cfg.alertWebUrl,
        ledger,
        tabs: directory,
        ...(opts.log === undefined ? {} : { log: opts.log }),
        ...(opts.alertFetch === undefined ? {} : { fetch: opts.alertFetch }),
      });
      opts.log?.(`keyd spend alerts: on, to ${alerts.host}, at ${cfg.alertAt.join(', ')}%`);
    }
    if (cfg.aauthAuthorities.length > 0) opts.log?.(`keyd AAuth request signing: on, for ${cfg.aauthAuthorities.join(', ')}`);
  } catch (err) {
    for (const k of keys) k.secret.destroy();
    throw err;
  }
  try {
    core = await KeydCore.open({
      keys,
      bureau: cfg.bureau,
      genesis: cfg.genesis,
      tabs: directory,
      // The gRPC directory reads tabOf: every voucher policy is clamped to settled_total + limit.
      requireOnChainLimit: tabs === undefined,
      store: new FileStateStore(storeOpts),
      audit,
      cardSigning: cfg.signCards,
      aauthAuthorities: cfg.aauthAuthorities,
      ciOwners: cfg.ciOwners,
      onFailure: failed,
      notices,
      ...(alerts === undefined ? {} : { alerts }),
      ...(cfg.maxAttestationTtlMs === undefined ? {} : { maxAttestationTtlMs: cfg.maxAttestationTtlMs }),
      ...(cfg.maxTabLimit === undefined ? {} : { maxTabLimit: cfg.maxTabLimit }),
      ...(cfg.maxPricePerCall === undefined ? {} : { maxPricePerCall: cfg.maxPricePerCall }),
      ...(cfg.maxSkewMs === undefined ? {} : { maxSkewMs: cfg.maxSkewMs }),
    });
  } catch (err) {
    for (const k of keys) k.secret.destroy();
    await audit.close();
    throw err;
  }
  let server: KeydServer;
  try {
    server = await KeydServer.listen({ socketPath: cfg.socketPath, backend: core.backend() });
  } catch (err) {
    await core.close();
    throw err;
  }
  const maintenance = scheduleMaintenance(core, cfg.pruneIntervalMs, opts.log);
  return {
    core,
    server,
    failure,
    async close() {
      maintenance.stop();
      await server.close();
      await core.close();
    },
  };
}

/**
 * Drops Closed tabs from the state (first a minute after startup, then every `intervalMs`) and
 * logs the storage warnings that are new since the last run. Timers do not keep the process alive.
 */
function scheduleMaintenance(core: KeydCore, intervalMs: number, log: ((line: string) => void) | undefined): { stop(): void } {
  if (intervalMs <= 0) return { stop() {} };
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  let warned = new Set<string>(core.status().warnings ?? []);
  const run = async (): Promise<void> => {
    try {
      const r = await core.pruneClosed();
      if (r.pruned > 0 || r.failed > 0) log?.(`keyd prune: dropped ${r.pruned} Closed tab(s) of ${r.checked}; ${r.failed} could not be read`);
    } catch (err) {
      log?.(`keyd prune failed: ${(err as Error).message}`);
    }
    const now = new Set(core.status().warnings ?? []);
    for (const w of now) if (!warned.has(w)) log?.(`keyd warning: ${w}`);
    warned = now;
    if (!stopped) {
      timer = setTimeout(() => void run(), intervalMs);
      timer.unref();
    }
  };
  timer = setTimeout(() => void run(), Math.min(FIRST_PRUNE_DELAY_MS, intervalMs));
  timer.unref();
  return {
    stop() {
      stopped = true;
      clearTimeout(timer);
    },
  };
}
