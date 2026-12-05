/**
 * The command line of golden-path.ts. Without `--execute` it is a dry run: read-only checks against
 * the node (testnet genesis, the buyer agent and its key, what setup a run would reuse or create),
 * and nothing is sent, started or written. `--execute` runs the golden path, which sends real
 * testnet transactions (and spends SPONSOR's testnet CCD).
 *
 * Optional legs run only when asked (`--legs a,b` or `--extended` for all of them); the default
 * path, which the nightly workflow runs, is unchanged:
 *
 * - `rejected-open-line`: while CI_OWNER is flagged, openLine for its second agent is sent and must
 *   fail on chain with `Flagged` (-7316);
 * - `cap-step`: two 100 CCD settlements on CI_OWNER's cap line with seller 3, the first without a
 *   CloseAck (no CapStepped), the second with one (CapStepped);
 * - `drp`: CI_OWNER2 defaults too, seller 1 requests a DRP-1 pack from a local Bureau (signed in
 *   keyd), the Bureau anchors its root, and `drp verify` recomputes it.
 *
 * `--renew-line` (local runs only) opens a new CI line valid 180 days even while the recorded one is
 * still usable, then closes the old one, so the nightly does not stop when the old line runs out.
 */
import { parseArgs } from 'node:util';
import { ExpectationError, log } from './expect.js';

export const USAGE =
  'usage: golden-path.ts [--execute] [--runs 1..5] [--legs rejected-open-line,cap-step,drp | --extended] [--renew-line]   (without --execute: a dry run that sends nothing)';

/** The optional legs, in the order a run performs them. */
export const LEGS = ['rejected-open-line', 'cap-step', 'drp'] as const;
export type Leg = (typeof LEGS)[number];

/** How a run treats its setup, besides the legs. */
export interface RunOptions {
  /** Open a new CI line (valid 180 days) and close the recorded one, even while it is still usable. Local runs only. */
  readonly renewLine?: boolean;
}

export interface GoldenPathArgs {
  readonly runs: number;
  readonly execute: boolean;
  /** Optional legs to run besides the default path, in {@link LEGS} order (empty: the default path only). */
  readonly legs: readonly Leg[];
  /** `--renew-line`: the first run replaces the CI line (later runs of `--runs` reuse the new one). */
  readonly renewLine: boolean;
}

/** The parsed arguments, or null when they are not valid. */
export function parseGoldenPathArgs(argv: readonly string[]): GoldenPathArgs | null {
  let values: { runs?: string; execute?: boolean; legs?: string; extended?: boolean; 'renew-line'?: boolean };
  try {
    ({ values } = parseArgs({
      args: [...argv],
      options: {
        runs: { type: 'string', default: '1' },
        execute: { type: 'boolean', default: false },
        legs: { type: 'string' },
        extended: { type: 'boolean', default: false },
        'renew-line': { type: 'boolean', default: false },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch {
    return null;
  }
  const runs = /^[1-9]$/.test(values.runs ?? '') ? Number(values.runs) : NaN;
  if (!Number.isInteger(runs) || runs < 1 || runs > 5) return null;
  const chosen = new Set<Leg>(values.extended === true ? LEGS : []);
  if (values.legs !== undefined) {
    for (const name of values.legs.split(',')) {
      if (!(LEGS as readonly string[]).includes(name)) return null;
      chosen.add(name as Leg);
    }
  }
  return { runs, execute: values.execute === true, legs: LEGS.filter((l) => chosen.has(l)), renewLine: values['renew-line'] === true };
}

export interface DryRunResult {
  /** Whether an `--execute` run could go ahead (CI cannot set up missing sellers or lines). */
  readonly ready: boolean;
  /** What an `--execute` run would have to set up or clean up first. */
  readonly notes: readonly string[];
}

export interface GoldenPathDeps {
  readonly env: NodeJS.ProcessEnv;
  readonly run: (env: NodeJS.ProcessEnv, legs: readonly Leg[], opts: RunOptions) => Promise<{ readonly runId: string; readonly bundleFile: string; readonly summaryFile: string }>;
  readonly dryRun: (env: NodeJS.ProcessEnv, legs: readonly Leg[], opts: RunOptions) => Promise<DryRunResult>;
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
      const r = await deps.dryRun(deps.env, args.legs, { renewLine: args.renewLine });
      log('dry run: nothing was sent; --execute runs the golden path (real testnet transactions)', { legs: args.legs, renewLine: args.renewLine, ready: r.ready, notes: r.notes });
      return r.ready ? 0 : 1;
    } catch (e) {
      log('dry run FAILED', { error: messageOf(e) });
      stderr(`golden path dry run failed: ${messageOf(e)}\n`);
      return 1;
    }
  }
  for (let i = 1; i <= args.runs; i++) {
    try {
      // Only the first run replaces the line; the runs after it reuse the line it opened.
      const r = await deps.run(deps.env, args.legs, { renewLine: args.renewLine && i === 1 });
      log('run passed', { run: i, of: args.runs, legs: args.legs, runId: r.runId, bundle: r.bundleFile, summary: r.summaryFile });
    } catch (e) {
      log('run FAILED', { run: i, of: args.runs, error: messageOf(e) });
      stderr(`golden path run ${i} failed: ${messageOf(e)}\n`);
      return 1;
    }
  }
  return 0;
}
