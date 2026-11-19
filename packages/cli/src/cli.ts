/**
 * `opentab` command line (node:util parseArgs). Every command returns a report, printed as text or,
 * with `--json`, as JSON. Exit codes: 0 pass, 1 a check failed or an error, 2 usage, 3 run again
 * (`init` waiting for a signature or for hosting).
 */
import { parseArgs } from 'node:util';
import { accountAddressFromBase58 } from '@opentab/codec';
import { errorCode as onboardCode, OnboardError } from '@opentab/onboard';
import { gateUp } from './commands/gate.js';
import type { CommandEnv } from './commands/env.js';
import { init } from './commands/init.js';
import { lineClose, lineOpen, lineStatus } from './commands/line.js';
import { notaryRepair } from './commands/notary.js';
import { tabSettle, tabStatus } from './commands/tab.js';
import { runVerify } from './commands/verify.js';
import { cliConfig } from './config.js';
import { CliError } from './errors.js';
import type { CliIo } from './io.js';
import { type Report, renderReport, reportJson } from './report.js';

export const USAGE = `usage: opentab <command> [options] [--json]

  verify tx <hash>                       decode and check any OpenTab transaction
  verify settlement <txHash>             TabSettled + transfer to the snapshot seller wallet, bureau balance 0
  verify line <id> [--tx <openLine>]     LineOpened, attestation, allow-listed attestor, CCDVRA/CCDVAA anchors
  verify tab <id> [--tx <openTab>] [--settlement <hash>]...
  verify receipts <file> [--offline]     every voucher and receipt signature, lane rules, hash chain
  verify demo [--bundle <path-or-url>] [--timeout <s>]

  init --role buyer|seller --name <n> --owner <acct> --wallet <acct> [--base-url <https>]
       [--owner-key <export>] [--wallet-key <export>] [--step <s> --tx <hash>] [--wallet-signature <hex>]
       [--prices <json>] [--max-tab-ccd <n>] [--min-tier <0-2>] [--min-k <n>] [--tabs-per-day <n>]
       [--admit-badge-invalid] [--key-name <k>] [--plan <file>] [--cards-dir <dir>] [--no-mcp] [--yes]
  line open --token <id> --owner <acct> --session-key <hex>
  line status <id>
  line close <id> --owner <acct> [--owner-key <export>]
  tab status <id>
  tab settle <id> --url <seller origin> --wallet-key <export> --key <keyd buyer key> [--max-price <microCCD>] [--through auto|previous|current]
  notary repair <badge> [--host-at <url>] [--out <file>]
  gate up --seller-token <id> --upstream <url> [--public-url <https>] [--prices <json>] [--mode full|passthrough] [--exact-price <microCCD>]

Environment: OPENTAB_GRPC_HOST, OPENTAB_GRPC_PORT, OPENTAB_BUREAU, OPENTAB_ANCHOR_ACCOUNT, INDEXER_URL,
PUBLIC_BASE_URL, NOTARY_URL, FACILITATOR_URL, KEYD_SOCKET, KEYD_KEY_DIR (see packages/cli/README.md).
`;

const OPTIONS = {
  json: { type: 'boolean', default: false },
  help: { type: 'boolean', default: false },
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
} as const;

type Values = ReturnType<typeof parseArgs<{ options: typeof OPTIONS; allowPositionals: true; strict: true }>>['values'];

function u64(text: string | undefined, what: string): bigint {
  if (text === undefined || !/^(0|[1-9][0-9]{0,19})$/.test(text) || BigInt(text) >= 1n << 64n) throw new CliError('usage', `${what} must be a u64 decimal`);
  return BigInt(text);
}

function account(text: string | undefined, what: string): string {
  if (text === undefined) throw new CliError('usage', `${what} is required`);
  try {
    accountAddressFromBase58(text);
  } catch {
    throw new CliError('usage', `${what} is not an account address`);
  }
  return text;
}

async function dispatch(env: CommandEnv, positionals: string[], v: Values): Promise<{ report: Report; exitCode?: number }> {
  const [command, sub, target] = positionals;
  switch (command) {
    case 'verify': {
      const timeoutS = Number(v.timeout);
      if (!Number.isInteger(timeoutS) || timeoutS < 1 || timeoutS > 3600) throw new CliError('usage', '--timeout must be whole seconds');
      return { report: await runVerify(env, { sub, target, tx: v.tx, settlements: v.settlement ?? [], bundle: v.bundle, offline: v.offline, timeoutS }) };
    }
    case 'init':
      if (sub !== undefined) throw new CliError('usage', 'init takes options only');
      return init(env, {
        role: v.role,
        name: v.name,
        description: v.description,
        owner: v.owner,
        wallet: v.wallet,
        baseUrl: v['base-url'],
        keyName: v['key-name'],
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
    case 'line':
      if (sub === 'open') {
        const key = v['session-key']?.toLowerCase();
        if (key === undefined || !/^[0-9a-f]{64}$/.test(key)) throw new CliError('usage', '--session-key must be the 32-byte session public key in hex');
        return { report: lineOpen(env, { tokenId: u64(v.token, '--token'), owner: account(v.owner, '--owner'), sessionKeyHex: key }) };
      }
      if (sub === 'status') return { report: await lineStatus(env, u64(target, 'the line id')) };
      if (sub === 'close') {
        return { report: await lineClose(env, { lineId: u64(target, 'the line id'), owner: account(v.owner, '--owner'), ownerKeyFile: v['owner-key'] ?? null }) };
      }
      throw new CliError('usage', 'line open|status|close');
    case 'tab':
      if (sub === 'status') return { report: await tabStatus(env, u64(target, 'the tab id')) };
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
        return {
          report: await tabSettle(env, {
            tabId: u64(target, 'the tab id'),
            origin: origin.origin,
            walletKeyFile: v['wallet-key'],
            keyName: v.key,
            maxPricePerCall: u64(v['max-price'], '--max-price'),
            through: v.through,
          }),
        };
      }
      throw new CliError('usage', 'tab status|settle');
    case 'notary':
      if (sub !== 'repair' || target === undefined) throw new CliError('usage', 'notary repair <badge>');
      return { report: await notaryRepair(env, { badge: target, out: v.out ?? null, hostAt: v['host-at'] ?? null }) };
    case 'gate':
      if (sub !== 'up') throw new CliError('usage', 'gate up');
      return {
        report: gateUp(env, {
          sellerToken: v['seller-token'],
          upstream: v.upstream,
          publicUrl: v['public-url'],
          prices: v.prices ?? '{"GET /*":"1000000"}',
          mode: v.mode,
          keydKey: v.key ?? 'seller',
          exactPrice: v['exact-price'],
          image: v.image,
        }),
      };
    default:
      throw new CliError('usage', command === undefined ? 'a command is required' : `unknown command ${command}`);
  }
}

/**
 * Runs one CLI invocation; returns the exit code. `makeEnv` builds the command environment (the
 * live one in bin.ts, fakes in tests).
 */
export async function runCli(argv: readonly string[], io: CliIo, makeEnv: (io: CliIo, config: ReturnType<typeof cliConfig>) => CommandEnv): Promise<number> {
  let json = argv.includes('--json');
  let env: CommandEnv | undefined;
  try {
    const { values, positionals } = parseArgs({ args: [...argv], options: OPTIONS, allowPositionals: true, strict: true });
    json = values.json;
    if (values.help || positionals.length === 0) {
      io.stdout(USAGE);
      return values.help ? 0 : 2;
    }
    env = makeEnv(io, cliConfig(io.env));
    const { report, exitCode } = await dispatch(env, positionals, values);
    io.stdout(`${json ? reportJson(report) : renderReport(report)}\n`);
    return exitCode ?? (report.ok ? 0 : 1);
  } catch (err) {
    const code = err instanceof CliError ? err.code : err instanceof OnboardError ? onboardCode(err) : (err as { code?: unknown })?.code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION' ? 'usage' : 'error';
    const message = err instanceof Error ? err.message : String(err);
    io.stderr(json ? `${JSON.stringify({ error: code, message })}\n` : `opentab: ${code}: ${message}\n`);
    if (code === 'usage' && !json) io.stderr('run `opentab --help` for usage\n');
    return code === 'usage' ? 2 : 1;
  } finally {
    await env?.close();
  }
}
