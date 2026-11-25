/**
 * CI contract operations on testnet: closeLine on a stale CI line, pruneExpired on the CI owners'
 * expired standing records, and openTab / raiseLimit / closeTab with CI seller 1 on the default CI
 * line. See e2e/testnet/README.md ("Contract operations") and src/contractOps/.
 *
 *   pnpm exec tsx e2e/testnet/contract-ops.ts                                 dry run: reads and dry runs only, sends nothing
 *   pnpm exec tsx e2e/testnet/contract-ops.ts --execute                       all three legs (real testnet transactions)
 *   pnpm exec tsx e2e/testnet/contract-ops.ts --execute --legs raise-limit    the named legs
 *   pnpm exec tsx e2e/testnet/contract-ops.ts --line <id>                     close this CI line instead of the one the run picks
 *
 * Local runs only: CI holds none of the keys. Exit code 0 when the dry run found a run could go
 * ahead, or when every expectation held and `verify demo` passed on the run record; 1 otherwise; 2
 * for bad arguments.
 */
import { ExpectationError, log } from './src/expect.js';
import { parseContractOpsArgs, USAGE } from './src/contractOps/plan.js';
import { dryRunContractOps, runContractOps } from './src/contractOps/run.js';

const messageOf = (e: unknown): string => (e instanceof ExpectationError ? e.message : e instanceof Error ? `${e.name}: ${e.message}` : String(e));

async function main(): Promise<number> {
  const args = parseContractOpsArgs(process.argv.slice(2));
  if (args === null) {
    process.stderr.write(`${USAGE}\n`);
    return 2;
  }
  try {
    if (!args.execute) {
      const r = await dryRunContractOps(process.env, args.legs, args.line);
      log('dry run: nothing was sent; --execute runs the legs (real testnet transactions)', { legs: args.legs, ready: r.ready, notes: r.notes });
      return r.ready ? 0 : 1;
    }
    const r = await runContractOps(process.env, args.legs, args.line);
    log('run passed', { legs: args.legs, runId: r.runId, bundle: r.bundleFile, summary: r.summaryFile });
    return 0;
  } catch (e) {
    log(args.execute ? 'run FAILED' : 'dry run FAILED', { error: messageOf(e) });
    process.stderr.write(`contract-ops ${args.execute ? 'run' : 'dry run'} failed: ${messageOf(e)}\n`);
    return 1;
  }
}

process.exit(await main());
