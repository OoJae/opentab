/**
 * The report CLI: `pnpm --dir agents/scout run report [--dry-run] [--settle previous|current|none]`.
 *
 * - `--dry-run`: sellers are probed and the planner, checks, extraction and synthesis run, but no tab
 *   is opened, nothing is bought and nothing is anchored. Needs no keyd and no wallet.
 * - `--settle` (paid runs, default `previous`): after the report, settle held tabs. `previous`
 *   settles finished cycles (on time inside the grace period, nothing in cycle 0); `current` settles
 *   everything receipted, after which the tab refuses vouchers until its next cycle.
 *
 * Prints one JSON line with the run id, report hash, file paths, whether the report met the quality
 * bar and became the published one (`published`, with `qualityProblems` when not) and settlements.
 */
import { createLogger } from '@opentab/agent-kit';
import { loadRunEnv } from './config.js';
import { runReport, settleTabs } from './run.js';
import { buildLiveScout, ScoutConfigError } from './wiring.js';

export interface CliArgs {
  readonly dryRun: boolean;
  readonly settle: 'previous' | 'current' | 'none';
}

export class UsageError extends Error {
  override readonly name = 'UsageError';
}

export const USAGE = 'usage: report [--dry-run] [--settle previous|current|none]';

/** Parses the CLI arguments. @throws UsageError for anything unknown. */
export function parseArgs(argv: readonly string[]): CliArgs {
  let dryRun = false;
  let settle: CliArgs['settle'] = 'previous';
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') continue;
    if (a === '--dry-run') dryRun = true;
    else if (a === '--settle') {
      const v = argv[++i];
      if (v !== 'previous' && v !== 'current' && v !== 'none') throw new UsageError(USAGE);
      settle = v;
    } else throw new UsageError(USAGE);
  }
  return { dryRun, settle };
}

export interface CliIo {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly stdout: (line: string) => void;
  readonly stderr: (line: string) => void;
  readonly build?: typeof buildLiveScout;
}

/** Runs the CLI; returns the exit code (0 ok, 1 failure, 2 usage or configuration error). */
export async function runCli(argv: readonly string[], io: CliIo): Promise<number> {
  let args: CliArgs;
  let env;
  try {
    args = parseArgs(argv);
    env = loadRunEnv(io.env);
  } catch (e) {
    io.stderr(`${e instanceof Error ? e.message : String(e)}\n`);
    return 2;
  }
  const log = createLogger({ name: 'scout', level: env.LOG_LEVEL, write: io.stderr });
  let live;
  try {
    live = await (io.build ?? buildLiveScout)(env, { dryRun: args.dryRun, log });
  } catch (e) {
    if (!(e instanceof ScoutConfigError)) throw e;
    io.stderr(`${e.message}\n`);
    return 2;
  }
  try {
    const result = await runReport(live.deps, { dryRun: args.dryRun });
    const settlements = args.dryRun || args.settle === 'none' ? [] : await settleTabs(live.deps, args.settle);
    io.stdout(
      `${JSON.stringify({
        runId: result.runId,
        reportHash: result.hash,
        dryRun: args.dryRun,
        publicReport: result.saved.publicJson,
        publicMarkdown: result.saved.publicMarkdown,
        privateDir: result.saved.privateDir,
        paidCalls: result.report.payments.paidCalls,
        planner: result.planner.status,
        published: result.promoted,
        ...(result.promoted ? {} : { qualityProblems: result.qualityProblems }),
        anchorTx: result.anchorTx,
        settlements: settlements.map((s) => ({ seller: s.sellerId, tabId: s.tabId.toString(), cycle: s.cycle, amountMicroCcd: s.amount.toString(), acked: s.acked, txHash: s.txHash })),
      })}\n`,
    );
    return 0;
  } catch (e) {
    log('error', 'report run failed', { error: e instanceof Error ? `${e.name}: ${e.message}` : 'Error' });
    return 1;
  } finally {
    await live.close();
  }
}
