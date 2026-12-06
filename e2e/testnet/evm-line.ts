/**
 * The EVM line on testnet (CI-labelled; CI accounts only): CI_OWNER binds EVM-CI, a keyd secp256k1
 * buyer key, in CIS-8; a CI line of agent 1307 pins it; a tab with CI seller 1 runs three paid calls
 * on EVM vouchers and settles with an EVM close; a second tab is left unpaid, reported with the
 * buyer's EVM-signed vouchers and cured. See e2e/testnet/README.md ("EVM line") and src/evmLine/.
 *
 *   pnpm exec tsx e2e/testnet/evm-line.ts             dry run: reads only, signs and sends nothing on chain
 *   pnpm exec tsx e2e/testnet/evm-line.ts --execute   the run: real testnet transactions, then `opentab verify demo` on its record
 *
 * Local runs only, and only once the bureau runs the module that accepts EVM keys (the dry run
 * says so). Exit code 0 when the dry run found a run could go ahead or the run finished and
 * `verify demo` passed on its record; 1 otherwise; 2 for bad arguments.
 */
import { evmLineMain } from './src/evmLine/main.js';
import { dryRunEvmLine, runEvmLine } from './src/evmLine/run.js';

process.exit(
  await evmLineMain(process.argv.slice(2), {
    env: process.env,
    dryRun: (env) => dryRunEvmLine(env),
    run: (env) => runEvmLine(env),
    stderr: (text) => process.stderr.write(text),
  }),
);
