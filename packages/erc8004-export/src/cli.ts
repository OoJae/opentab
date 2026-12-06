/**
 * `opentab-erc8004`: the exporter's command line.
 *
 *   pnpm --filter @opentab/erc8004-export export run --seller meter --once            dry run (default)
 *   pnpm --filter @opentab/erc8004-export export run --seller meter --once --execute  sends
 *     [--buyer 1492] [--agent-id <ERC-8004 id>] [--min-cycles 3] [--window-end <ISO>]
 *     [--key-file F] [--state F] [--rpc URL] [--indexer URL] [--json]
 *
 * Without --once it runs now and then daily at 00:20 UTC. A dry run prints the feedback file and the
 * exact transaction it would send, and sends nothing; it reads the key file's public fields only.
 * Environment: ERC8004_KEY_FILE, ERC8004_STATE_FILE, ERC8004_RPC_URL, ERC8004_MIN_CYCLES,
 * INDEXER_URL, OPENTAB_KEYS_DIR.
 */
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { toHex } from '@opentab/codec';
import { IndexerClient } from '@opentab/indexer-client';
import { closeGrpcClient, createTestnetGrpcClient } from '@opentab/registry';
import { GrpcCcdReads } from './ccdGrpc.js';
import { indexerLocator } from './collect.js';
import { AGENT_TOKENS, DEFAULT_MIN_CYCLES, DEFAULT_RPC_URL, SELLER_SLUGS, type SellerSlug } from './constants.js';
import { evmKeyPath, loadEvmSigner, readEvmKeyPublic } from './evmKey.js';
import { type JobOutcome, runOnce, utcMidnight } from './job.js';
import { describeTx, eth } from './poster.js';
import { EvmReader, httpEvmRpc } from './rpc.js';
import { checkMinCycles, percent } from './standing.js';
import { FileStateStore } from './state.js';

export const DEFAULT_INDEXER_URL = 'https://index.useopentab.com';
const ID_RE = /^(0|[1-9][0-9]{0,19})$/;

export interface ExportArgs {
  readonly seller: SellerSlug;
  readonly buyer: bigint;
  readonly agentId: bigint | null;
  readonly minCycles: number;
  readonly windowEnd: string | null;
  readonly once: boolean;
  readonly execute: boolean;
  readonly keyFile: string;
  readonly stateFile: string;
  readonly rpc: string;
  readonly indexer: string;
  readonly json: boolean;
}

export class UsageError extends Error {
  override readonly name = 'UsageError';
}

export const USAGE =
  'usage: opentab-erc8004 run --seller meter|notary [--once] [--dry-run | --execute] [--buyer 1492] [--agent-id N] [--min-cycles N] [--window-end ISO] [--key-file F] [--state F] [--rpc URL] [--indexer URL] [--json]';

/** Parses the command line (pure; the environment is passed in). */
export function parseExportArgs(argv: readonly string[], env: Readonly<Record<string, string | undefined>> = {}): ExportArgs {
  const { values, positionals } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    strict: true,
    options: {
      seller: { type: 'string' },
      buyer: { type: 'string' },
      'agent-id': { type: 'string' },
      'min-cycles': { type: 'string' },
      'window-end': { type: 'string' },
      once: { type: 'boolean', default: false },
      'dry-run': { type: 'boolean', default: false },
      execute: { type: 'boolean', default: false },
      'key-file': { type: 'string' },
      state: { type: 'string' },
      rpc: { type: 'string' },
      indexer: { type: 'string' },
      json: { type: 'boolean', default: false },
    },
  });
  if (positionals.length !== 1 || positionals[0] !== 'run') throw new UsageError(USAGE);
  const seller = values.seller as SellerSlug | undefined;
  if (seller === undefined || !SELLER_SLUGS.includes(seller)) throw new UsageError(`--seller must be one of ${SELLER_SLUGS.join(', ')}`);
  if (values.execute && values['dry-run']) throw new UsageError('--dry-run and --execute exclude each other');
  const id = (v: string | undefined, what: string): bigint | null => {
    if (v === undefined) return null;
    if (!ID_RE.test(v) || BigInt(v) >= 1n << 64n) throw new UsageError(`${what} must be a decimal u64`);
    return BigInt(v);
  };
  const minText = values['min-cycles'] ?? env.ERC8004_MIN_CYCLES;
  let minCycles = DEFAULT_MIN_CYCLES;
  if (minText !== undefined) {
    if (!/^[1-9][0-9]{0,4}$/.test(minText)) throw new UsageError('--min-cycles must be a positive integer');
    try {
      minCycles = checkMinCycles(Number(minText));
    } catch (e) {
      throw new UsageError((e as Error).message);
    }
  }
  const windowEnd = values['window-end'] ?? null;
  if (windowEnd !== null && (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(windowEnd) || Number.isNaN(Date.parse(windowEnd)))) {
    throw new UsageError('--window-end must be an ISO 8601 UTC time such as 2026-12-05T00:00:00Z');
  }
  const keysDir = env.OPENTAB_KEYS_DIR ?? join(homedir(), 'opentab-keys');
  return {
    seller,
    buyer: id(values.buyer, '--buyer') ?? AGENT_TOKENS.scout,
    agentId: id(values['agent-id'], '--agent-id'),
    minCycles,
    windowEnd,
    once: values.once,
    execute: values.execute,
    keyFile: values['key-file'] ?? env.ERC8004_KEY_FILE ?? evmKeyPath(`${seller}-erc8004`, keysDir),
    stateFile: values.state ?? env.ERC8004_STATE_FILE ?? join(homedir(), '.opentab', 'erc8004', `${seller}.state.json`),
    rpc: values.rpc ?? env.ERC8004_RPC_URL ?? DEFAULT_RPC_URL,
    indexer: values.indexer ?? env.INDEXER_URL ?? DEFAULT_INDEXER_URL,
    json: values.json,
  };
}

const json = (v: unknown): string => JSON.stringify(v, (_k, x: unknown) => (typeof x === 'bigint' ? x.toString() : x instanceof Uint8Array ? `0x${toHex(x)}` : x), 2);

/** The human-readable report of one run. */
export function renderOutcome(o: JobOutcome, a: Pick<ExportArgs, 'seller' | 'buyer' | 'execute'>, poster: string): string {
  const f = o.facts;
  const lines = [`ERC-8004 export: seller ${a.seller} (${AGENT_TOKENS[a.seller]}) about buyer ${a.buyer}, poster ${poster}${a.execute ? '' : ' [dry run]'}`];
  if (f.window !== null) {
    lines.push(`  window ${new Date(Number(f.window.fromMs)).toISOString()} to ${new Date(Number(f.window.toMs)).toISOString()}, blocks ${f.window.fromHeight}..${f.window.toHeight} (${f.window.toBlock})`);
  }
  lines.push(`  ERC-8004 agent id: ${f.agentId ?? 'unknown'}`);
  if (f.consentAtWindowEnd !== null) lines.push(`  consent at the window's end: ${f.consentAtWindowEnd.ok ? 'valid' : f.consentAtWindowEnd.reasons.join('; ')}`);
  if (f.consentNow !== null) lines.push(`  consent now: ${f.consentNow.ok ? 'valid' : f.consentNow.reasons.join('; ')}`);
  if (f.sellerLink !== null) lines.push(`  seller link: ${f.sellerLink.ok ? `ok (${f.sellerLink.address})` : f.sellerLink.reasons.join('; ')}`);
  if (f.buyerLink !== null) lines.push(`  buyer link: ${f.buyerLink.ok ? `ok (${f.buyerLink.address})` : f.buyerLink.reasons.join('; ')}`);
  if (f.standing !== null) {
    const s = f.standing;
    lines.push(
      `  standing: ${s.settledCycles} settled cycles, ${s.onTimeAckedCycles} on time and acknowledged (${s.share === null ? 'n/a' : percent(s.share)}), ${s.openDefaults} open defaults, ${s.defaultsInWindow} defaults in the window, minimum ${s.minCycles} cycles (${f.eventReads} node reads)`,
    );
    for (const st of s.settlements) lines.push(`    tab ${st.tab} cycle ${st.cycle}: ${st.onTime ? 'on time' : 'late'}, ${st.acked ? 'acknowledged' : 'not acknowledged'} (${st.txHash}, block ${st.blockHeight})`);
  }
  switch (o.kind) {
    case 'refused':
      lines.push(`REFUSED (fail closed): ${o.reasons.join('; ')}`);
      break;
    case 'no-post':
      lines.push('NO POST. Silence is not a negative signal. Reasons:', ...o.reasons.map((r) => `  - ${r}`));
      break;
    case 'skip':
      lines.push(`SKIP: ${o.reason}`);
      break;
    case 'planned':
    case 'sent': {
      const fb = o.feedback;
      lines.push(`  feedback file (${fb.bytes.length} bytes, keccak256 0x${toHex(fb.hash)}):`, `    ${new TextDecoder().decode(fb.bytes)}`);
      lines.push(`  feedbackURI: data:application/json;base64,… (${fb.uri.length} characters)`);
      lines.push(`  ${o.kind === 'planned' ? 'WOULD SEND' : 'SENT'}: giveFeedback(${fb.args[0]}, ${fb.value}, 2, "paymentReliability", "month", "", <feedbackURI>, 0x${toHex(fb.hash)})`);
      lines.push(`  ${describeTx(o.tx)}`);
      if (o.kind === 'sent') lines.push(`  transaction ${o.txHash}: ${o.status}`);
      else lines.push(`  nothing sent; re-run with --execute to send (max cost ${eth(o.tx.maxCostWei)})`);
      break;
    }
  }
  return lines.join('\n');
}

/** The next 00:20 UTC after `nowMs`. */
export function nextDailyRun(nowMs: number): number {
  const day = 86_400_000;
  const at = Math.floor(nowMs / day) * day + 20 * 60_000;
  return at > nowMs ? at : at + day;
}

export async function main(argv: readonly string[]): Promise<number> {
  let args: ExportArgs;
  try {
    args = parseExportArgs(argv, process.env);
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    return 2;
  }
  const key = await readEvmKeyPublic(args.keyFile);
  const evm = new EvmReader(httpEvmRpc(args.rpc));
  const grpc = createTestnetGrpcClient({ timeoutMs: 30_000 });
  const ccd = new GrpcCcdReads(grpc);
  const locator = indexerLocator(new IndexerClient({ baseUrl: args.indexer, timeoutMs: 20_000 }));
  const state = new FileStateStore(args.stateFile);
  const runOne = async (): Promise<JobOutcome> => {
    const now = Date.now();
    const outcome = await runOnce(
      {
        sellerToken: AGENT_TOKENS[args.seller],
        buyerToken: args.buyer,
        agentId: args.agentId,
        minCycles: args.minCycles,
        windowEndMs: args.windowEnd === null ? utcMidnight(now) : BigInt(Date.parse(args.windowEnd)),
        execute: args.execute,
      },
      { evm, ccd, locator, state, poster: key.address, signer: args.execute ? () => loadEvmSigner(args.keyFile) : null, now: Date.now, log: (l) => console.error(`· ${l}`) },
    );
    console.log(args.json ? json(outcome) : renderOutcome(outcome, args, key.address));
    return outcome;
  };
  try {
    let outcome = await runOne();
    while (!args.once) {
      const wait = nextDailyRun(Date.now()) - Date.now();
      console.error(`· next run at ${new Date(Date.now() + wait).toISOString()}`);
      await new Promise((r) => setTimeout(r, wait));
      outcome = await runOne();
    }
    return outcome.kind === 'refused' ? 1 : 0;
  } finally {
    closeGrpcClient(grpc);
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  process.exit(await main(process.argv.slice(2)));
}
