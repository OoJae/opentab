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
import { GrpcClientChain, HttpFacilitator, OpenTabClient } from '@opentab/client';
import { caip2FromGenesis, type ContractAddress, parseContractAddress, testnetGenesis } from '@opentab/codec';
import { registryAdapters } from '@opentab/handshake';
import { KeydClient, KeyFileAccountSigner } from '@opentab/keyd';
import { createTestnetGrpcClient } from '@opentab/registry';
import { createBuyerProxy, type ProxyLog, toolCallFetch } from './buyer.js';
import { FileTabRecords, type OpenTerms, TabKeeper } from './tabs.js';
import { MCP_PATH } from './wire.js';

export const PROXY_VERSION = '0.1.0';

export const PROXY_USAGE = `usage: opentab-mcp --seller <https origin> [options]   (or: opentab mcp --seller …)

A local MCP server (stdio) that lists the seller's paid tools and pays each call from your
ccd-tab/v1 tab. Options (each also read from the environment variable in brackets):

  --seller <url>          the seller's public origin, e.g. https://meter.useopentab.com
  --mcp-url <url>         its MCP endpoint (default <seller>/mcp)
  --buyer-token <id>      your agent's CIS-8004 token                        [OPENTAB_BUYER_TOKEN]
  --line <id>             your credit line                                    [OPENTAB_LINE_ID]
  --key <name>            keyd's buyer key of that line (default buyer)        [KEYD_BUYER_KEY]
  --wallet-key <file>     your agent wallet's key export (sends openTab and settleTab) [OPENTAB_WALLET_KEY_FILE]
  --facilitator <url>     the facilitator that sponsors them                   [FACILITATOR_URL]
  --tab <id>              attach this open tab (else the one recorded for the seller)
  --open-limit <microCCD> open a tab with this limit on the first paid call when none is known
  --cycle-ms <ms>         its cycle (default 86400000)   --lanes <n>  its lanes (default 4)
  --max-price <microCCD>  the most one call may cost (default 3000000)
  --settle-every <s>      how often finished cycles are settled (default 60)
  --settle-on-exit        also settle the current cycle when the host stops the proxy
  --no-seller-checks      skip the seller's badge and card checks before a handshake
  --state <file>          tab records (default ~/.opentab/mcp/tabs.json)

Environment: KEYD_SOCKET, OPENTAB_GRPC_HOST, OPENTAB_GRPC_PORT, OPENTAB_BUREAU.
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
}

export class UsageError extends Error {
  override readonly name = 'UsageError';
}

const U64_RE = /^(0|[1-9][0-9]{0,19})$/;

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
  const local = u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1');
  if (u.protocol !== 'https:' && !local) throw new UsageError(`${what} must be https (http only for localhost)`);
  return value.replace(/\/+$/, '');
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
    },
  });
  const origin = new URL(serviceUrl(values.seller, '--seller')).origin;
  const mcpUrl = serviceUrl(values['mcp-url'] ?? `${origin}${MCP_PATH}`, '--mcp-url');
  const lanes = Number(values.lanes ?? '4');
  if (!Number.isInteger(lanes) || lanes < 1 || lanes > 16) throw new UsageError('--lanes must be 1..16');
  const settleEvery = Number(values['settle-every'] ?? '60');
  if (!Number.isFinite(settleEvery) || settleEvery < 5 || settleEvery > 86_400) throw new UsageError('--settle-every must be 5..86400 seconds');
  const port = Number(env.OPENTAB_GRPC_PORT ?? '20000');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new UsageError('OPENTAB_GRPC_PORT must be a port number');
  let bureau: ContractAddress;
  try {
    bureau = parseContractAddress(env.OPENTAB_BUREAU ?? '13064,0');
  } catch {
    throw new UsageError('OPENTAB_BUREAU must be `index,subindex`');
  }
  const wallet = values['wallet-key'] ?? env.OPENTAB_WALLET_KEY_FILE;
  if (wallet === undefined || wallet === '') throw new UsageError('--wallet-key (or OPENTAB_WALLET_KEY_FILE) is required');
  const keyName = values.key ?? env.KEYD_BUYER_KEY ?? 'buyer';
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(keyName)) throw new UsageError('--key is not a keyd key name');
  return {
    origin,
    mcpUrl,
    buyerToken: u64(values['buyer-token'] ?? env.OPENTAB_BUYER_TOKEN, '--buyer-token'),
    lineId: u64(values.line ?? env.OPENTAB_LINE_ID, '--line'),
    keyName,
    walletKeyFile: wallet,
    facilitatorUrl: serviceUrl(values.facilitator ?? env.FACILITATOR_URL, '--facilitator (or FACILITATOR_URL)'),
    // keyd's own default, under the HOME given here (as the CLI reads it).
    keydSocket: env.KEYD_SOCKET ?? path.join(env.HOME ?? homedir(), '.opentab', 'run', 'keyd.sock'),
    grpc: { host: env.OPENTAB_GRPC_HOST ?? 'grpc.testnet.concordium.com', port },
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
    stateFile: values.state ?? path.join(env.HOME ?? homedir(), '.opentab', 'mcp', 'tabs.json'),
  };
}

/** One JSON line per event on stderr. */
export const stderrLog: ProxyLog = (level, msg, fields = {}) => {
  process.stderr.write(`${JSON.stringify({ level, msg, time: new Date().toISOString(), ...fields })}\n`);
};

export interface RunningProxy {
  /** Resolves when the host closes the MCP connection. */
  readonly closed: Promise<void>;
  /** Settles what the options say and releases every connection. */
  close(): Promise<void>;
}

/**
 * `opentab-mcp` and `opentab mcp`: reads the options, serves the proxy over stdio until the host
 * ends the session, then settles and closes. Resolves with the exit code (2 for a usage error).
 */
export async function serveStdio(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  log: ProxyLog = stderrLog,
  err: (text: string) => void = (text) => void process.stderr.write(text),
): Promise<number> {
  if (argv.includes('--help')) {
    err(PROXY_USAGE);
    return 0;
  }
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
  const proxy = await runProxy(config, new StdioServerTransport(), log);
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
 * Connects to the seller and the buyer's keys, attaches a known tab (settling what is due), then
 * serves the proxy on `host`.
 */
export async function runProxy(config: ProxyConfig, host: Transport, log: ProxyLog = stderrLog): Promise<RunningProxy> {
  const genesis = testnetGenesis();
  const network = caip2FromGenesis(genesis);
  const seller = new Client({ name: 'opentab-mcp', version: PROXY_VERSION }, { capabilities: {} });
  await seller.connect(new StreamableHTTPClientTransport(new URL(config.mcpUrl)));
  const grpc = createTestnetGrpcClient({ host: config.grpc.host, port: config.grpc.port });
  const keyd = new KeydClient({ socketPath: config.keydSocket });
  const wallet = await KeyFileAccountSigner.fromFile(config.walletKeyFile);
  const handshake = registryAdapters({ client: grpc, bureau: config.bureau });
  const client = new OpenTabClient({
    genesis,
    bureau: config.bureau,
    buyerToken: config.buyerToken,
    lineId: config.lineId,
    signer: keyd.buyer(config.keyName),
    wallet,
    chain: new GrpcClientChain(grpc, { bureau: config.bureau }),
    facilitator: new HttpFacilitator({ baseUrl: config.facilitatorUrl }),
    handshakeChain: handshake.chain,
    ...(config.sellerChecks ? { cards: handshake.cards, badges: handshake.badges } : {}),
    fetch: toolCallFetch(config.origin, seller, fetch),
  });
  const keeper = new TabKeeper({
    origin: config.origin,
    client,
    seller,
    network,
    bureau: config.bureau,
    records: new FileTabRecords(config.stateFile),
    ...(config.tabId === null ? {} : { tabId: config.tabId }),
    open: config.open,
    maxPricePerCall: config.maxPricePerCall,
    log,
  });
  const settle = async (through: 'previous' | 'current'): Promise<void> => {
    try {
      await keeper.settle({ through });
    } catch (e) {
      log('error', 'settlement failed; settle with `opentab tab settle` before the grace period ends', { through, error: e instanceof Error ? e.message : String(e) });
    }
  };
  // A tab known from an earlier run settles its finished cycles before anything else.
  try {
    if ((await keeper.attachKnown()) !== null) await settle('previous');
  } catch (e) {
    log('warn', 'the known tab could not be attached; the first paid call tries again', { error: e instanceof Error ? e.message : String(e) });
  }
  const timer = setInterval(() => void settle('previous'), config.settleEveryMs);
  timer.unref();

  const server = createBuyerProxy({
    origin: config.origin,
    seller,
    tab: (tool, args) => keeper.ensure(tool, args),
    heldTab: () => keeper.held(),
    maxPricePerCall: config.maxPricePerCall,
    version: PROXY_VERSION,
    log,
  });
  let hostClosed!: () => void;
  const closed = new Promise<void>((resolve) => {
    hostClosed = resolve;
  });
  server.onclose = () => hostClosed();
  await server.connect(host);
  log('info', 'opentab-mcp serving', { seller: config.origin, mcpUrl: config.mcpUrl, maxPricePerCall: config.maxPricePerCall.toString() });

  let closing = false;
  return {
    closed,
    async close() {
      if (closing) return;
      closing = true;
      clearInterval(timer);
      await settle(config.settleOnExit ? 'current' : 'previous');
      await server.close().catch(() => undefined);
      await seller.close().catch(() => undefined);
      wallet.destroy();
      keyd.close();
    },
  };
}
