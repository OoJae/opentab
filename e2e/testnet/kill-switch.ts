/**
 * The owner's kill switch on testnet (CI-labelled; CI accounts only): a fresh CI line of agent 1307,
 * a tab with CI seller 1 through a local tab-gate and three paid calls, then `closeLine` built by
 * the facilitator's `/sponsor/build` as the web app's /close page does; the next paid call must be
 * refused, the open tab must still settle, and `opentab verify` must pass on the closeLine, the
 * settlement and the record. See e2e/testnet/README.md ("Kill switch") and src/killSwitch/.
 *
 *   pnpm exec tsx e2e/testnet/kill-switch.ts             dry run: reads only, signs and sends nothing
 *   pnpm exec tsx e2e/testnet/kill-switch.ts --execute   the run: real testnet transactions, then `opentab verify` on its record
 *
 * Local runs only, never while a nightly-testnet run is going (the dry run asks GitHub). Exit code 0
 * when the dry run found a run could go ahead or the run finished and verify passed on its record;
 * 1 otherwise; 2 for bad arguments.
 */
import { killSwitchMain } from './src/killSwitch/main.js';
import { dryRunKillSwitch, runKillSwitch } from './src/killSwitch/run.js';

process.exit(
  await killSwitchMain(process.argv.slice(2), {
    env: process.env,
    dryRun: (env) => dryRunKillSwitch(env),
    run: (env) => runKillSwitch(env),
    stderr: (text) => process.stderr.write(text),
  }),
);
