/**
 * The buyer's proxy over the real world (`opentab-mcp`, see bin.ts): the seller's MCP endpoint over
 * Streamable HTTP, the testnet node (TLS gRPC), keyd for the line's session key, the buyer wallet's
 * key export (it sends openTab and settleTab) and the facilitator that sponsors them. The wiring is
 * Scout's (`agents/scout/src/wiring.ts`): the same client, the same handshake checks of the seller.
 *
 * Logs go to stderr as JSON lines: stdout carries the MCP stream.
 */
import { homedir } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { AAuthAgent, aauthFetch, isServerIdentifier } from '@opentab/aauth';
import { GrpcClientChain, HttpFacilitator, OpenTabClient } from '@opentab/client';
import { caip2FromGenesis, type ContractAddress, parseContractAddress, SESSION_KEY_NAMESPACE, testnetGenesis } from '@opentab/codec';
import { registryAdapters } from '@opentab/handshake';
import { KeydClient, type KeydClientOptions, KeyFileAccountSigner } from '@opentab/keyd';
import { createTestnetGrpcClient } from '@opentab/registry';
import { createBuyerProxy, type ProxyLog, type SellerConnection, SellerLink, toolCallFetch } from './buyer.js';
import { DEFAULT_HOLD_LEASE_MS, FileTabRecords, type LineTab, type OpenTerms, processAlive, TabKeeper, type TabRecordRow } from './tabs.js';
import { MCP_PATH } from './wire.js';

/** The name the proxy gives itself over MCP, to the host and to the seller. */
export const PROXY_NAME = 'opentab-mcp';

/**
 * The version the proxy announces when its runner names none. The runner names its own: bin.ts
 * this package's (package.json), the CLI's `opentab mcp` the CLI's release. This module reads no
 * manifest, so a bundle of it carries none.
 */
export const DEFAULT_PROXY_VERSION = '0.0.0';

/**
 * keyd's per-request timeout for the proxy, ms, as keyd's own default. keyd's worst case is about
 * 45 s when a tab's first voucher waits for the tab's terms, and about 55 s when a refusal over the
 * on-chain bound is read again; keyd goes on with a request its client gave up on, so a shorter wait
 * leaves the lane's next voucher refused `seq_not_next`.
 */
export const KEYD_TIMEOUT_MS = 60_000;

/** A cycle with something unsettled is warned about once when it ends within this long (or two settlement ticks). */
export const NEAR_CYCLE_END_MS = 15 * 60_000;

export const PROXY_USAGE = `usage: opentab-mcp --seller <https origin> [options]   (or: opentab mcp --seller …)
       opentab-mcp tab list [--state <file>] [--seller <origin>] [--buyer-token <id>] [--line <id>] [--json]

A local MCP server (stdio) that lists the seller's paid tools and pays each call from your
ccd-tab/v1 tab. Options (each also read from the environment variable in brackets):

  --seller <url>          the seller's public origin, e.g. https://meter.useopentab.com
  --mcp-url <url>         its MCP endpoint (default <seller>/mcp)
  --buyer-token <id>      your agent's CIS-8004 token                        [OPENTAB_BUYER_TOKEN]
  --line <id>             your credit line                                    [OPENTAB_LINE_ID]
  --key <name>            keyd's buyer key of that line (default buyer)        [OPENTAB_KEYD_BUYER_KEY or KEYD_BUYER_KEY]
  --wallet-key <file>     your agent wallet's key export (sends openTab and settleTab) [OPENTAB_WALLET_KEY_FILE]
  --facilitator <url>     the facilitator that sponsors them                   [OPENTAB_FACILITATOR_URL or FACILITATOR_URL]
  --tab <id>              pay with this open tab (else a recorded one, or a new one)
  --open-limit <microCCD> open a tab with this limit on the first paid call when no held or idle tab may pay
  --cycle-ms <ms>         its cycle (default 86400000)   --lanes <n>  its lanes (default 4)
  --max-price <microCCD>  the most one call may cost (default 3000000)
  --settle-every <s>      how often finished cycles are settled (default 60)
  --settle-on-exit        also settle the current cycle when the host stops the proxy (the tab
                          then takes no calls until that cycle ends)
  --no-seller-checks      skip the seller's badge and card checks before a handshake
  --state <file>          tab records (default ~/.opentab/mcp/tabs.json)
  --aauth-provider <url>  present an AAuth agent token from this provider on every request to the
                          seller (keyd signs them when its KEYD_AAUTH_AUTHORITIES names the
                          provider's and the seller's hosts; without a token requests go out as
                          before)                                              [OPENTAB_AAUTH_PROVIDER]

Every tab the proxy opens or attaches is recorded in --state under the seller, your agent and your
line. At start, on every settlement tick and at exit it settles the finished cycles of every
recorded tab that no other running proxy holds; a tab that owes nothing is released for any proxy
to pay with. At exit it logs each tab with an amount still unsettled, its deadline and the command
that settles it. \`tab list\` prints the records.

Environment: OPENTAB_KEYD_SOCKET (or KEYD_SOCKET), OPENTAB_GRPC_HOST, OPENTAB_GRPC_PORT, OPENTAB_BUREAU.
A seller on http://localhost or http://127.0.0.1 is dialled as a local one (private hosts allowed).
`;

export interface ProxyConfig {
  readonly origin: string;
  readonly mcpUrl: string;
  readonly buyerToken: bigint;
  readonly lineId: bigint;
  readonly keyName: string;
  readonly walletKeyFile: string;
  readonly facilitatorUrl: string;
  readonly keydSocket: string;
  readonly grpc: { readonly host: string; readonly port: number };
  readonly bureau: ContractAddress;
  readonly tabId: bigint | null;
  readonly open: OpenTerms | null;
  readonly maxPricePerCall: bigint;
  readonly settleEveryMs: number;
  readonly settleOnExit: boolean;
  readonly sellerChecks: boolean;
  readonly stateFile: string;
  /** The AAuth agent provider whose token the proxy presents to the seller (`--aauth-provider`); null: off. */
  readonly aauthProvider: string | null;
}

export class UsageError extends Error {
  override readonly name = 'UsageError';
}

const U64_RE = /^(0|[1-9][0-9]{0,19})$/;
const DEFAULT_GRPC_HOST = 'grpc.testnet.concordium.com';
const DEFAULT_GRPC_PORT = 20000;
const DEFAULT_BUREAU = '13064,0';

function u64(value: string | undefined, what: string): bigint {
  if (value === undefined || !U64_RE.test(value) || BigInt(value) >= 1n << 64n) throw new UsageError(`${what} must be a u64 decimal`);
  return BigInt(value);
}

/** https, or http on this machine (a seller run locally). */
function serviceUrl(value: string | undefined, what: string): string {
  if (value === undefined || value === '') throw new UsageError(`${what} is required`);
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    throw new UsageError(`${what} is not a URL`);
  }
  if (u.protocol !== 'https:' && !isLocalOrigin(value)) throw new UsageError(`${what} must be https (http only for localhost)`);
  return value.replace(/\/+$/, '');
}

/** Whether `url` is http on localhost or 127.0.0.1: the local seller a person may name for testing. */
export function isLocalOrigin(url: string): boolean {
  const u = new URL(url);
  return u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1');
}

/** The default `--state` file under the HOME given here. */
function defaultStateFile(env: Readonly<Record<string, string | undefined>>): string {
  return path.join(env.HOME ?? homedir(), '.opentab', 'mcp', 'tabs.json');
}

/** Reads the proxy's options and environment. Throws {@link UsageError}. */
export function proxyConfig(argv: readonly string[], env: Readonly<Record<string, string | undefined>>): ProxyConfig {
  const { values } = parseArgs({
    args: [...argv],
    strict: true,
    allowPositionals: false,
    options: {
      seller: { type: 'string' },
      'mcp-url': { type: 'string' },
      'buyer-token': { type: 'string' },
      line: { type: 'string' },
      key: { type: 'string' },
      'wallet-key': { type: 'string' },
      facilitator: { type: 'string' },
      tab: { type: 'string' },
      'open-limit': { type: 'string' },
      'cycle-ms': { type: 'string' },
      lanes: { type: 'string' },
      'max-price': { type: 'string' },
      'settle-every': { type: 'string' },
      'settle-on-exit': { type: 'boolean', default: false },
      'no-seller-checks': { type: 'boolean', default: false },
      state: { type: 'string' },
      'aauth-provider': { type: 'string' },
    },
  });
  const origin = new URL(serviceUrl(values.seller, '--seller')).origin;
  const mcpUrl = serviceUrl(values['mcp-url'] ?? `${origin}${MCP_PATH}`, '--mcp-url');
  const lanes = Number(values.lanes ?? '4');
  if (!Number.isInteger(lanes) || lanes < 1 || lanes > 16) throw new UsageError('--lanes must be 1..16');
  const settleEvery = Number(values['settle-every'] ?? '60');
  if (!Number.isFinite(settleEvery) || settleEvery < 5 || settleEvery > 86_400) throw new UsageError('--settle-every must be 5..86400 seconds');
  const port = Number(env.OPENTAB_GRPC_PORT ?? String(DEFAULT_GRPC_PORT));
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new UsageError('OPENTAB_GRPC_PORT must be a port number');
  let bureau: ContractAddress;
  try {
    bureau = parseContractAddress(env.OPENTAB_BUREAU ?? DEFAULT_BUREAU);
  } catch {
    throw new UsageError('OPENTAB_BUREAU must be `index,subindex`');
  }
  const wallet = values['wallet-key'] ?? env.OPENTAB_WALLET_KEY_FILE;
  if (wallet === undefined || wallet === '') throw new UsageError('--wallet-key (or OPENTAB_WALLET_KEY_FILE) is required');
  const keyName = values.key ?? env.OPENTAB_KEYD_BUYER_KEY ?? env.KEYD_BUYER_KEY ?? 'buyer';
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(keyName)) throw new UsageError('--key is not a keyd key name');
  const aauthProvider = values['aauth-provider'] ?? env.OPENTAB_AAUTH_PROVIDER ?? '';
  if (aauthProvider !== '' && !isServerIdentifier(aauthProvider)) throw new UsageError('--aauth-provider must be an https issuer identifier (no path, no trailing slash)');
  return {
    origin,
    mcpUrl,
    buyerToken: u64(values['buyer-token'] ?? env.OPENTAB_BUYER_TOKEN, '--buyer-token'),
    lineId: u64(values.line ?? env.OPENTAB_LINE_ID, '--line'),
    keyName,
    walletKeyFile: wallet,
    facilitatorUrl: serviceUrl(values.facilitator ?? env.OPENTAB_FACILITATOR_URL ?? env.FACILITATOR_URL, '--facilitator (or OPENTAB_FACILITATOR_URL)'),
    // keyd's own default, under the HOME given here (as the CLI reads it).
    keydSocket: env.OPENTAB_KEYD_SOCKET ?? env.KEYD_SOCKET ?? path.join(env.HOME ?? homedir(), '.opentab', 'run', 'keyd.sock'),
    grpc: { host: env.OPENTAB_GRPC_HOST ?? DEFAULT_GRPC_HOST, port },
    bureau,
    tabId: values.tab === undefined ? null : u64(values.tab, '--tab'),
    open:
      values['open-limit'] === undefined
        ? null
        : { limit: u64(values['open-limit'], '--open-limit'), cycleMs: u64(values['cycle-ms'] ?? '86400000', '--cycle-ms'), maxLanes: lanes },
    maxPricePerCall: u64(values['max-price'] ?? '3000000', '--max-price'),
    settleEveryMs: Math.round(settleEvery * 1000),
    settleOnExit: values['settle-on-exit'],
    sellerChecks: !values['no-seller-checks'],
    stateFile: values.state ?? defaultStateFile(env),
    aauthProvider: aauthProvider === '' ? null : aauthProvider,
  };
}

/** keyd's client options for the proxy: its socket, and a timeout above keyd's worst case ({@link KEYD_TIMEOUT_MS}). */
export function keydOptions(config: Pick<ProxyConfig, 'keydSocket'>): KeydClientOptions {
  return { socketPath: config.keydSocket, timeoutMs: KEYD_TIMEOUT_MS };
}

/** `s` as one shell word. */
function shellWord(s: string): string {
  return /^[A-Za-z0-9_./:,=@%+-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * The command that settles tab `tabId` by hand (`opentab tab settle`) with the seller, keys,
 * facilitator, node and bureau this proxy runs with. `previous` settles the finished cycles (run it
 * after the cycle ends, before its grace period does); `current` settles everything receipted now,
 * after which the tab takes no calls until the cycle ends. The facilitator and keyd's socket are
 * set under both names the CLI has read: `OPENTAB_FACILITATOR_URL` and `OPENTAB_KEYD_SOCKET` (from
 * 0.1.4 on, which reads only those) and `FACILITATOR_URL` and `KEYD_SOCKET` (0.1.3).
 */
export function settleCommand(
  config: Pick<ProxyConfig, 'origin' | 'walletKeyFile' | 'keyName' | 'facilitatorUrl' | 'keydSocket' | 'maxPricePerCall' | 'grpc' | 'bureau'>,
  tabId: bigint,
  through: 'previous' | 'current',
): string {
  const facilitator = shellWord(config.facilitatorUrl);
  const socket = shellWord(config.keydSocket);
  const env = [`OPENTAB_FACILITATOR_URL=${facilitator}`, `FACILITATOR_URL=${facilitator}`, `OPENTAB_KEYD_SOCKET=${socket}`, `KEYD_SOCKET=${socket}`];
  if (config.grpc.host !== DEFAULT_GRPC_HOST) env.push(`OPENTAB_GRPC_HOST=${shellWord(config.grpc.host)}`);
  if (config.grpc.port !== DEFAULT_GRPC_PORT) env.push(`OPENTAB_GRPC_PORT=${config.grpc.port}`);
  const bureau = `${config.bureau.index},${config.bureau.subindex}`;
  if (bureau !== DEFAULT_BUREAU) env.push(`OPENTAB_BUREAU=${bureau}`);
  return [
    ...env,
    'opentab tab settle',
    tabId.toString(),
    `--url ${shellWord(config.origin)}`,
    `--wallet-key ${shellWord(config.walletKeyFile)}`,
    `--key ${shellWord(config.keyName)}`,
    `--max-price ${config.maxPricePerCall}`,
    `--through ${through}`,
  ].join(' ');
}

/** One JSON line per event on stderr. */
export const stderrLog: ProxyLog = (level, msg, fields = {}) => {
  process.stderr.write(`${JSON.stringify({ level, msg, time: new Date().toISOString(), ...fields })}\n`);
};

export interface RunningProxy {
  /** Resolves when the host closes the MCP connection. */
  readonly closed: Promise<void>;
  /**
   * Resolves once the start-time work, run while the host is already served, is over (whatever its
   * outcome): the recorded tabs attached and settled, then a first connect to the seller's MCP endpoint.
   */
  readonly ready: Promise<void>;
  /** Settles what the options say, logs what is still due, releases the tabs and every connection. */
  close(): Promise<void>;
}

/**
 * `opentab-mcp` and `opentab mcp`: reads the options, serves the proxy over stdio until the host
 * ends the session, then settles and closes; `tab list` prints the tab records. Resolves with the
 * exit code (2 for a usage error). `version` is what the proxy announces over MCP: the runner's own.
 */
export async function serveStdio(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  log: ProxyLog = stderrLog,
  err: (text: string) => void = (text) => void process.stderr.write(text),
  version: string = DEFAULT_PROXY_VERSION,
  out: (text: string) => void = (text) => void process.stdout.write(text),
): Promise<number> {
  if (argv.includes('--help')) {
    err(PROXY_USAGE);
    return 0;
  }
  if (argv[0] === 'tab') return tabCommand(argv.slice(1), env, out, err);
  let config: ProxyConfig;
  try {
    config = proxyConfig(argv, env);
  } catch (e) {
    if (!(e instanceof UsageError) && !(e instanceof TypeError)) throw e;
    // parseArgs reports unknown or malformed options as TypeErrors.
    err(`${e.message}\n\n${PROXY_USAGE}`);
    return 2;
  }
  const { StdioServerTransport } = await import('@modelcontextprotocol/sdk/server/stdio.js');
  const proxy = await runProxy(config, new StdioServerTransport(), log, { version });
  // The host ends the session by closing stdin, closing the connection, or a signal.
  await Promise.race([
    proxy.closed,
    new Promise<void>((resolve) => process.stdin.once('end', () => resolve())),
    new Promise<void>((resolve) => process.once('SIGTERM', () => resolve())),
    new Promise<void>((resolve) => process.once('SIGINT', () => resolve())),
  ]);
  await proxy.close();
  return 0;
}

/**
 * `tab list`: the tab records of `--state` (all, or those of the seller, buyer agent and line
 * named), which proxy holds each, the opens not yet recorded, and how to settle a tab by hand. It
 * reads only the file. Resolves with the exit code.
 */
export async function tabCommand(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  out: (text: string) => void,
  err: (text: string) => void,
  alive: (pid: number) => boolean = processAlive,
): Promise<number> {
  let file: string;
  let match: (r: { origin: string; buyerToken: bigint | null; lineId: bigint | null }) => boolean;
  let json: boolean;
  try {
    const { values, positionals } = parseArgs({
      args: [...argv],
      strict: true,
      allowPositionals: true,
      options: { state: { type: 'string' }, seller: { type: 'string' }, 'buyer-token': { type: 'string' }, line: { type: 'string' }, json: { type: 'boolean', default: false } },
    });
    if (positionals.length !== 1 || positionals[0] !== 'list') throw new UsageError('tab list is the only tab command');
    file = values.state ?? defaultStateFile(env);
    const origin = values.seller === undefined ? null : new URL(serviceUrl(values.seller, '--seller')).origin;
    const buyer = values['buyer-token'] === undefined ? null : u64(values['buyer-token'], '--buyer-token');
    const line = values.line === undefined ? null : u64(values.line, '--line');
    // An unclaimed record (version-1 file) may be any buyer's and line's.
    match = (r) => (origin === null || r.origin === origin) && (buyer === null || r.buyerToken === null || r.buyerToken === buyer) && (line === null || r.lineId === null || r.lineId === line);
    json = values.json;
  } catch (e) {
    if (!(e instanceof UsageError) && !(e instanceof TypeError)) throw e;
    err(`${e.message}\n\n${PROXY_USAGE}`);
    return 2;
  }
  let rows: Awaited<ReturnType<FileTabRecords['all']>>;
  try {
    rows = await new FileTabRecords(file).all();
  } catch (e) {
    err(`${e instanceof Error ? e.message : String(e)}\n`);
    return 1;
  }
  const tabs = rows.tabs.filter(match);
  const opening = rows.opening.filter(match);
  // A hold is a lease (tabs.ts): its proxy counts as running only while the process runs and the
  // hold was renewed within the default lease; a stale hold is taken over by the next proxy.
  const now = Date.now();
  const holderOf = (t: TabRecordRow): { pid: number; running: boolean; renewedAt: string | null } | null =>
    t.holder === null
      ? null
      : {
          pid: t.holder,
          running: t.heartbeat !== undefined && now - t.heartbeat < DEFAULT_HOLD_LEASE_MS && alive(t.holder),
          renewedAt: t.heartbeat === undefined ? null : new Date(t.heartbeat).toISOString(),
        };
  if (json) {
    const s = (v: bigint | null): string | null => (v === null ? null : v.toString());
    out(
      `${JSON.stringify(
        {
          file,
          tabs: tabs.map((t) => ({
            origin: t.origin,
            buyerToken: s(t.buyerToken),
            lineId: s(t.lineId),
            tabId: t.tabId.toString(),
            sellerToken: t.sellerToken.toString(),
            holder: holderOf(t),
            ...(t.idle === true ? { idle: true } : {}),
          })),
          opening: opening.map((p) => ({ origin: p.origin, buyerToken: p.buyerToken.toString(), lineId: p.lineId.toString(), sellerToken: p.sellerToken.toString(), since: new Date(p.since).toISOString(), pid: p.pid, running: alive(p.pid) })),
        },
        null,
        2,
      )}\n`,
    );
    return 0;
  }
  if (tabs.length === 0 && opening.length === 0) {
    out(`no tab records in ${file}\n`);
    return 0;
  }
  const lines = [`tab records in ${file}:`];
  const whose = (t: TabRecordRow): string => (t.buyerToken === null ? 'unclaimed (an older record: the first proxy of its line claims it)' : `buyer ${t.buyerToken}  line ${t.lineId}`);
  for (const t of tabs) {
    const h = holderOf(t);
    const renewed = h?.renewedAt === null || h === null ? '' : ` (hold renewed ${h.renewedAt})`;
    const held =
      h === null
        ? t.idle === true
          ? 'not held, idle (it owed nothing when released)'
          : 'not held'
        : h.running
          ? `held by running proxy ${h.pid}${renewed}`
          : `held by proxy ${h.pid}, which stopped or no longer renews its hold${renewed}: the next proxy takes it over`;
    lines.push(`  tab ${t.tabId}  ${t.origin}  ${whose(t)}  seller ${t.sellerToken}  ${held}`);
  }
  for (const p of opening) {
    lines.push(
      `  an openTab with seller ${p.sellerToken} at ${p.origin} (buyer ${p.buyerToken}, line ${p.lineId}) started ${new Date(p.since).toISOString()} by proxy ${p.pid}${alive(p.pid) ? ', running' : ', which stopped'}, and no tab is recorded for it yet: the next proxy for that seller, buyer and line looks for it among the line's open tabs`,
    );
  }
  lines.push(
    '',
    'A proxy for a seller, buyer and line settles every tab recorded for them that no other running proxy',
    'holds and that may still owe, at start and while it runs ("idle" tabs owe nothing). Without one, check',
    'a tab with `opentab tab status <tab id>` and settle it after its cycle ends, before its grace period does',
    '(the CLI 0.1.3 reads FACILITATOR_URL and KEYD_SOCKET, later releases the OPENTAB_ names; set both):',
    '  OPENTAB_FACILITATOR_URL=<facilitator> FACILITATOR_URL=<facilitator> opentab tab settle <tab id> --url <seller origin> --wallet-key <export> --key <keyd buyer key> --through previous',
  );
  out(`${lines.join('\n')}\n`);
  return 0;
}

/** What {@link startProxy} runs: the tab keeper, the seller's MCP endpoint, and what to release at the end. */
export interface ProxyParts {
  readonly keeper: Pick<TabKeeper, 'attachKnown' | 'ensure' | 'held' | 'heldTabs' | 'unattached' | 'settle' | 'due' | 'release'>;
  /**
   * The seller's MCP endpoint: connected in the background after the tabs are attached and settled
   * (and by the host's first listing); until it answers, the proxy still settles.
   */
  readonly seller: SellerConnection & { connect(): Promise<void> };
  /** Releases what the parts hold (the wallet key, keyd's socket) once the proxy has stopped. */
  readonly dispose: () => void;
}

export interface ProxyRunOptions {
  readonly origin: string;
  readonly mcpUrl: string;
  readonly maxPricePerCall: bigint;
  readonly settleEveryMs: number;
  readonly settleOnExit: boolean;
  /** What the proxy announces over MCP. */
  readonly version: string;
  /** The command that settles a tab by hand ({@link settleCommand}), for the warnings. */
  readonly settleCommand: (tabId: bigint, through: 'previous' | 'current') => string;
  /** ms since the epoch. Default `Date.now`. */
  readonly now?: () => number;
}

/**
 * The fetch the proxy reaches the seller with (its MCP endpoint, handshake, status and close): with
 * `--aauth-provider`, each request presents the line key's AAuth agent token, signed per request by
 * keyd, with the buyer's badge as the provider's hint. Without a token requests go out unsigned (the
 * reason logged once a minute). Off: `base` itself.
 */
export function aauthSellerFetch(
  config: Pick<ProxyConfig, 'aauthProvider' | 'origin' | 'mcpUrl' | 'buyerToken'>,
  signer: ConstructorParameters<typeof AAuthAgent>[0]['signer'],
  base: typeof fetch,
  log: ProxyLog,
): typeof fetch {
  if (config.aauthProvider === null) return base;
  const agent = new AAuthAgent({
    provider: config.aauthProvider,
    signer,
    hint: { badge: config.buyerToken, namespace: SESSION_KEY_NAMESPACE },
    onToken: (t) => log('info', 'AAuth agent token', { agent: t.claims.agent, issuer: t.claims.issuer, expiresAt: new Date(t.claims.expiresAt * 1000).toISOString() }),
  });
  log('info', 'AAuth on: presenting an agent token to the seller', { provider: config.aauthProvider, seller: config.origin });
  return aauthFetch({ agent, fetch: base, origins: [...new Set([config.origin, new URL(config.mcpUrl).origin])], log: (level, message, fields) => log(level, message, { ...fields }) });
}

/**
 * Connects to the seller and the buyer's keys, then {@link startProxy}: the proxy is served on
 * `host` at once, and the recorded tabs are attached and settled in the background before the
 * seller's MCP endpoint is connected. `opts.version` is what it announces over MCP (default
 * {@link DEFAULT_PROXY_VERSION}).
 */
export async function runProxy(config: ProxyConfig, host: Transport, log: ProxyLog = stderrLog, opts: { readonly version?: string } = {}): Promise<RunningProxy> {
  const version = opts.version ?? DEFAULT_PROXY_VERSION;
  const genesis = testnetGenesis();
  const network = caip2FromGenesis(genesis);
  const grpc = createTestnetGrpcClient({ host: config.grpc.host, port: config.grpc.port });
  const wallet = await KeyFileAccountSigner.fromFile(config.walletKeyFile);
  const keyd = new KeydClient(keydOptions(config));
  const chain = new GrpcClientChain(grpc, { bureau: config.bureau });
  const handshake = registryAdapters({ client: grpc, bureau: config.bureau });
  const buyer = keyd.buyer(config.keyName);
  const sellerFetch = aauthSellerFetch(config, buyer, fetch, log);
  const seller = new SellerLink(async () => {
    const c = new Client({ name: PROXY_NAME, version }, { capabilities: {} });
    await c.connect(new StreamableHTTPClientTransport(new URL(config.mcpUrl), sellerFetch === fetch ? undefined : { fetch: sellerFetch }));
    return c;
  });
  const client = new OpenTabClient({
    genesis,
    bureau: config.bureau,
    buyerToken: config.buyerToken,
    lineId: config.lineId,
    signer: buyer,
    wallet,
    chain,
    facilitator: new HttpFacilitator({ baseUrl: config.facilitatorUrl }),
    handshakeChain: handshake.chain,
    ...(config.sellerChecks ? { cards: handshake.cards, badges: handshake.badges } : {}),
    // A seller on http://localhost or http://127.0.0.1 (the only http origins --seller accepts) is
    // a local one the person named: the client refuses such hosts unless told otherwise.
    ...(isLocalOrigin(config.origin) ? { allowPrivateHosts: true } : {}),
    // Self-paid settlements (the facilitator would not sponsor) and settlements without a seller ack.
    log: (level, message, fields) => log(level, message, { ...fields }),
    fetch: toolCallFetch(config.origin, seller, sellerFetch),
  });
  // The line's open tabs, read from the chain: how a tab opened by a run that stopped before
  // recording it is found.
  const lineTabs = async (): Promise<LineTab[]> => {
    const line = await chain.lineOf(config.lineId);
    if (line === null) return [];
    const tabs: LineTab[] = [];
    for (const tabId of line.openTabs) {
      const view = await chain.tabOf(tabId);
      if (view !== null) tabs.push({ tabId, sellerToken: view.sellerToken, openedAt: view.openedAt });
    }
    return tabs;
  };
  const command = (tabId: bigint, through: 'previous' | 'current'): string => settleCommand(config, tabId, through);
  const keeper = new TabKeeper({
    origin: config.origin,
    buyerToken: config.buyerToken,
    lineId: config.lineId,
    client,
    seller,
    network,
    bureau: config.bureau,
    records: new FileTabRecords(config.stateFile),
    // A hold not renewed for two ticks (and at least the default, longer than one settlement) is
    // taken over: its proxy stopped, whatever process now has its id.
    leaseMs: Math.max(2 * config.settleEveryMs, DEFAULT_HOLD_LEASE_MS),
    ...(config.tabId === null ? {} : { tabId: config.tabId }),
    open: config.open,
    maxPricePerCall: config.maxPricePerCall,
    lineTabs,
    settleCommand: command,
    log,
  });
  return startProxy(
    {
      keeper,
      seller,
      dispose: () => {
        wallet.destroy();
        keyd.close();
      },
    },
    {
      origin: config.origin,
      mcpUrl: config.mcpUrl,
      maxPricePerCall: config.maxPricePerCall,
      settleEveryMs: config.settleEveryMs,
      settleOnExit: config.settleOnExit,
      version,
      settleCommand: command,
    },
    host,
    log,
  );
}

/**
 * Runs the proxy on its parts. It serves the host at once; in the background it attaches the
 * recorded tabs and settles their finished cycles, then connects the seller's MCP endpoint (a
 * failure is logged; the proxy connects again when the host lists or calls a tool, and on every
 * tick while a listing has failed). Settlement runs every `settleEveryMs`. When the seller's tools
 * could not be listed, the host is answered with the proxy's own tool, and told to list again
 * (`notifications/tools/list_changed`) once the seller lists them. On every tick, a held tab whose
 * cycle ends soon with an amount unsettled, or whose finished cycle may still be unsettled, is
 * warned about once per cycle; at close, every held tab still owing is logged with its deadline
 * and the command that settles it.
 */
export async function startProxy(parts: ProxyParts, opts: ProxyRunOptions, host: Transport, log: ProxyLog = stderrLog): Promise<RunningProxy> {
  const { keeper, seller } = parts;
  const now = opts.now ?? Date.now;
  /** Set by close: the stop under way. */
  let closing: Promise<void> | null = null;
  const iso = (ms: number): string => new Date(ms).toISOString();
  const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));
  const settle = async (through: 'previous' | 'current'): Promise<void> => {
    try {
      await keeper.settle({ through });
    } catch {
      // The keeper logged each failure, with the command that settles the tab by hand.
    }
  };

  const warned = new Set<string>();
  const nearEnd = Math.max(NEAR_CYCLE_END_MS, 2 * opts.settleEveryMs);
  const warnDue = (): void => {
    const t = now();
    for (const d of keeper.due(t)) {
      const id = `${d.tabId}:${d.cycle}`;
      if (warned.has(id) || (!d.finished && d.cycleEndsAt - t > nearEnd)) continue;
      warned.add(id);
      log(
        'warn',
        d.finished
          ? 'a cycle that has ended may hold an amount not yet settled (its settlement has not succeeded): this proxy tries again on every tick; if it cannot, settle it with the command before settleBy'
          : 'a cycle ends soon with an amount not yet settled: this proxy settles it after the cycle ends if it still runs then; otherwise settle it before its grace period ends',
        { tabId: d.tabId.toString(), cycle: d.cycle, outstanding: d.outstanding.toString(), cycleEndsAt: iso(d.cycleEndsAt), settleBy: iso(d.settleBy), command: opts.settleCommand(d.tabId, 'previous') },
      );
    }
  };

  let listFailed = false;
  const server = createBuyerProxy({
    origin: opts.origin,
    seller,
    tab: (tool, args) => keeper.ensure(tool, args),
    heldTab: () => keeper.held(),
    heldTabs: () => keeper.heldTabs(),
    maxPricePerCall: opts.maxPricePerCall,
    name: PROXY_NAME,
    version: opts.version,
    log,
    onListFailed: () => {
      listFailed = true;
    },
  });
  // Once the seller lists its tools after a listing failed, the host is told to list them again.
  let relisting = false;
  const relist = async (): Promise<void> => {
    if (!listFailed || relisting) return;
    relisting = true;
    try {
      await seller.listTools();
      listFailed = false;
      log('info', "the seller's MCP endpoint lists its tools again; the host is told to list them", { mcpUrl: opts.mcpUrl });
      await server.sendToolListChanged().catch(() => undefined);
    } catch {
      // Still down: tried again on the next tick.
    } finally {
      relisting = false;
    }
  };

  // The tabs first, in the background while the host is served: settling needs the chain, keyd,
  // the facilitator and the seller's HTTP tab endpoints, not its MCP endpoint. A paid call meanwhile
  // waits for the attach (the keeper's own start).
  const started = (async (): Promise<void> => {
    try {
      await keeper.attachKnown();
    } catch (e) {
      log('warn', 'the known tabs could not all be attached; the next settlement and the first paid call try again', { error: errorText(e) });
    }
    await settle('previous');
    warnDue();
  })().catch((e: unknown) => log('error', 'the start-time settlement failed; the next tick tries again', { error: errorText(e) }));
  // Then the seller's MCP endpoint (the host's first listing may have connected it already). Close
  // does not wait for it.
  const ready = started.then(async () => {
    if (closing !== null) return;
    try {
      await seller.connect();
    } catch (e) {
      log('warn', "the seller's MCP endpoint did not answer; the tabs are settled meanwhile, and the host is told to list the tools once it answers", { mcpUrl: opts.mcpUrl, error: errorText(e) });
    }
    await relist();
  });
  /** The start-time settlement, then each tick's: close waits for the one under way. */
  let busy: Promise<void> = started;
  let ticking = true;
  void started.then(() => {
    ticking = false;
  });
  const tick = (): void => {
    void relist();
    if (ticking) return;
    ticking = true;
    busy = (async (): Promise<void> => {
      try {
        await settle('previous');
        warnDue();
      } catch (e) {
        log('error', 'a settlement tick failed; the next one tries again', { error: errorText(e) });
      } finally {
        ticking = false;
      }
    })();
  };
  const timer = setInterval(tick, opts.settleEveryMs);
  timer.unref();

  let hostClosed!: () => void;
  const closed = new Promise<void>((resolve) => {
    hostClosed = resolve;
  });
  server.onclose = () => hostClosed();
  await server.connect(host);
  log('info', 'opentab-mcp serving', { seller: opts.origin, mcpUrl: opts.mcpUrl, maxPricePerCall: opts.maxPricePerCall.toString(), version: opts.version });

  const stop = async (): Promise<void> => {
    clearInterval(timer);
    await busy.catch(() => undefined);
    await settle(opts.settleOnExit ? 'current' : 'previous');
    const t = now();
    for (const d of keeper.due(t)) {
      log(
        'warn',
        d.finished
          ? 'a tab has an amount receipted and not settled, which may be from a cycle that has ended: settle it now with the command, before settleBy (or run this proxy again, which settles every recorded tab at start)'
          : 'a tab has an amount receipted and not settled: it is due by settleBy; run this proxy again after cycleEndsAt (it settles every recorded tab), or run the command then',
        {
          tabId: d.tabId.toString(),
          status: d.status,
          outstanding: d.outstanding.toString(),
          cycle: d.cycle,
          cycleEndsAt: iso(d.cycleEndsAt),
          settleBy: iso(d.settleBy),
          command: opts.settleCommand(d.tabId, 'previous'),
          settleNow: opts.settleCommand(d.tabId, 'current'),
        },
      );
    }
    for (const tabId of keeper.unattached()) {
      log('warn', 'a recorded tab could not be attached in this run: check it with `opentab tab status`, and settle what is due on it with the command', {
        tabId: tabId.toString(),
        command: opts.settleCommand(tabId, 'previous'),
      });
    }
    await keeper.release().catch((e: unknown) => log('warn', 'the tab records could not be released; the next proxy takes the tabs over once this process has stopped', { error: errorText(e) }));
    await server.close().catch(() => undefined);
    await seller.close().catch(() => undefined);
    parts.dispose();
  };
  return {
    closed,
    ready,
    close() {
      closing ??= stop();
      return closing;
    },
  };
}
