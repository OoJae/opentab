/**
 * `opentab verify tx|tab|line|settlement|receipts|demo|agents|attacks`: the verify kit. Every check is
 * re-derived from public chain data and signed bytes; the indexer (when configured) only locates
 * transactions. `verify agents` also asks the hosted Agent Registry's check-badge, and reports its
 * verdict next to the chain's. `verify attacks` dry-runs requests the bureau must refuse. Every
 * subcommand ends by `--timeout` (default 60 s) plus a second.
 */
import { contractAddressEqual, fromHex, TESTNET_GENESIS_HEX } from '@opentab/codec';
import { type EvidenceBundle, MAX_BUNDLE_BYTES, parseEvidenceBundle, parseReceiptLog } from '../bundle.js';
import { allowedUrl, setVariable, TESTNET_BUREAU } from '../config.js';
import { CliError } from '../errors.js';
import type { Report } from '../report.js';
import { HASH_RE, type VerifyContext } from '../verify/common.js';
import { DEADLINE_GRACE_MS, ranOutOfTime, settleBy } from '../verify/deadline.js';
import { verifyDemo } from '../verify/demo.js';
import { TESTNET_BUREAU_HISTORY } from '../verify/expectRules.js';
import { fetchErrorText } from '../verify/httpRetry.js';
import { verifyLine } from '../verify/line.js';
import { memoizeChain } from '../verify/memo.js';
import { nodePinnedBadge } from '../verify/pinnedBadge.js';
import { NOT_CHECKED_FACT } from '../verify/pool.js';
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
  const bureau = env.config.bureau;
  const ctx: VerifyContext = {
    chain,
    bureau,
    anchorAccount: env.config.anchorAccount,
    drpAnchorAccounts: env.config.drpAnchorAccounts,
    genesis: fromHex(TESTNET_GENESIS_HEX, 32),
    // Each bureau transaction's block must run the module docs/deployments/testnet.json lists for
    // the testnet bureau at that block. Another bureau (OPENTAB_BUREAU) has no record here, and the
    // check is left out.
    ...(contractAddressEqual(bureau, TESTNET_BUREAU) ? { bureauHistory: TESTNET_BUREAU_HISTORY } : {}),
  };
  // A pinned badge's card is fetched with the command's deadline too (without one, verifyTx's own
  // check fetches it with the card fetch's 60 s budget).
  const { deadlineAt } = opts;
  if (deadlineAt === undefined) return ctx;
  const cards = env.cardFetcher({ deadlineAt });
  return { ...ctx, badges: nodePinnedBadge(chain, (uri) => cards.fetch(uri)) };
}

/**
 * A step of `verify demo` or `verify agents` before their items (the bundle download, the genesis
 * check, loading the checks), or the whole of a one-subject verify command: it ends by itself at the
 * deadline, and is abandoned {@link DEADLINE_GRACE_MS} after it if not, so the command fails then,
 * whatever the step waits on.
 */
function beforeItems<T>(p: Promise<T>, deadlineAt: number, env: CommandEnv, timeoutS: number, what: string): Promise<T> {
  return settleBy(p, deadlineAt + DEADLINE_GRACE_MS, () => env.io.now(), () => new CliError('timeout', `no result within the ${timeoutS} s limit while ${what}; run it again (or allow more time with --timeout)`));
}

/** Spans this process did not run for shorter than this are scheduling noise, not worth a note. */
const STALL_NOTE_MS = 5_000;

/**
 * The note on a run this process did not run through; `outOfTime`: something of the run ran out of
 * time (a read, a request, a step), which the pause explains. Without that, the pause is only said.
 */
function stallNote(stalledMs: number, outOfTime: boolean): string | null {
  if (stalledMs < STALL_NOTE_MS) return null;
  const note = `this process did not run for ${(stalledMs / 1000).toFixed(0)} s during the check (the machine slept, or the process was suspended)`;
  return outOfTime ? `${note}: what was in flight then ran out of time; run it again` : note;
}

/**
 * Runs a command bound to a deadline, and says so in its report (or its error) when this process did
 * not run for a while in the middle (`CliIo.watchStalls`). A laptop closed mid-run sleeps through
 * the deadline: its reads then fail as out of time after minutes, and this names the cause.
 */
async function noticingStalls(env: CommandEnv, run: () => Promise<Report>): Promise<Report> {
  const watch = env.io.watchStalls?.();
  let report: Report;
  try {
    report = await run();
  } catch (err) {
    const note = stallNote(watch?.stop() ?? 0, ranOutOfTime(err) || (err instanceof CliError && err.code === 'timeout'));
    if (note !== null && err instanceof CliError) throw new CliError(err.code, `${err.message}; ${note}`, { cause: err });
    throw err;
  }
  const note = stallNote(watch?.stop() ?? 0, report.facts[NOT_CHECKED_FACT] !== undefined);
  return note === null ? report : { ...report, facts: { ...report.facts, 'process paused': note } };
}

/** Longest bundle download, ms (cut to the time left before the command's deadline). */
const BUNDLE_TIMEOUT_MS = 20_000;

interface LoadOptions {
  /** When the download must have ended (`io.now()` clock). */
  readonly deadlineAt?: number;
  /** What to do when the download fails in transit (offline, a name that does not resolve). */
  readonly hint?: string;
}

/** Most redirects a bundle download follows. */
export const MAX_BUNDLE_REDIRECTS = 5;

const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

/** Reads `res`'s body, refusing it as soon as it passes `max` bytes (a chunked body declares no size). */
async function readCapped(res: Response, max: number, what: string): Promise<Uint8Array> {
  const reader = res.body?.getReader();
  if (reader === undefined) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > max) {
      await reader.cancel().catch(() => undefined);
      throw new CliError('bad_bundle', `${what} is larger than ${max} bytes`);
    }
    chunks.push(value);
  }
  const body = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    body.set(c, at);
    at += c.length;
  }
  return body;
}

/**
 * Whether `u` names this machine: `localhost` (and names under it), the IPv4 loopback 127.0.0.0/8,
 * 0.0.0.0, or the IPv6 loopback, unspecified or IPv4-mapped loopback address. Only the name is
 * read; nothing is resolved.
 */
export function onThisMachine(u: URL): boolean {
  // A trailing dot names the same host (`localhost.`).
  const host = u.hostname.toLowerCase().replace(/\.$/, '');
  return (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host) ||
    host === '0.0.0.0' ||
    host === '[::1]' ||
    host === '[::]' ||
    /^\[::ffff:(7f[0-9a-f]{2}:[0-9a-f]{1,4}|127\.\d{1,3}\.\d{1,3}\.\d{1,3}|0:0)\]$/.test(host)
  );
}

/**
 * Whether a bundle download at `from` may follow a redirect to `to`. From https: only to https, and
 * not to this machine ({@link onThisMachine}) unless `from` is on it too, so a remote server cannot
 * point the CLI at a local service. From local http: by the rule of the first URL
 * ({@link allowedUrl}).
 */
export function redirectAllowed(from: URL, to: URL): boolean {
  if (from.protocol === 'https:') return to.protocol === 'https:' && (!onThisMachine(to) || onThisMachine(from));
  return allowedUrl(to);
}

/**
 * Reads a local path or a URL (bundles), at most MAX_BUNDLE_BYTES. A URL follows the rule of every
 * URL the CLI is given ({@link allowedUrl}: https, or http to this machine), so a bundle URL from the
 * environment that passed the configuration check is also fetched. Redirects are followed by hand,
 * at most {@link MAX_BUNDLE_REDIRECTS}, and every hop is checked ({@link redirectAllowed}): an https
 * URL may redirect only to https, and not to this machine unless it is there itself; a local http
 * URL by the same rule as the first. The body is read as it streams and refused once it passes the
 * limit, whatever size it declared.
 */
async function load(env: CommandEnv, source: string, opts: LoadOptions = {}): Promise<Uint8Array> {
  if (/^https?:\/\//.test(source)) {
    let u = new URL(source);
    if (!allowedUrl(u)) throw new CliError('usage', 'bundle URLs must be https (http only for localhost)');
    const timeoutMs = Math.max(1, Math.min(BUNDLE_TIMEOUT_MS, (opts.deadlineAt ?? Number.POSITIVE_INFINITY) - env.io.now()));
    // One signal for every hop and the body: the download as a whole has `timeoutMs`.
    const signal = AbortSignal.timeout(timeoutMs);
    try {
      for (let hops = 0; ; hops++) {
        const res = await env.io.fetch(u, { redirect: 'manual', signal });
        if (REDIRECT_STATUSES.has(res.status)) {
          await res.body?.cancel().catch(() => undefined);
          const location = res.headers.get('location');
          if (location === null) throw new CliError('bad_bundle', `${u.href}: HTTP ${res.status} without a Location`);
          if (hops >= MAX_BUNDLE_REDIRECTS) throw new CliError('bad_bundle', `${source}: more than ${MAX_BUNDLE_REDIRECTS} redirects`);
          let next: URL;
          try {
            next = new URL(location, u);
          } catch {
            throw new CliError('bad_bundle', `${u.href}: redirects to ${location}, which is not a URL`);
          }
          if (!redirectAllowed(u, next)) {
            throw new CliError('bad_bundle', `${u.href} redirects to ${next.href}: a bundle download stays on https, and reaches this machine only from it`);
          }
          u = next;
          continue;
        }
        if (!res.ok) throw new CliError('bad_bundle', `${source}: HTTP ${res.status}`);
        const declared = Number(res.headers.get('content-length') ?? '0');
        if (declared > MAX_BUNDLE_BYTES) {
          await res.body?.cancel().catch(() => undefined);
          throw new CliError('bad_bundle', `${source} is larger than ${MAX_BUNDLE_BYTES} bytes`);
        }
        return await readCapped(res, MAX_BUNDLE_BYTES, source);
      }
    } catch (err) {
      if (err instanceof CliError) throw err;
      // Node's fetch says only `fetch failed`; the cause (getaddrinfo ENOTFOUND …) is what helps.
      throw new CliError('bundle_unavailable', `cannot download ${source}: ${fetchErrorText(err, timeoutMs)}; ${opts.hint ?? 'check the network connection and the URL'}`, { cause: err });
    }
  }
  return env.io.readFile(source);
}

/** Locates a line's or tab's transactions through the indexer, asking it by `deadlineAt`. */
async function locate(env: CommandEnv, kind: 'lines' | 'tabs', which: bigint, deadlineAt: number): Promise<{ openTx: string; settlements: string[] }> {
  const indexer = env.indexer();
  if (indexer === null) throw new CliError('usage', `pass --tx <hash of the open${kind === 'lines' ? 'Line' : 'Tab'} transaction>, or ${setVariable(env.io.env, 'OPENTAB_INDEXER_URL')} to look it up`);
  const events = await indexer.events(kind, which, { timeoutMs: Math.max(1, deadlineAt - env.io.now()) });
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
  /** `verify agents --token <id>`: that one agent instead of OpenTab's list. */
  readonly token?: string | undefined;
  /** `verify erc8004 --rpc <url>`: the Base Sepolia JSON-RPC. */
  readonly rpc?: string | undefined;
}

/**
 * A verify command of one subject (tx, settlement, line, tab, receipts) within `--timeout` from now,
 * as `verify demo` is: every node read, the indexer lookup and a download end by the deadline, and
 * the command is abandoned {@link DEADLINE_GRACE_MS} after it, whatever it waits on.
 */
function bounded(env: CommandEnv, timeoutS: number, what: string, run: (deadlineAt: number) => Promise<Report>): Promise<Report> {
  const deadlineAt = env.io.now() + timeoutS * 1000;
  return noticingStalls(env, () => beforeItems(run(deadlineAt), deadlineAt, env, timeoutS, what));
}

/** The Base Sepolia JSON-RPC `verify erc8004` reads without --rpc. */
export const DEFAULT_BASE_RPC = 'https://sepolia.base.org';

export async function runVerify(env: CommandEnv, a: VerifyArgs): Promise<Report> {
  switch (a.sub) {
    // Arguments are checked before the node is contacted, so a malformed one is a usage error even
    // when the node is unreachable.
    case 'tx': {
      const txHash = hash(a.target, 'the transaction');
      return bounded(env, a.timeoutS, 'checking the transaction', async (deadlineAt) => verifyTx(await context(env, { deadlineAt }), txHash));
    }
    case 'settlement': {
      const txHash = hash(a.target, 'the settlement transaction');
      return bounded(env, a.timeoutS, 'checking the settlement', async (deadlineAt) => verifySettlement(await context(env, { deadlineAt }), txHash));
    }
    case 'line': {
      const lineId = id(a.target, 'the line');
      const given = a.tx === undefined ? null : hash(a.tx, '--tx');
      return bounded(env, a.timeoutS, 'checking the line', async (deadlineAt) => {
        const openTx = given ?? (await locate(env, 'lines', lineId, deadlineAt)).openTx;
        return verifyLine(await context(env, { deadlineAt }), lineId, openTx);
      });
    }
    case 'tab': {
      const tabId = id(a.target, 'the tab');
      const given = a.tx === undefined ? null : hash(a.tx, '--tx');
      const listed = a.settlements.map((s) => hash(s, '--settlement'));
      return bounded(env, a.timeoutS, 'checking the tab', async (deadlineAt) => {
        const found = given === null ? await locate(env, 'tabs', tabId, deadlineAt) : { openTx: given, settlements: [] };
        return verifyTab(await context(env, { deadlineAt }), tabId, found.openTx, listed.length > 0 ? listed : found.settlements);
      });
    }
    case 'receipts': {
      const target = a.target;
      if (target === undefined) throw new CliError('usage', 'verify receipts <file>');
      return bounded(env, a.timeoutS, 'checking the receipt log', async (deadlineAt) => {
        const log = parseReceiptLog(await load(env, target, { deadlineAt }));
        return verifyReceipts(log, a.offline ? null : await context(env, { deadlineAt }), fromHex(TESTNET_GENESIS_HEX, 32));
      });
    }
    case 'demo': {
      // One clock for the whole command: the bundle download, the genesis check and every item.
      // Each read, fetch and wait ends by the deadline, and anything still pending a second after
      // it is abandoned (beforeItems, runPool), so the command ends by then.
      const startedAt = env.io.now();
      const deadlineMs = a.timeoutS * 1000;
      const deadlineAt = startedAt + deadlineMs;
      const hint = a.bundle === undefined ? 'check the network connection, or pass --bundle <path-or-url>' : 'check the network connection and the URL';
      return noticingStalls(env, async () => {
        const bytes = await beforeItems(load(env, a.bundle ?? env.config.evidenceUrl, { deadlineAt, hint }), deadlineAt, env, a.timeoutS, 'downloading the evidence bundle');
        const bundle: EvidenceBundle = parseEvidenceBundle(bytes);
        const ctx = await beforeItems(context(env, { deadlineAt }), deadlineAt, env, a.timeoutS, 'checking that the node is testnet');
        return verifyDemo(ctx, bundle, { deadlineMs, startedAt, now: () => env.io.now() });
      });
    }
    case 'agents': {
      if (a.target !== undefined) throw new CliError('usage', 'verify agents takes no argument: it checks the agents listed in docs/deployments/testnet.json, or the one --token <id> names');
      const token = a.token === undefined ? null : id(a.token, '--token');
      // One clock for the whole command, as for `verify demo`: the node reads, the card fetches and
      // the check-badge requests, retries and waits included, all end by the deadline. The modules
      // are loaded here so the other verify commands do not load the agent list, the card fetch or
      // the check-badge client.
      const startedAt = env.io.now();
      const deadlineMs = a.timeoutS * 1000;
      const deadlineAt = startedAt + deadlineMs;
      const step = <T>(p: Promise<T>, what: string): Promise<T> => beforeItems(p, deadlineAt, env, a.timeoutS, what);
      return noticingStalls(env, async () => {
        const [{ verifyAgents }, { listedAgents, unlistedAgent }, { hostedCheckBadge }] = await step(
          Promise.all([import('../verify/agents.js'), import('../verify/agentList.js'), import('../verify/hostedBadge.js')]),
          'loading the checks',
        );
        // Any team's agent gets the same checks as OpenTab's own: --token names it.
        const agents = token === null ? listedAgents() : [unlistedAgent(token)];
        const registry = await step(env.agentRegistry({ deadlineAt }), 'connecting to the node');
        const genesis = await step(registry.genesis(), 'checking that the node is testnet');
        if (genesis !== TESTNET_GENESIS_HEX) throw new CliError('wrong_network', `the node is not testnet (genesis ${genesis})`);
        const cards = env.cardFetcher({ deadlineAt });
        return verifyAgents(
          { registry, fetchCard: (url) => cards.fetch(url), checkBadge: (tokenId) => hostedCheckBadge(env.io.fetch, tokenId, { now: () => env.io.now(), deadlineAt }) },
          agents,
          { deadlineMs, startedAt, now: () => env.io.now(), ...(token === null ? {} : { title: `agent ${token} on testnet` }) },
        );
      });
    }
    case 'attacks': {
      if (a.target !== undefined) throw new CliError('usage', 'verify attacks takes no argument');
      // The cases replay transactions of the testnet bureau and read its state at their blocks.
      if (!contractAddressEqual(env.config.bureau, TESTNET_BUREAU)) {
        throw new CliError('usage', `verify attacks runs against the testnet bureau <${TESTNET_BUREAU.index},${TESTNET_BUREAU.subindex}> only: its cases replay that bureau's own transactions (OPENTAB_BUREAU names another)`);
      }
      const dryRunner = env.bureauDryRun?.bind(env);
      if (dryRunner === undefined) throw new CliError('usage', 'verify attacks is not available in this environment');
      // One clock for the whole command, as for `verify demo`: the genesis check, every read of the
      // blocks' facts and every dry run, retries and waits included, end by the deadline.
      const startedAt = env.io.now();
      const deadlineMs = a.timeoutS * 1000;
      const deadlineAt = startedAt + deadlineMs;
      const step = <T>(p: Promise<T>, what: string): Promise<T> => beforeItems(p, deadlineAt, env, a.timeoutS, what);
      return noticingStalls(env, async () => {
        const { attackGroups, verifyAttacks } = await step(import('../verify/attacks.js'), 'loading the checks');
        const [chain, dryRun] = await step(Promise.all([env.verifyChain({ deadlineAt }), dryRunner({ deadlineAt })]), 'connecting to the node');
        const genesis = await step(chain.genesis(), 'checking that the node is testnet');
        if (genesis !== TESTNET_GENESIS_HEX) throw new CliError('wrong_network', `the node is not testnet (genesis ${genesis})`);
        // Each transaction and each view at a named block is read once per run (memo.ts).
        return verifyAttacks(attackGroups({ chain: memoizeChain(chain), dryRun, bureau: env.config.bureau }), dryRun, {
          deadlineMs,
          startedAt,
          now: () => env.io.now(),
          retries: () => (chain.retries?.() ?? 0) + (dryRun.retries?.() ?? 0),
        });
      });
    }
    case 'erc8004': {
      const txHash = a.target?.toLowerCase();
      if (txHash === undefined || !/^0x[0-9a-f]{64}$/.test(txHash)) throw new CliError('usage', 'verify erc8004 <0x-prefixed Base Sepolia transaction hash> [--rpc <url>]');
      const rpc = a.rpc ?? DEFAULT_BASE_RPC;
      let u: URL;
      try {
        u = new URL(rpc);
      } catch {
        throw new CliError('usage', '--rpc must be a URL');
      }
      if (!allowedUrl(u)) throw new CliError('usage', '--rpc must be https (http only for localhost)');
      if (env.erc8004 === undefined) throw new CliError('usage', 'verify erc8004 is not available in this environment');
      const deps = await env.erc8004({ rpc });
      const genesis = await deps.ccd.genesis();
      if (genesis !== TESTNET_GENESIS_HEX) throw new CliError('wrong_network', `the node is not testnet (genesis ${genesis})`);
      const { verifyErc8004 } = await import('../verify/erc8004.js');
      return verifyErc8004(deps, txHash);
    }
    default:
      throw new CliError('usage', 'verify tx <hash> | tab <id> | line <id> | settlement <txHash> | receipts <file> | demo [--bundle <path-or-url>] | agents [--token <id>] | attacks | erc8004 <0x tx hash> [--rpc <url>]');
  }
}
