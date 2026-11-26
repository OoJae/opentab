/**
 * Daemon configuration (environment variables, overridable by CLI flags) and startup: load the
 * key files, open the policy state and the audit log, and serve the socket.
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
import { FileAuditLog } from './audit/log.js';
import { BureauTabDirectory } from './chain/bureauTabDirectory.js';
import { KeydCore } from './core.js';
import { KeydError } from './errors.js';
import { defaultKeyDir, loadKeyDir } from './keys/keyfile.js';
import { FileStateStore } from './policy/store.js';
import type { TabDirectory } from './policy/tabs.js';
import { KeydServer } from './rpc/server.js';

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
  /** The operator restored the state from a backup. */
  restored: boolean;
  /** Serve `signCard` over the socket (`KEYD_SIGN_CARDS=1`). Off by default: only the offline card scripts sign cards. */
  signCards: boolean;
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

/** Default socket: KEYD_SOCKET, else ~/.opentab/run/keyd.sock (its directory is kept at 0700). */
export function defaultSocketPath(env: NodeJS.ProcessEnv = process.env): string {
  return env.KEYD_SOCKET ?? path.join(os.homedir(), '.opentab', 'run', 'keyd.sock');
}

/**
 * Reads the daemon configuration:
 * KEYD_KEY_DIR, KEYD_STATE_DIR, KEYD_MARKER_PATH, KEYD_AUDIT_LOG, KEYD_SOCKET, KEYD_BUREAU (required,
 * `index,subindex`), KEYD_GENESIS, KEYD_GRPC_HOST, KEYD_GRPC_PORT, KEYD_CI_OWNERS (comma-separated
 * account addresses), KEYD_MAX_TAB_LIMIT, KEYD_MAX_PRICE, KEYD_MAX_SKEW_MS, KEYD_RESTORED=1,
 * KEYD_SIGN_CARDS=1.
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
    restored: overrides.restored ?? env.KEYD_RESTORED === '1',
    signCards: overrides.signCards ?? env.KEYD_SIGN_CARDS === '1',
  };
}

export interface RunningDaemon {
  core: KeydCore;
  server: KeydServer;
  close(): Promise<void>;
}

/** A TLS gRPC client to the configured node, read-only use. */
function grpcTabDirectory(cfg: DaemonConfig): TabDirectory {
  const client = new ConcordiumGRPCNodeClient(cfg.grpcHost, cfg.grpcPort, credentials.createSsl(), { timeout: 15_000 });
  return new BureauTabDirectory(client, { bureau: cfg.bureau, expectGenesis: cfg.genesis });
}

/** Starts keyd: keys, state (with restore detection), audit log, then the socket. `tabs` overrides the gRPC directory (tests). */
export async function startDaemon(cfg: DaemonConfig, tabs?: TabDirectory): Promise<RunningDaemon> {
  const keys = await loadKeyDir(cfg.keyDir);
  if (keys.length === 0) throw new KeydError('key_file_invalid', `no key files in ${cfg.keyDir}; run keygen first`);
  let audit: FileAuditLog;
  let core: KeydCore;
  try {
    audit = await FileAuditLog.open(cfg.auditLog);
  } catch (err) {
    for (const k of keys) k.secret.destroy();
    throw err;
  }
  try {
    core = await KeydCore.open({
      keys,
      bureau: cfg.bureau,
      genesis: cfg.genesis,
      tabs: tabs ?? grpcTabDirectory(cfg),
      // The gRPC directory reads tabOf: every voucher policy is clamped to settled_total + limit.
      requireOnChainLimit: tabs === undefined,
      store: new FileStateStore({
        dir: cfg.stateDir,
        restored: cfg.restored,
        ...(cfg.markerPath === undefined ? {} : { markerPath: cfg.markerPath }),
      }),
      audit,
      cardSigning: cfg.signCards,
      ciOwners: cfg.ciOwners,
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
  return {
    core,
    server,
    async close() {
      await server.close();
      await core.close();
    },
  };
}
