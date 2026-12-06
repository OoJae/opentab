/**
 * `opentab verify …` run in-process exactly as the CLI's bin runs it (`runCli` with the live
 * environment: the public node, OPENTAB_* variables), with `--json` so the run can count what it
 * checked. Reads only.
 */
import { liveEnv, processIo, type Report, renderReport, runCli } from '@useopentab/cli';
import { checkCounts } from './plan.js';
import type { VerifyOutcome } from './record.js';

/** Runs `opentab <args…> --json`; the report as text, and the counts for the record. */
export async function cliVerify(args: readonly string[]): Promise<VerifyOutcome & { readonly text: string }> {
  let stdout = '';
  let stderr = '';
  const io = { ...processIo(), stdout: (t: string) => void (stdout += t), stderr: (t: string) => void (stderr += t) };
  const exitCode = await runCli([...args, '--json'], io, liveEnv);
  let report: Report | null = null;
  try {
    report = JSON.parse(stdout) as Report;
  } catch {
    report = null;
  }
  const counts = report === null ? { passed: 0, failed: 1 } : checkCounts(report);
  const text = report === null ? `${stdout}${stderr}`.trim() : renderReport(report);
  return { command: `opentab ${args.join(' ')}`, exitCode, ...counts, text };
}
