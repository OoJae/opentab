/**
 * The P0 golden path on Concordium testnet (CI-flagged). See e2e/testnet/README.md.
 *
 *   pnpm exec tsx e2e/testnet/golden-path.ts                      dry run: read-only checks, sends nothing
 *   pnpm exec tsx e2e/testnet/golden-path.ts --execute            one run (real testnet transactions)
 *   pnpm exec tsx e2e/testnet/golden-path.ts --execute --runs 2   two runs in a row (the second reuses the setup)
 *
 * Exit code 0 when the dry run found a run could go ahead, or when every expectation held and
 * `verify demo` passed on each run record; 1 otherwise; 2 for bad arguments.
 */
import { goldenPathMain } from './src/cli.js';
import { dryRunGoldenPath, runGoldenPath } from './src/run.js';

process.exit(await goldenPathMain(process.argv.slice(2), { env: process.env, run: runGoldenPath, dryRun: dryRunGoldenPath }));
