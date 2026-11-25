/**
 * The admin calls of a human review on tab_bureau (docs/runbooks/review.md), sent by the bureau's
 * admin DEPLOYER once an operator has decided a review request:
 *
 *   pnpm exec tsx scripts/ops/review.ts template --review <id> --action clear_flag --key <standing key> > decision.json
 *   pnpm exec tsx scripts/ops/review.ts clear-flag --key <standing key> --decision decision.json             dry run
 *   pnpm exec tsx scripts/ops/review.ts clear-flag --key <standing key> --decision decision.json --execute   sends
 *   pnpm exec tsx scripts/ops/review.ts resolve-default --tab <id> --decision decision.json [--execute]
 *
 * The decision record (`opentab-review-decision/v1`, scripts/ops/review/decision.ts) is the
 * operator's written decision; the SHA-256 of its exact bytes is the call's `evidence_hash`. Keep
 * it outside the repository. The dry run checks the record against the call, the testnet genesis,
 * the key's or tab's state and a dry run as the admin (InvokeInstance), and loads no key.
 * `--execute` reads the admin key file by path (`--admin-key`, `DEPLOYER_KEY_FILE`, or
 * `<OPENTAB_KEYS_DIR or ~/opentab-keys>/DEPLOYER.export`), refuses a key that is not the bureau's
 * admin, sends, and checks the events and the state after. The instance comes from
 * docs/deployments/testnet.json. Output is one JSON object of public values.
 *
 * Exit codes: 0 done (or a dry run that passed), 1 a check failed, 2 usage.
 */
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { formatContractAddress, parseContractAddress } from '../../packages/codec/src/index.js';
import { createTestnetGrpcClient } from '../../packages/registry/src/index.js';
import { adminKeyFile, GrpcReviewChain, keyFileAdminSender } from './review/adapters.js';
import { parseReviewArgs, USAGE } from './review/cli.js';
import { decisionTemplate } from './review/decision.js';
import { runReview } from './review/review.js';

const REPO = path.resolve(import.meta.dirname, '..', '..');
const EXPLORER = 'https://ccdexplorer.io/testnet/transaction';

const json = (v: unknown): string => JSON.stringify(v, (_k, x: unknown) => (typeof x === 'bigint' ? x.toString() : x), 2);

async function main(): Promise<number> {
  const req = parseReviewArgs(process.argv.slice(2));
  if ('error' in req) {
    process.stderr.write(`${req.error}\n${USAGE}\n`);
    return 2;
  }
  const record = JSON.parse(readFileSync(path.join(REPO, 'docs', 'deployments', 'testnet.json'), 'utf8')) as { instance: { index: string; subindex: string } };
  const bureau = parseContractAddress(`<${record.instance.index},${record.instance.subindex}>`);
  const bureauText = formatContractAddress(bureau);
  if (req.command === 'template') {
    process.stdout.write(decisionTemplate({ bureau: bureauText, reviewId: req.reviewId, action: req.decisionAction, standingKey: req.key, ...(req.tabId === undefined ? {} : { tabId: req.tabId }), now: new Date() }));
    return 0;
  }
  const decisionBytes = new Uint8Array(await readFile(req.decisionFile));
  const client = createTestnetGrpcClient({ timeoutMs: 30_000 });
  const chain = new GrpcReviewChain(client, bureau);
  const result = await runReview({
    action: req.action,
    decisionBytes,
    execute: req.execute,
    bureau,
    bureauText,
    chain,
    openSender: () => keyFileAdminSender(adminKeyFile(req.adminKey, process.env), chain, bureau),
    log: (msg, fields) => process.stderr.write(`${json({ msg, ...fields })}\n`),
  });
  process.stdout.write(
    `${json({
      ...result,
      ...(result.txHash === null ? {} : { explorer: `${EXPLORER}/${result.txHash}`, verify: `pnpm --dir packages/cli opentab verify tx ${result.txHash}` }),
      ...(result.mode === 'dry-run' && result.ok ? { next: 'run again with --execute to send it from the admin account' } : {}),
    })}\n`,
  );
  return result.ok ? 0 : 1;
}

process.exit(await main());
