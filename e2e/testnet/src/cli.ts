/**
 * The command line of golden-path.ts. Without `--execute` it is a dry run: read-only checks against
 * the node (testnet genesis, the buyer agent and its key, what setup a run would reuse or create),
 * and nothing is sent, started or written. `--execute` runs the golden path, which sends real
 * testnet transactions (and spends SPONSOR's testnet CCD).
 */
import { parseArgs } from 'node:util';
import { ExpectationError, log } from './expect.js';

export const USAGE = 'usage: golden-path.ts [--execute] [--runs 1..5]   (without --execute: a dry run that sends nothing)';

export interface GoldenPathArgs {
  readonly runs: number;
  readonly execute: boolean;
}

/** The parsed arguments, or null when they are not valid. */
export function parseGoldenPathArgs(argv: readonly string[]): GoldenPathArgs | null {
  let values: { runs?: string; execute?: boolean };
  try {
    ({ values } = parseArgs({
      args: [...argv],
      options: { runs: { type: 'string', default: '1' }, execute: { type: 'boolean', default: false } },
      strict: true,
      allowPositionals: false,
    }));
  } catch {
    return null;
  }
  const runs = /^[1-9]$/.test(values.runs ?? '') ? Number(values.runs) : NaN;
  if (!Number.isInteger(runs) || runs < 1 || runs > 5) return null;
  return { runs, execute: values.execute === true };
}

export interface DryRunResult {
  /** Whether an `--execute` run could go ahead (CI cannot set up missing sellers or lines). */
  readonly ready: boolean;
  /** What an `--execute` run would have to set up or clean up first. */
  readonly notes: readonly string[];
}

export interface GoldenPathDeps {
  readonly env: NodeJS.ProcessEnv;
  readonly run: (env: NodeJS.ProcessEnv) => Promise<{ readonly runId: string; readonly bundleFile: string; readonly summaryFile: string }>;
  readonly dryRun: (env: NodeJS.ProcessEnv) => Promise<DryRunResult>;
  readonly stderr?: (text: string) => void;
}

const messageOf = (e: unknown): string => (e instanceof ExpectationError ? e.message : e instanceof Error ? `${e.name}: ${e.message}` : String(e));

/** Runs golden-path.ts with `argv`; returns its exit code (0 ok, 1 failed, 2 usage). */
export async function goldenPathMain(argv: readonly string[], deps: GoldenPathDeps): Promise<number> {
  const stderr = deps.stderr ?? ((text: string) => process.stderr.write(text));
  const args = parseGoldenPathArgs(argv);
  if (args === null) {
    stderr(`${USAGE}\n`);
    return 2;
  }
  if (!args.execute) {
    try {
      const r = await deps.dryRun(deps.env);
      log('dry run: nothing was sent; --execute runs the golden path (real testnet transactions)', { ready: r.ready, notes: r.notes });
      return r.ready ? 0 : 1;
    } catch (e) {
      log('dry run FAILED', { error: messageOf(e) });
      stderr(`golden path dry run failed: ${messageOf(e)}\n`);
      return 1;
    }
  }
  for (let i = 1; i <= args.runs; i++) {
    try {
      const r = await deps.run(deps.env);
      log('run passed', { run: i, of: args.runs, runId: r.runId, bundle: r.bundleFile, summary: r.summaryFile });
    } catch (e) {
      log('run FAILED', { run: i, of: args.runs, error: messageOf(e) });
      stderr(`golden path run ${i} failed: ${messageOf(e)}\n`);
      return 1;
    }
  }
  return 0;
}
