/**
 * `opentab` command line (node:util parseArgs). Every command returns a report, printed as text or,
 * with `--json`, as JSON. Exit codes: 0 pass, 1 a check failed or an error, 2 usage, 3 run again
 * (`init` waiting for a signature or for hosting).
 *
 * Each command's module is imported when that command runs, not before: `--help` and `--version`
 * load no command, and `verify …` loads neither the tab, line, init, notary and gate commands nor
 * the buyer SDK, onboarding and keyd client they use (test/lazy.test.ts; build/build.test.ts for
 * the published bundle, where esbuild splits these modules into chunks).
 */
import { parseArgs } from 'node:util';
import type { CommandEnv } from './commands/env.js';
import type { SettleRequest } from './commands/tab.js';
import type { CliConfig } from './config.js';
import { CliError } from './errors.js';
import type { CliIo } from './io.js';
import { printable, type Report, renderReport, reportJson } from './report.js';
import { NAME, VERSION } from './version.js';

export { VERSION };

export const USAGE = `usage: opentab <command> [options] [--json]

  verify tx <hash>                       decode and check any OpenTab transaction
  verify settlement <txHash>             TabSettled + transfer to the snapshot seller wallet, bureau balance 0
  verify line <id> [--tx <openLine>]     LineOpened, attestation, allow-listed attestor, CCDVRA/CCDVAA anchors
  verify tab <id> [--tx <openTab>] [--settlement <hash>]...
  verify receipts <file> [--offline]     every voucher and receipt signature, lane rules, hash chain
  verify demo [--bundle <path-or-url>] [--timeout <s>]
                                         every item of an evidence bundle; without --bundle, the one at
                                         OPENTAB_EVIDENCE_URL (default https://app.useopentab.com/evidence/latest.json)
  verify agents [--token <id>] [--timeout <s>]
                                         OpenTab's own agents, or the agent --token names: registered and Active,
                                         agentWallet not the owner, card at agent_uri = on-chain metadata_hash,
                                         hosted check-badge valid
  verify attacks [--timeout <s>]         requests the testnet bureau must refuse (wrong owner, attestor, expiry,
                                         domain, key, agent, parameter or amount; replays; over limit; early or
                                         empty default reports; a flagged owner), each dry-run on the node at a
                                         block where it matters, and the code it answers compared with the
                                         contract's error code; nothing signed, nothing sent
  verify erc8004 <0x Base Sepolia tx hash> [--rpc <url>]
                                         an OpenTab ERC-8004 post, from both chains: not revoked, the file's hash,
                                         the poster bound in CIS-8 to the seller's owner, the buyer's consent, the
                                         standing recomputed from tab_bureau events (default --rpc https://sepolia.base.org)

  init --role buyer|seller --name <n> --owner <acct> --wallet <acct> --base-url <https>
       [--owner-key <export>] [--wallet-key <export>] [--step <s> --tx <hash>] [--wallet-signature <hex>]
       [--prices <json>] [--max-tab-ccd <n>] [--min-tier <0-2>] [--min-k <n>] [--tabs-per-day <n>]
       [--admit-badge-invalid] [--key-name <k>] [--plan <file>] [--cards-dir <dir>] [--no-mcp] [--yes]
       [--key-type ed25519|secp256k1] [--namespace eip155:<chain id>]
                                         the session key is ed25519, or for a buyer with --key-type secp256k1
                                         an EVM key (keyd secp256k1, default --namespace eip155:84532), bound
                                         with an ethereum-personal-sign proof
  line open --token <id> --owner <acct> --session-key <hex> [--namespace eip155:<chain id>]
                                         the session key: 32 bytes (ed25519), or 33 (an EVM key, with the
                                         eip155 namespace it is bound under)
  line status <id>
  line close <id> --owner <acct> [--owner-key <export>]
  tab status <id>
  tab settle <id> --url <seller origin> --wallet-key <export> --key <keyd buyer key> [--max-price <microCCD>] [--through auto|previous|current]
  notary repair <badge> [--host-at <url>] [--out <file>]
                                         a probe: asks the Notary API, re-checks a repair it answers;
                                         it cannot pay, so a paid Notary answers with its price
  gate up --seller-token <id> --upstream <url> [--public-url <https>] [--key <keyd seller key>] [--prices <json>]
          [--mode full|passthrough] [--exact-price <microCCD>]
  mcp --seller <https origin> [options]  a local MCP server (stdio) for an MCP host: the seller's paid tools,
                                         each call paid from your tab (\`opentab mcp --help\`)
  mcp tab list [--state <file>] [--seller <origin>] [--buyer-token <id>] [--line <id>] [--json]
                                         the tabs the MCP proxy recorded, per seller, agent and line
  watch --owner <account> [--notify <url>] [--json]
                                         the owner's lines and tabs as they change, from the indexer's event
                                         stream, one line per event with its CCDExplorer link, until Ctrl-C;
                                         --notify also pushes each (an ntfy topic, or JSON to any https URL)

  --help                                 this text
  --version                              the version of this CLI

Every verify command ends by --timeout (default 60 s) from its start.

Environment (only OPENTAB_ variables): OPENTAB_EVIDENCE_URL (the bundle of \`verify demo\` without
--bundle; when unset, <OPENTAB_PUBLIC_BASE_URL>/evidence/latest.json, else
https://app.useopentab.com/evidence/latest.json), OPENTAB_GRPC_HOST, OPENTAB_GRPC_PORT, OPENTAB_BUREAU,
OPENTAB_ANCHOR_ACCOUNT, OPENTAB_DRP_ANCHOR_ACCOUNTS, OPENTAB_INDEXER_URL, OPENTAB_PUBLIC_BASE_URL,
OPENTAB_NOTARY_URL, OPENTAB_FACILITATOR_URL, OPENTAB_KEYD_SOCKET, OPENTAB_KEYD_KEY_DIR (see the README
of @useopentab/cli).
`;

const OPTIONS = {
  json: { type: 'boolean', default: false },
  help: { type: 'boolean', default: false },
  version: { type: 'boolean', default: false },
  tx: { type: 'string' },
  settlement: { type: 'string', multiple: true },
  bundle: { type: 'string' },
  offline: { type: 'boolean', default: false },
  timeout: { type: 'string', default: '60' },
  role: { type: 'string' },
  name: { type: 'string' },
  description: { type: 'string' },
  owner: { type: 'string' },
  wallet: { type: 'string' },
  'base-url': { type: 'string' },
  'key-name': { type: 'string' },
  'key-type': { type: 'string' },
  namespace: { type: 'string' },
  plan: { type: 'string' },
  'cards-dir': { type: 'string' },
  'owner-key': { type: 'string' },
  'wallet-key': { type: 'string' },
  step: { type: 'string' },
  'wallet-signature': { type: 'string' },
  prices: { type: 'string' },
  'max-tab-ccd': { type: 'string', default: '100' },
  'min-tier': { type: 'string', default: '0' },
  'min-k': { type: 'string', default: '0' },
  'tabs-per-day': { type: 'string', default: '20' },
  'admit-badge-invalid': { type: 'boolean', default: false },
  yes: { type: 'boolean', default: false },
  'no-mcp': { type: 'boolean', default: false },
  token: { type: 'string' },
  'session-key': { type: 'string' },
  url: { type: 'string' },
  key: { type: 'string' },
  'max-price': { type: 'string', default: '1000000' },
  through: { type: 'string', default: 'auto' },
  out: { type: 'string' },
  'host-at': { type: 'string' },
  'seller-token': { type: 'string' },
  upstream: { type: 'string' },
  'public-url': { type: 'string' },
  mode: { type: 'string', default: 'full' },
  'exact-price': { type: 'string' },
  image: { type: 'string', default: 'opentab-tab-gate' },
  rpc: { type: 'string' },
} as const;

type Values = ReturnType<typeof parseArgs<{ options: typeof OPTIONS; allowPositionals: true; strict: true }>>['values'];

function u64(text: string | undefined, what: string): bigint {
  if (text === undefined || !/^(0|[1-9][0-9]{0,19})$/.test(text) || BigInt(text) >= 1n << 64n) throw new CliError('usage', `${what} must be a u64 decimal`);
  return BigInt(text);
}

async function account(text: string | undefined, what: string): Promise<string> {
  if (text === undefined) throw new CliError('usage', `${what} is required`);
  const { accountAddressFromBase58 } = await import('@opentab/codec');
  try {
    accountAddressFromBase58(text);
  } catch {
    throw new CliError('usage', `${what} is not an account address`);
  }
  return text;
}

/** A command's report, its exit code when not the report's own, and its text when not {@link renderReport}'s. */
interface Dispatched {
  readonly report: Report;
  readonly exitCode?: number;
  readonly text?: string;
}

async function dispatch(env: CommandEnv, positionals: string[], v: Values): Promise<Dispatched> {
  const [command, sub, target] = positionals;
  switch (command) {
    case 'verify': {
      const timeoutS = Number(v.timeout);
      if (!Number.isInteger(timeoutS) || timeoutS < 1 || timeoutS > 3600) throw new CliError('usage', '--timeout must be whole seconds');
      const { runVerify } = await import('./commands/verify.js');
      const report = await runVerify(env, { sub, target, tx: v.tx, settlements: v.settlement ?? [], bundle: v.bundle, offline: v.offline, timeoutS, token: v.token, rpc: v.rpc });
      if (sub !== 'attacks') return { report };
      // `verify attacks` prints a table of its cases (`--json` prints the report itself).
      const { renderAttacks } = await import('./verify/attacks.js');
      return { report, text: renderAttacks(report) };
    }
    case 'init': {
      if (sub !== undefined) throw new CliError('usage', 'init takes options only');
      const { init } = await import('./commands/init.js');
      return init(env, {
        role: v.role,
        name: v.name,
        description: v.description,
        owner: v.owner,
        wallet: v.wallet,
        baseUrl: v['base-url'],
        keyName: v['key-name'],
        keyType: v['key-type'],
        namespace: v.namespace,
        plan: v.plan,
        cardsDir: v['cards-dir'],
        ownerKey: v['owner-key'],
        walletKey: v['wallet-key'],
        step: v.step,
        tx: v.tx,
        walletSignature: v['wallet-signature'],
        prices: v.prices,
        maxTabCcd: v['max-tab-ccd'],
        minTier: v['min-tier'],
        minK: v['min-k'],
        tabsPerDay: v['tabs-per-day'],
        admitBadgeInvalid: v['admit-badge-invalid'],
        yes: v.yes,
        noMcp: v['no-mcp'],
      });
    }
    case 'line':
      if (sub === 'open') {
        const key = v['session-key']?.toLowerCase();
        if (key === undefined || !/^([0-9a-f]{2}){32,33}$/.test(key)) {
          throw new CliError('usage', '--session-key must be the session public key in hex: 32 bytes (ed25519) or 33 (a compressed EVM key)');
        }
        // A 33-byte EVM key is bound under its chain's namespace; the consent page looks it up by both.
        if (key.length === 66 && v.namespace === undefined) throw new CliError('usage', 'a 33-byte EVM --session-key needs --namespace eip155:<chain id>, the namespace it is bound under in CIS-8');
        if (key.length === 64 && v.namespace !== undefined) throw new CliError('usage', '--namespace is for a 33-byte EVM session key; an ed25519 key is bound under ccdtab:session-v1');
        const args = {
          tokenId: u64(v.token, '--token'),
          owner: await account(v.owner, '--owner'),
          sessionKeyHex: key,
          ...(v.namespace === undefined ? {} : { sessionKeyNamespace: v.namespace }),
        };
        const { lineOpen } = await import('./commands/line.js');
        return { report: lineOpen(env, args) };
      }
      if (sub === 'status') {
        const lineId = u64(target, 'the line id');
        const { lineStatus } = await import('./commands/line.js');
        return { report: await lineStatus(env, lineId) };
      }
      if (sub === 'close') {
        const args = { lineId: u64(target, 'the line id'), owner: await account(v.owner, '--owner'), ownerKeyFile: v['owner-key'] ?? null };
        const { lineClose } = await import('./commands/line.js');
        return { report: await lineClose(env, args) };
      }
      throw new CliError('usage', 'line open|status|close');
    case 'tab':
      if (sub === 'status') {
        const tabId = u64(target, 'the tab id');
        const { tabStatus } = await import('./commands/tab.js');
        return { report: await tabStatus(env, tabId) };
      }
      if (sub === 'settle') {
        if (v.url === undefined || v['wallet-key'] === undefined || v.key === undefined) throw new CliError('usage', 'tab settle needs --url, --wallet-key and --key');
        if (v.through !== 'auto' && v.through !== 'previous' && v.through !== 'current') throw new CliError('usage', '--through must be auto, previous or current');
        let origin: URL;
        try {
          origin = new URL(v.url);
        } catch {
          throw new CliError('usage', '--url is not a URL');
        }
        if (origin.protocol !== 'https:') throw new CliError('usage', '--url must be https');
        const args: SettleRequest = {
          tabId: u64(target, 'the tab id'),
          origin: origin.origin,
          walletKeyFile: v['wallet-key'],
          keyName: v.key,
          maxPricePerCall: u64(v['max-price'], '--max-price'),
          through: v.through,
        };
        const { tabSettle } = await import('./commands/tab.js');
        return { report: await tabSettle(env, args) };
      }
      throw new CliError('usage', 'tab status|settle');
    case 'notary': {
      if (sub !== 'repair' || target === undefined) throw new CliError('usage', 'notary repair <badge>');
      const { notaryRepair } = await import('./commands/notary.js');
      return { report: await notaryRepair(env, { badge: target, out: v.out ?? null, hostAt: v['host-at'] ?? null }) };
    }
    case 'gate': {
      if (sub !== 'up') throw new CliError('usage', 'gate up');
      const { DEFAULT_PRICES, gateUp } = await import('./commands/gate.js');
      return {
        report: gateUp(env, {
          sellerToken: v['seller-token'],
          upstream: v.upstream,
          publicUrl: v['public-url'],
          prices: v.prices ?? DEFAULT_PRICES,
          mode: v.mode,
          keydKey: v.key ?? 'seller',
          exactPrice: v['exact-price'],
          image: v.image,
        }),
      };
    }
    default:
      throw new CliError('usage', command === undefined ? 'a command is required' : `unknown command ${command}`);
  }
}

/**
 * The error code printed for a thrown value: a CliError's or an OnboardError's own code, `usage`
 * for an unknown option, `error` otherwise. Only a command that loaded @opentab/onboard can throw
 * an OnboardError, so importing it here loads nothing new.
 */
async function errorCode(err: unknown): Promise<string> {
  if (err instanceof CliError) return err.code;
  if (err instanceof Error && err.name === 'OnboardError') {
    const { errorCode: onboardCode } = await import('./onboardError.js');
    return onboardCode(err);
  }
  return (err as { code?: unknown })?.code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION' ? 'usage' : 'error';
}

/**
 * Runs one CLI invocation; returns the exit code. `makeEnv` builds the command environment (the
 * live one in bin.ts, fakes in tests). `--version` and `--help` answer before any configuration is
 * read or any environment is built.
 */
export async function runCli(argv: readonly string[], io: CliIo, makeEnv: (io: CliIo, config: CliConfig) => CommandEnv): Promise<number> {
  // `mcp` serves MCP on stdin and stdout until the host ends it: its own options, no report.
  if (argv[0] === 'mcp') {
    const { runMcp } = await import('./commands/mcp.js');
    return runMcp(argv.slice(1), io);
  }
  // `watch` prints events as they come until Ctrl-C: its own options, no report.
  if (argv[0] === 'watch') {
    const { runWatch } = await import('./commands/watch.js');
    return runWatch(argv.slice(1), io);
  }
  let json = argv.includes('--json');
  let env: CommandEnv | undefined;
  try {
    const { values, positionals } = parseArgs({ args: [...argv], options: OPTIONS, allowPositionals: true, strict: true });
    json = values.json;
    if (values.version) {
      io.stdout(json ? `${JSON.stringify({ name: NAME, version: VERSION })}\n` : `${VERSION}\n`);
      return 0;
    }
    if (values.help || positionals.length === 0) {
      io.stdout(USAGE);
      return values.help ? 0 : 2;
    }
    const { cliConfig } = await import('./config.js');
    env = makeEnv(io, cliConfig(io.env));
    const { report, exitCode, text } = await dispatch(env, positionals, values);
    io.stdout(`${json ? reportJson(report) : (text ?? renderReport(report))}\n`);
    return exitCode ?? (report.ok ? 0 : 1);
  } catch (err) {
    const code = await errorCode(err);
    const message = err instanceof Error ? err.message : String(err);
    // A message can quote a remote answer: printed on one line, controls escaped (report.ts).
    io.stderr(json ? `${JSON.stringify({ error: code, message })}\n` : `opentab: ${code}: ${printable(message)}\n`);
    if (code === 'usage' && !json) io.stderr('run `opentab --help` for usage\n');
    return code === 'usage' ? 2 : 1;
  } finally {
    await env?.close();
  }
}
