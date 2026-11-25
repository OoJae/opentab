/**
 * `opentab verify tx|tab|line|settlement|receipts|demo|agents`: the verify kit. Every check is
 * re-derived from public chain data and signed bytes; the indexer (when configured) only locates
 * transactions. `verify agents` also asks the hosted Agent Registry's check-badge, and reports its
 * verdict next to the chain's.
 */
import { fromHex, TESTNET_GENESIS_HEX } from '@opentab/codec';
import { type EvidenceBundle, MAX_BUNDLE_BYTES, parseEvidenceBundle, parseReceiptLog } from '../bundle.js';
import { CliError } from '../errors.js';
import type { Report } from '../report.js';
import { HASH_RE, type VerifyContext } from '../verify/common.js';
import { verifyDemo } from '../verify/demo.js';
import { verifyLine } from '../verify/line.js';
import { verifyReceipts } from '../verify/receipts.js';
import { verifySettlement } from '../verify/settlement.js';
import { verifyTab } from '../verify/tab.js';
import { verifyTx } from '../verify/tx.js';
import type { CommandEnv, VerifyChainOptions } from './env.js';

const ID_RE = /^(0|[1-9][0-9]{0,19})$/;

function id(text: string | undefined, what: string): bigint {
  if (text === undefined || !ID_RE.test(text) || BigInt(text) >= 1n << 64n) throw new CliError('usage', `${what} must be a u64 decimal id`);
  return BigInt(text);
}

function hash(text: string | undefined, what: string): string {
  const h = text?.toLowerCase();
  if (h === undefined || !HASH_RE.test(h)) throw new CliError('usage', `${what} must be a 64-hex-digit transaction hash`);
  return h;
}

async function context(env: CommandEnv, opts: VerifyChainOptions = {}): Promise<VerifyContext> {
  const chain = await env.verifyChain(opts);
  const genesis = await chain.genesis();
  if (genesis !== TESTNET_GENESIS_HEX) throw new CliError('wrong_network', `the node is not testnet (genesis ${genesis})`);
  return { chain, bureau: env.config.bureau, anchorAccount: env.config.anchorAccount, drpAnchorAccounts: env.config.drpAnchorAccounts, genesis: fromHex(TESTNET_GENESIS_HEX, 32) };
}

/** Reads a local path or an https URL (bundles), at most MAX_BUNDLE_BYTES. */
async function load(env: CommandEnv, source: string): Promise<Uint8Array> {
  if (/^https?:\/\//.test(source)) {
    const u = new URL(source);
    if (u.protocol !== 'https:') throw new CliError('usage', 'bundle URLs must be https');
    const res = await env.io.fetch(u, { redirect: 'follow', signal: AbortSignal.timeout(20_000) });
    if (!res.ok) throw new CliError('bad_bundle', `${source}: HTTP ${res.status}`);
    const declared = Number(res.headers.get('content-length') ?? '0');
    if (declared > MAX_BUNDLE_BYTES) throw new CliError('bad_bundle', `${source} is larger than ${MAX_BUNDLE_BYTES} bytes`);
    const body = new Uint8Array(await res.arrayBuffer());
    if (body.length > MAX_BUNDLE_BYTES) throw new CliError('bad_bundle', `${source} is larger than ${MAX_BUNDLE_BYTES} bytes`);
    return body;
  }
  return env.io.readFile(source);
}

/** Locates a line's or tab's transactions through the indexer. */
async function locate(env: CommandEnv, kind: 'lines' | 'tabs', which: bigint): Promise<{ openTx: string; settlements: string[] }> {
  const indexer = env.indexer();
  if (indexer === null) throw new CliError('usage', `pass --tx <hash of the open${kind === 'lines' ? 'Line' : 'Tab'} transaction>, or set INDEXER_URL to look it up`);
  const events = await indexer.events(kind, which);
  const open = events.find((e) => e.kind === (kind === 'lines' ? 'LineOpened' : 'TabOpened'));
  if (open === undefined) throw new CliError('not_found', `the indexer has no open event for ${kind === 'lines' ? 'line' : 'tab'} ${which}`);
  return { openTx: open.txHash, settlements: events.filter((e) => e.kind === 'TabSettled').map((e) => e.txHash) };
}

export interface VerifyArgs {
  readonly sub: string | undefined;
  readonly target: string | undefined;
  readonly tx: string | undefined;
  readonly settlements: readonly string[];
  readonly bundle: string | undefined;
  readonly offline: boolean;
  readonly timeoutS: number;
}

export async function runVerify(env: CommandEnv, a: VerifyArgs): Promise<Report> {
  switch (a.sub) {
    // Arguments are checked before the node is contacted, so a malformed one is a usage error even
    // when the node is unreachable.
    case 'tx': {
      const txHash = hash(a.target, 'the transaction');
      return verifyTx(await context(env), txHash);
    }
    case 'settlement': {
      const txHash = hash(a.target, 'the settlement transaction');
      return verifySettlement(await context(env), txHash);
    }
    case 'line': {
      const lineId = id(a.target, 'the line');
      const openTx = a.tx === undefined ? (await locate(env, 'lines', lineId)).openTx : hash(a.tx, '--tx');
      return verifyLine(await context(env), lineId, openTx);
    }
    case 'tab': {
      const tabId = id(a.target, 'the tab');
      const found = a.tx === undefined ? await locate(env, 'tabs', tabId) : { openTx: hash(a.tx, '--tx'), settlements: [] };
      const settlements = a.settlements.length > 0 ? a.settlements.map((s) => hash(s, '--settlement')) : found.settlements;
      return verifyTab(await context(env), tabId, found.openTx, settlements);
    }
    case 'receipts': {
      if (a.target === undefined) throw new CliError('usage', 'verify receipts <file>');
      const log = parseReceiptLog(await load(env, a.target));
      return verifyReceipts(log, a.offline ? null : await context(env), fromHex(TESTNET_GENESIS_HEX, 32));
    }
    case 'demo': {
      // One clock for the whole command: the bundle download, the genesis check and every item.
      // Node reads retry transient errors only until the deadline, so the command ends by then.
      const startedAt = env.io.now();
      const deadlineMs = a.timeoutS * 1000;
      const bundle: EvidenceBundle = parseEvidenceBundle(await load(env, a.bundle ?? env.config.evidenceUrl));
      return verifyDemo(await context(env, { deadlineAt: startedAt + deadlineMs }), bundle, { deadlineMs, startedAt, now: () => env.io.now() });
    }
    case 'agents': {
      if (a.target !== undefined) throw new CliError('usage', 'verify agents takes no argument: it checks the agents listed in docs/deployments/testnet.json');
      // One clock for the whole command, as for `verify demo`: the node reads, the card fetches and
      // the check-badge requests, retries and waits included, all end by the deadline. The modules
      // are loaded here so the other verify commands do not load the agent list, the card fetch or
      // the check-badge client.
      const startedAt = env.io.now();
      const deadlineMs = a.timeoutS * 1000;
      const deadlineAt = startedAt + deadlineMs;
      const [{ verifyAgents }, { listedAgents }, { hostedCheckBadge }] = await Promise.all([
        import('../verify/agents.js'),
        import('../verify/agentList.js'),
        import('../verify/hostedBadge.js'),
      ]);
      const agents = listedAgents();
      const registry = await env.agentRegistry({ deadlineAt });
      const genesis = await registry.genesis();
      if (genesis !== TESTNET_GENESIS_HEX) throw new CliError('wrong_network', `the node is not testnet (genesis ${genesis})`);
      const cards = env.cardFetcher({ deadlineAt });
      return verifyAgents(
        { registry, fetchCard: (url) => cards.fetch(url), checkBadge: (tokenId) => hostedCheckBadge(env.io.fetch, tokenId, { now: () => env.io.now(), deadlineAt }) },
        agents,
        { deadlineMs, startedAt, now: () => env.io.now() },
      );
    }
    default:
      throw new CliError('usage', 'verify tx <hash> | tab <id> | line <id> | settlement <txHash> | receipts <file> | demo [--bundle <path-or-url>] | agents');
  }
}
