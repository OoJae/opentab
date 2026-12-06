/**
 * The pure parts of e2e/testnet/scout-burst.ts: its arguments, the settlement it retries after a
 * failure, and the command that settles a burst tab a stopped run left open (`--settle <tabId>
 * --state-dir <dir>`, with the keyd lane state the run kept).
 */
import path from 'node:path';
import { parseArgs } from 'node:util';

export const SCOUT_BURST_USAGE =
  'usage: scout-burst.ts [--execute] [--free-tab <id>] [--calls 400] [--lanes 16] [--limit-microccd 3000000] [--cycle-ms 3600000]\n' +
  '                      [--key-dir <dir>] [--wallet-key-file <file>] [--meter-wallet-key-file <file>] [--free-wallet-key-file <file>] [--out-dir <dir>]\n' +
  '       scout-burst.ts [--execute] --settle <tabId> --state-dir <dir> [--key-dir <dir>] [--wallet-key-file <file>] [--meter-wallet-key-file <file>]';

export interface ScoutBurstArgs {
  readonly execute: boolean;
  readonly freeTab: bigint | null;
  /** `--settle`: settle (and close) this burst tab of an earlier run instead of running a burst. */
  readonly settle: bigint | null;
  /** `--state-dir`: the keyd lane state of the run that opened the `--settle` tab. */
  readonly stateDir: string | null;
  readonly calls: number;
  readonly lanes: number;
  readonly limit: bigint;
  readonly cycleMs: bigint;
  readonly keyDir: string;
  readonly walletKeyFile: string;
  readonly meterWalletKeyFile: string;
  readonly freeWalletKeyFile: string;
  readonly outDir: string;
}

/** The arguments; throws an Error that says what is wrong. */
export function parseScoutBurstArgs(argv: readonly string[], o: { readonly home: string; readonly root: string }): ScoutBurstArgs {
  const home = (...p: string[]): string => path.join(o.home, ...p);
  const { values } = parseArgs({
    args: [...argv],
    options: {
      execute: { type: 'boolean', default: false },
      'free-tab': { type: 'string' },
      settle: { type: 'string' },
      'state-dir': { type: 'string' },
      calls: { type: 'string', default: '400' },
      lanes: { type: 'string', default: '16' },
      'limit-microccd': { type: 'string', default: '3000000' },
      'cycle-ms': { type: 'string', default: '3600000' },
      'key-dir': { type: 'string', default: home('.opentab', 'keyd') },
      'wallet-key-file': { type: 'string', default: home('opentab-keys', 'W_scout.export') },
      'meter-wallet-key-file': { type: 'string', default: home('opentab-keys', 'W_meter.export') },
      'free-wallet-key-file': { type: 'string', default: home('opentab-keys', 'W_notary.export') },
      'out-dir': { type: 'string', default: path.join(o.root, 'scripts', 'evidence') },
    },
    strict: true,
    allowPositionals: false,
  });
  const int = (name: string, v: string, min: number, max: number): number => {
    const n = /^[0-9]{1,16}$/.test(v) ? Number(v) : NaN;
    if (!Number.isInteger(n) || n < min || n > max) throw new Error(`--${name} must be an integer from ${min} to ${max}`);
    return n;
  };
  const settle = values.settle === undefined ? null : BigInt(int('settle', values.settle, 0, Number.MAX_SAFE_INTEGER));
  const stateDir = values['state-dir'] === undefined ? null : path.resolve(values['state-dir']);
  if (settle !== null && stateDir === null) throw new Error('--settle needs --state-dir: the keyd state directory of the run that opened the tab (~/.opentab/scout-burst/<stamp>)');
  if (settle === null && stateDir !== null) throw new Error('--state-dir goes with --settle only: a burst starts keyd on a fresh state directory');
  if (settle !== null && values['free-tab'] !== undefined) throw new Error('--settle and --free-tab do not go together');
  return {
    execute: values.execute === true,
    freeTab: values['free-tab'] === undefined ? null : BigInt(int('free-tab', values['free-tab'], 0, Number.MAX_SAFE_INTEGER)),
    settle,
    stateDir,
    calls: int('calls', values.calls ?? '400', 1, 2_000),
    lanes: int('lanes', values.lanes ?? '16', 1, 16),
    limit: BigInt(int('limit-microccd', values['limit-microccd'] ?? '3000000', 1, 25_000_000)),
    cycleMs: BigInt(int('cycle-ms', values['cycle-ms'] ?? '3600000', 60_000, 86_400_000)),
    keyDir: values['key-dir'] ?? home('.opentab', 'keyd'),
    walletKeyFile: values['wallet-key-file'] ?? home('opentab-keys', 'W_scout.export'),
    meterWalletKeyFile: values['meter-wallet-key-file'] ?? home('opentab-keys', 'W_meter.export'),
    freeWalletKeyFile: values['free-wallet-key-file'] ?? home('opentab-keys', 'W_notary.export'),
    outDir: path.resolve(values['out-dir'] ?? path.join(o.root, 'scripts', 'evidence')),
  };
}

/** The command that settles and closes burst tab `tabId` from the lanes kept in `stateDir`. */
export function recoveryCommand(tabId: bigint, stateDir: string): string {
  return `pnpm exec tsx e2e/testnet/scout-burst.ts --execute --settle ${tabId} --state-dir '${stateDir.replace(/'/g, `'\\''`)}'`;
}

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/**
 * Why `--settle` must not close the tab by W_meter after its settlement step, or null when it may.
 * A settlement sent, or nothing left to settle on lanes keyd knows, means the receipted calls are
 * paid. Nothing to settle on a tab keyd holds no receipted call of means the state directory is not
 * the stopped run's: closing would give up Meter's claim on the calls the run made.
 */
export function resumeCloseProblem(o: { readonly tabId: bigint; readonly stateDir: string; readonly settled: boolean; readonly receiptedTotal: bigint }): string | null {
  if (o.settled || o.receiptedTotal > 0n) return null;
  return `nothing to settle on tab ${o.tabId}, and the keyd state in ${o.stateDir} holds no receipted call of it: is --state-dir the stopped run's? The tab is left open`;
}

/**
 * `settle()`, made again after a failure (a busy node, a facilitator restart: the client sends an
 * open redemption again first), up to `attempts` times. When every attempt fails it throws with the
 * {@link recoveryCommand}: an unsettled burst tab is reported by Meter's gate once its report window
 * opens, and the owner is then refused by every seller.
 */
export async function settleWithRetry<T>(
  settle: () => Promise<T>,
  o: {
    readonly tabId: bigint;
    readonly stateDir: string;
    readonly log: (msg: string, fields: Record<string, unknown>) => void;
    readonly sleep: (ms: number) => Promise<void>;
    readonly attempts?: number;
    readonly retryMs?: number;
  },
): Promise<T> {
  const attempts = o.attempts ?? 4;
  const wait = o.retryMs ?? 15_000;
  let last: unknown = null;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await settle();
    } catch (e) {
      last = e;
      o.log('settle failed', { tabId: o.tabId.toString(), attempt, of: attempts, error: errorText(e) });
      if (attempt < attempts) await o.sleep(wait * attempt);
    }
  }
  throw new Error(
    `settleTab of tab ${o.tabId} failed ${attempts} times (last: ${errorText(last)}). Its lanes are kept in ${o.stateDir}; settle it before Meter's gate reports it: ${recoveryCommand(o.tabId, o.stateDir)}`,
  );
}
