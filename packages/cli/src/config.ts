/**
 * CLI configuration from the environment. Every public URL of OpenTab's services comes from here.
 * A few addresses are built in so that the published CLI works with no checkout and no
 * configuration: the public testnet node, the evidence bundle `verify demo` reads by default
 * ({@link DEFAULT_EVIDENCE_URL}), and the hosted Agent Registry `verify agents` asks
 * (@opentab/registry's constants). The chain defaults are the testnet deployment in
 * docs/deployments/testnet.json.
 *
 * Only `OPENTAB_`-prefixed variables configure the CLI (and `HOME`, for the default paths), so a
 * `PUBLIC_BASE_URL` or `INDEXER_URL` another project set in the shell changes nothing here. Each value
 * is read and checked when a command first uses it: a malformed `OPENTAB_NOTARY_URL` fails `notary
 * repair`, not `verify demo`. The names CLI 0.1.3 read ({@link RENAMED_VARS}) are looked at only to
 * explain a refusal ({@link setVariable}), and keyd's own two to refuse using another keyd than they
 * name ({@link keydPath}); they never set a value.
 */
import { homedir } from 'node:os';
import { join } from 'node:path';
import { type ContractAddress, contractAddress, parseContractAddress } from '@opentab/codec';
import { CliError } from './errors.js';
import { UNPRINTABLE } from './report.js';
import { TESTNET_ANCHOR_ACCOUNT, TESTNET_DRP_ANCHOR_ACCOUNTS } from './verify/expectRules.js';

export { TESTNET_ANCHOR_ACCOUNT };

/** tab_bureau on testnet (docs/deployments/testnet.json). */
export const TESTNET_BUREAU = contractAddress(13064n, 0n);
/**
 * The bundle `verify demo` reads when neither --bundle, OPENTAB_EVIDENCE_URL nor
 * OPENTAB_PUBLIC_BASE_URL names one: the evidence of OpenTab's latest recorded run, as its web app
 * serves it (apps/web/public/evidence/latest.json). The bundle names the transactions, lines, tabs
 * and receipts to check, and what each is expected to show; all of that is re-checked on chain, so
 * this default is a convenience, not a trust anchor. Its labels and run notes are not checked: the
 * report shows them as claims.
 */
export const DEFAULT_EVIDENCE_URL = 'https://app.useopentab.com/evidence/latest.json';

/**
 * The web app `init` and `line open` link to when OPENTAB_PUBLIC_BASE_URL names none: OpenTab's own,
 * which serves the consent page (`/line/<token>`), the onboarding companion (`/init`) and the guides.
 * A link only carries unsigned data in its fragment; the owner signs in Browser Wallet there.
 */
export const DEFAULT_WEB_URL = 'https://app.useopentab.com';

/**
 * OpenTab's hosted testnet facilitator, which the commands `init` prints name when
 * OPENTAB_FACILITATOR_URL is unset. It is only a suggestion in printed text: no command talks to a
 * facilitator unless OPENTAB_FACILITATOR_URL names one.
 */
export const DEFAULT_FACILITATOR_URL = 'https://pay.useopentab.com';

export interface CliConfig {
  readonly grpcHost: string;
  readonly grpcPort: number;
  readonly bureau: ContractAddress;
  readonly anchorAccount: string;
  /** The accounts that may send a DRP-1 anchor (`OPENTAB_DRP_ANCHOR_ACCOUNTS`, comma-separated). */
  readonly drpAnchorAccounts: readonly string[];
  /** Standing API (indexer) base URL (`OPENTAB_INDEXER_URL`), used only to locate transactions. */
  readonly indexerUrl: string | null;
  /** The web app (consent page, demo evidence): `OPENTAB_PUBLIC_BASE_URL`. */
  readonly publicBaseUrl: string | null;
  /** The web app the links of `init` and `line open` point at: OPENTAB_PUBLIC_BASE_URL, else {@link DEFAULT_WEB_URL}. */
  readonly webUrl: string;
  /**
   * The bundle `verify demo` reads without --bundle: OPENTAB_EVIDENCE_URL, else
   * `<OPENTAB_PUBLIC_BASE_URL>/evidence/latest.json`, else {@link DEFAULT_EVIDENCE_URL}.
   */
  readonly evidenceUrl: string;
  /** `OPENTAB_NOTARY_URL`. */
  readonly notaryUrl: string | null;
  /** `OPENTAB_FACILITATOR_URL`. */
  readonly facilitatorUrl: string | null;
  /** keyd's socket: `OPENTAB_KEYD_SOCKET`, else `~/.opentab/run/keyd.sock`. */
  readonly keydSocket: string;
  /** Where `init` keeps the session keys keyd serves: `OPENTAB_KEYD_KEY_DIR`, else `~/.opentab/keyd`. */
  readonly keydKeyDir: string;
  readonly keysDir: string;
}

/**
 * The one rule for every URL the CLI is given, from the environment or on the command line (a
 * bundle URL included): https, or http to this machine (`localhost`, `127.0.0.1`) for a service run
 * locally. A bundle URL that passes the configuration check is therefore also fetched.
 */
export function allowedUrl(u: URL): boolean {
  return u.protocol === 'https:' || (u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1'));
}

type Env = Readonly<Record<string, string | undefined>>;

/**
 * A space or a character {@link UNPRINTABLE} lists. `new URL()` drops a tab or a line break inside a
 * URL without a word, so a URL is checked for them before it is parsed: the CLI prints the value as
 * given (in `gate up`'s env file, for one), where a line break would start a line of its own.
 */
export const NOT_IN_URL = new RegExp(`\\s|${UNPRINTABLE.source}`, 'u');

function optionalUrl(env: Env, name: string): string | null {
  const v = env[name];
  if (v === undefined || v === '') return null;
  if (NOT_IN_URL.test(v)) throw new CliError('bad_config', `${name} holds a space or a control character`);
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    throw new CliError('bad_config', `${name} is not a URL`);
  }
  if (!allowedUrl(u)) throw new CliError('bad_config', `${name} must be https (http only for localhost)`);
  return v.replace(/\/+$/, '');
}

/** The variables CLI 0.1.3 read, by the `OPENTAB_` name that replaced each in 0.1.4. */
export const RENAMED_VARS = {
  OPENTAB_PUBLIC_BASE_URL: 'PUBLIC_BASE_URL',
  OPENTAB_INDEXER_URL: 'INDEXER_URL',
  OPENTAB_NOTARY_URL: 'NOTARY_URL',
  OPENTAB_FACILITATOR_URL: 'FACILITATOR_URL',
  OPENTAB_KEYD_SOCKET: 'KEYD_SOCKET',
  OPENTAB_KEYD_KEY_DIR: 'KEYD_KEY_DIR',
} as const;

const isSet = (v: string | undefined): v is string => v !== undefined && v !== '';

/**
 * `set <name>`, for a command that needs `name` and finds it unset. When the shell sets the name CLI
 * 0.1.3 read instead (a guide or a script written for 0.1.3), it says so; the old name is not read.
 */
export function setVariable(env: Env, name: keyof typeof RENAMED_VARS): string {
  const old = RENAMED_VARS[name];
  return `set ${name}${isSet(env[old]) && !isSet(env[name]) ? ` (${old} is set, but from 0.1.4 the CLI reads only ${name})` : ''}`;
}

/**
 * keyd's socket or key directory (`path`, from the configuration) for a command that uses it: `tab
 * settle` and `gate up` the socket, `init` the key directory. keyd itself, and CLI 0.1.3, read
 * `KEYD_SOCKET` and `KEYD_KEY_DIR`; while the shell names another path there and sets no `OPENTAB_`
 * name, the command is refused, so it never talks to another keyd, or keeps keys where keyd does not
 * look, without a word.
 */
export function keydPath(env: Env, name: 'OPENTAB_KEYD_SOCKET' | 'OPENTAB_KEYD_KEY_DIR', path: string): string {
  const old = RENAMED_VARS[name];
  const theirs = env[old];
  if (!isSet(env[name]) && isSet(theirs) && theirs !== path) {
    throw new CliError('usage', `${old} is ${theirs}, but from 0.1.4 the CLI reads only ${name}, and would use ${path}: set ${name}`);
  }
  return path;
}

const ACCOUNT_RE = /^[1-9A-HJ-NP-Za-km-z]{50}$/;

/** A comma-separated list of base58 account addresses, or null when unset or empty. */
function accountList(env: Env, name: string): readonly string[] | null {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') return null;
  const list = raw.split(',').map((s) => s.trim()).filter((s) => s !== '');
  if (list.length === 0 || !list.every((a) => ACCOUNT_RE.test(a))) {
    throw new CliError('bad_config', `${name} must be a comma-separated list of account addresses`);
  }
  return list;
}

/** `read()` once, on first use; a read that throws throws again at the next use. */
function once<T>(read: () => T): () => T {
  let done = false;
  let value: T | undefined;
  return () => {
    if (!done) {
      value = read();
      done = true;
    }
    return value as T;
  };
}

/**
 * Reads the `OPENTAB_*` variables (and `HOME`) of `env`. The result's fields are getters: each
 * variable is parsed, and refused with `bad_config`, only when a command reads that field.
 */
export function cliConfig(env: Env): CliConfig {
  const home = (): string => env.HOME ?? homedir();
  const publicBaseUrl = once(() => optionalUrl(env, 'OPENTAB_PUBLIC_BASE_URL'));
  const fields: { readonly [K in keyof CliConfig]: () => CliConfig[K] } = {
    grpcHost: () => env.OPENTAB_GRPC_HOST ?? 'grpc.testnet.concordium.com',
    grpcPort: once(() => {
      const port = Number(env.OPENTAB_GRPC_PORT ?? '20000');
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new CliError('bad_config', 'OPENTAB_GRPC_PORT must be a port number');
      return port;
    }),
    bureau: once(() => {
      if (env.OPENTAB_BUREAU === undefined || env.OPENTAB_BUREAU === '') return TESTNET_BUREAU;
      try {
        return parseContractAddress(env.OPENTAB_BUREAU);
      } catch {
        throw new CliError('bad_config', 'OPENTAB_BUREAU must be `index,subindex`');
      }
    }),
    anchorAccount: () => env.OPENTAB_ANCHOR_ACCOUNT ?? TESTNET_ANCHOR_ACCOUNT,
    drpAnchorAccounts: once(() => accountList(env, 'OPENTAB_DRP_ANCHOR_ACCOUNTS') ?? TESTNET_DRP_ANCHOR_ACCOUNTS),
    indexerUrl: once(() => optionalUrl(env, 'OPENTAB_INDEXER_URL')),
    publicBaseUrl,
    webUrl: () => publicBaseUrl() ?? DEFAULT_WEB_URL,
    evidenceUrl: once(() => {
      const own = optionalUrl(env, 'OPENTAB_EVIDENCE_URL');
      if (own !== null) return own;
      const base = publicBaseUrl();
      return base === null ? DEFAULT_EVIDENCE_URL : `${base}/evidence/latest.json`;
    }),
    notaryUrl: once(() => optionalUrl(env, 'OPENTAB_NOTARY_URL')),
    facilitatorUrl: once(() => optionalUrl(env, 'OPENTAB_FACILITATOR_URL')),
    keydSocket: () => env.OPENTAB_KEYD_SOCKET ?? join(home(), '.opentab', 'run', 'keyd.sock'),
    keydKeyDir: () => env.OPENTAB_KEYD_KEY_DIR ?? join(home(), '.opentab', 'keyd'),
    keysDir: () => env.OPENTAB_KEYS_DIR ?? join(home(), 'opentab-keys'),
  };
  const config = {} as CliConfig;
  for (const [name, get] of Object.entries(fields)) Object.defineProperty(config, name, { get, enumerable: true });
  return config;
}
