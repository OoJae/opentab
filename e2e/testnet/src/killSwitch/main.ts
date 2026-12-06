/**
 * kill-switch.ts without the process: parse the arguments, run the dry run or the run, and turn the
 * outcome into an exit code (0 ready or passed, 1 not ready or failed, 2 bad arguments). The run
 * and the dry run are passed in, so tests drive it without a node.
 */
import type { DryRunResult } from '../cli.js';
import { ExpectationError, log } from '../expect.js';
import { parseKillSwitchArgs, USAGE } from './plan.js';

export interface KillSwitchMainDeps {
  readonly env: NodeJS.ProcessEnv;
  readonly dryRun: (env: NodeJS.ProcessEnv) => Promise<DryRunResult>;
  readonly run: (env: NodeJS.ProcessEnv) => Promise<{ readonly runId: string; readonly bundleFile: string; readonly summaryFile: string }>;
  readonly stderr: (text: string) => void;
}

const messageOf = (e: unknown): string => (e instanceof ExpectationError ? e.message : e instanceof Error ? `${e.name}: ${e.message}` : String(e));

export async function killSwitchMain(argv: readonly string[], deps: KillSwitchMainDeps): Promise<number> {
  const args = parseKillSwitchArgs(argv);
  if (args === null) {
    deps.stderr(`${USAGE}\n`);
    return 2;
  }
  try {
    if (!args.execute) {
      const r = await deps.dryRun(deps.env);
      log('dry run: nothing was signed or sent; --execute opens a CI line and a tab, closes the line with closeLine and settles the tab (real testnet transactions)', { ready: r.ready, notes: r.notes });
      return r.ready ? 0 : 1;
    }
    const r = await deps.run(deps.env);
    log('run passed', { runId: r.runId, bundle: r.bundleFile, summary: r.summaryFile });
    return 0;
  } catch (e) {
    log(args.execute ? 'run FAILED' : 'dry run FAILED', { error: messageOf(e) });
    deps.stderr(`kill-switch ${args.execute ? 'run' : 'dry run'} failed: ${messageOf(e)}\n`);
    return 1;
  }
}
