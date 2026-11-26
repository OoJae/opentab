/**
 * A paid Notary badge repair of the CI buyer, agent 1307, on testnet (CI-labelled; CI accounts
 * only). See e2e/testnet/README.md ("Badge repair") and src/notaryRepair/.
 *
 *   pnpm exec tsx e2e/testnet/notary-repair.ts                 dry run: reads only, sends and signs nothing
 *   pnpm exec tsx e2e/testnet/notary-repair.ts --execute       phase 1: buy the repair (25 CCD) and keep the card, then pause
 *   pnpm exec tsx e2e/testnet/notary-repair.ts --execute       again, once the card is hosted: setAgentURI and the badge checks
 *   pnpm exec tsx e2e/testnet/notary-repair.ts --execute --new  start a new repair (buys another)
 *
 * Local runs only: CI holds no owner key. Exit code 0 when the dry run found a run could go ahead or
 * the run finished and `verify demo` passed on its record; 3 when the run paused until the card is
 * hosted (commit the card, deploy the web app, run again); 1 otherwise; 2 for bad arguments.
 */
// First: Node's fetch must own the process-wide dispatcher before undici is imported (src/nodeFetch.ts).
import './src/nodeFetch.js';
import { ExpectationError, log } from './src/expect.js';
import { parseRepairArgs, USAGE } from './src/notaryRepair/plan.js';
import { dryRunNotaryRepair, PAUSED_EXIT, PausedError, runNotaryRepair } from './src/notaryRepair/run.js';

const messageOf = (e: unknown): string => (e instanceof ExpectationError || e instanceof PausedError ? e.message : e instanceof Error ? `${e.name}: ${e.message}` : String(e));

async function main(): Promise<number> {
  const args = parseRepairArgs(process.argv.slice(2));
  if (args === null) {
    process.stderr.write(`${USAGE}\n`);
    return 2;
  }
  try {
    if (!args.execute) {
      const r = await dryRunNotaryRepair(process.env);
      log('dry run: nothing was sent or signed; --execute buys the repair (a real 25 CCD testnet payment)', { ready: r.ready, notes: r.notes });
      return r.ready ? 0 : 1;
    }
    const r = await runNotaryRepair(process.env, args);
    log('run passed', { runId: r.runId, bundle: r.bundleFile, summary: r.summaryFile });
    return 0;
  } catch (e) {
    if (e instanceof PausedError) {
      log('run PAUSED', { next: e.message });
      process.stderr.write(`notary-repair paused: ${e.message}\n`);
      return PAUSED_EXIT;
    }
    log(args.execute ? 'run FAILED' : 'dry run FAILED', { error: messageOf(e) });
    process.stderr.write(`notary-repair ${args.execute ? 'run' : 'dry run'} failed: ${messageOf(e)}\n`);
    return 1;
  }
}

process.exit(await main());
