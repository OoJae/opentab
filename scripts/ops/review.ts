/**
 * The admin calls of a human review on tab_bureau (docs/runbooks/review.md), sent by the bureau's
 * admin DEPLOYER once an operator has decided a review request:
 *
 *   pnpm exec tsx scripts/ops/review.ts template --review <id> --action clear_flag --key <standing key> > decision.json
 *   pnpm exec tsx scripts/ops/review.ts clear-flag --key <standing key> --decision decision.json             dry run
 *   pnpm exec tsx scripts/ops/review.ts clear-flag --key <standing key> --decision decision.json --execute   sends
 *   pnpm exec tsx scripts/ops/review.ts resolve-default --tab <id> --decision decision.json [--execute]
 *   railway run --service Postgres -- pnpm exec tsx scripts/ops/review.ts list [--all] [--reasons]
 *
 * `list` prints the review requests the indexer stored (the open ones oldest first, or with --all
 * every request newest first; at most 500, and `truncated` says when there were more) in a
 * read-only session: id, received, age in hours, status, standing key, the decision's transaction
 * once closed, and whether a contact was left (never the contact). It connects to
 * DATABASE_PUBLIC_URL when set (what a laptop can reach under `railway run`, which also sets the
 * private DATABASE_URL), else DATABASE_URL. The URL is never printed.
 *
 * The decision record (`opentab-review-decision/v1`, scripts/ops/review/decision.ts) is the
 * operator's written decision; the SHA-256 of its exact bytes is the call's `evidence_hash`. Keep
 * it outside the repository. The dry run checks the record against the call, the testnet genesis,
 * the key's or tab's state and a dry run as the admin (InvokeInstance), and loads no key.
 * `--execute` reads the admin key file by path (`--admin-key`, `DEPLOYER_KEY_FILE`, or
 * `<OPENTAB_KEYS_DIR or ~/opentab-keys>/DEPLOYER.export`), refuses a key that is not the bureau's
 * admin, sends, and checks the events and the state after. The instance comes from
 * docs/deployments/testnet.json, and a node whose instance runs another module or names another
 * admin than that record stops the run. The transaction hash is logged once it is signed and again
 * the moment the node accepts the transaction. If the send then fails, the output still carries the
 * hash: a rejection on chain is reported as such (nothing changed); any other failure says the
 * transaction may have landed, to be checked with `opentab verify tx` before running again.
 * Output is one JSON object of public values.
 *
 * Exit codes: 0 done (or a dry run that passed), 1 a check failed, 2 usage.
 */
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { formatContractAddress, parseContractAddress } from '../../packages/codec/src/index.js';
import { createTestnetGrpcClient } from '../../packages/registry/src/index.js';
import { adminKeyFile, GrpcReviewChain, keyFileAdminSender } from './review/adapters.js';
import { parseReviewArgs, USAGE } from './review/cli.js';
import { decisionTemplate } from './review/decision.js';
import { LIST_LIMIT, listDatabaseUrl, listReviews, type ReviewQueryable } from './review/list.js';
import { runReview } from './review/review.js';

const REPO = path.resolve(import.meta.dirname, '..', '..');
const EXPLORER = 'https://ccdexplorer.io/testnet/transaction';

const json = (v: unknown): string => JSON.stringify(v, (_k, x: unknown) => (typeof x === 'bigint' ? x.toString() : x), 2);

/** The indexer's database, read-only, through the indexer's own `pg` (no dependency added here). */
async function readOnlyDatabase(url: string): Promise<ReviewQueryable & { end(): Promise<void> }> {
  const pg = createRequire(path.join(REPO, 'services', 'indexer', 'package.json'))('pg') as {
    Pool: new (o: Record<string, unknown>) => { query(text: string, params?: readonly unknown[]): Promise<{ rows: unknown[] }>; end(): Promise<void> };
  };
  const pool = new pg.Pool({ connectionString: url, max: 1, options: '-c search_path=indexer -c default_transaction_read_only=on', statement_timeout: 30_000 });
  return {
    async query<T>(text: string, params?: readonly unknown[]): Promise<T[]> {
      return (await pool.query(text, params)).rows as T[];
    },
    end: () => pool.end(),
  };
}

async function main(): Promise<number> {
  const req = parseReviewArgs(process.argv.slice(2));
  if ('error' in req) {
    process.stderr.write(`${req.error}\n${USAGE}\n`);
    return 2;
  }
  if (req.command === 'list') {
    const url = listDatabaseUrl(process.env);
    if (url === null) {
      process.stderr.write('list reads the indexer database: set DATABASE_URL, or run it through `railway run --service Postgres --`\n');
      return 2;
    }
    const db = await readOnlyDatabase(url);
    try {
      const list = await listReviews(db, { all: req.all, reasons: req.reasons, nowMs: Date.now() });
      process.stdout.write(
        `${json({
          status: req.all ? 'all' : 'open',
          order: list.order,
          count: list.requests.length,
          truncated: list.truncated,
          ...(list.truncated ? { note: `only the first ${LIST_LIMIT} are listed (${list.order}); read the rest with SQL (docs/runbooks/review.md)` } : {}),
          requests: list.requests,
        })}\n`,
      );
    } finally {
      await db.end();
    }
    return 0;
  }
  const record = JSON.parse(readFileSync(path.join(REPO, 'docs', 'deployments', 'testnet.json'), 'utf8')) as {
    instance: { index: string; subindex: string };
    moduleRef: string;
    admin: string;
  };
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
    expected: { moduleRef: record.moduleRef, admin: record.admin },
    openSender: () => keyFileAdminSender(adminKeyFile(req.adminKey, process.env), chain, bureau),
    log: (msg, fields) => {
      const tx = typeof fields?.txHash === 'string' ? { explorer: `${EXPLORER}/${fields.txHash}` } : {};
      process.stderr.write(`${json({ msg, ...fields, ...tx })}\n`);
    },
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

process.exit(
  await main().catch((e: unknown) => {
    // A failure before anything is signed (a node read, a missing file): one line, no stack, exit 1.
    process.stderr.write(`${json({ ok: false, error: e instanceof Error ? e.message : String(e) })}\n`);
    return 1;
  }),
);
