/**
 * CLI configuration from the environment. Every public URL of OpenTab's services comes from here.
 * A few addresses are built in so that the published CLI works with no checkout and no
 * configuration: the public testnet node, the evidence bundle `verify demo` reads by default
 * ({@link DEFAULT_EVIDENCE_URL}), and the hosted Agent Registry `verify agents` asks
 * (@opentab/registry's constants). The chain defaults are the testnet deployment in
 * docs/deployments/testnet.json.
 */
import { homedir } from 'node:os';
import { join } from 'node:path';
import { type ContractAddress, contractAddress, parseContractAddress } from '@opentab/codec';
import { CliError } from './errors.js';
import { TESTNET_DRP_ANCHOR_ACCOUNTS } from './verify/expectRules.js';

/** tab_bureau on testnet (docs/deployments/testnet.json). */
export const TESTNET_BUREAU = contractAddress(13064n, 0n);
/** The verifier's anchor account that sends every CCDVRA and CCDVAA (docs/provenance.md, ANCHOR). */
export const TESTNET_ANCHOR_ACCOUNT = '4HT2tWdvyiZ4TcZ6WnCWJhs8Vid8PTREVvTh597b9aTaYXMGeo';
/**
 * The bundle `verify demo` reads when neither --bundle, OPENTAB_EVIDENCE_URL nor PUBLIC_BASE_URL
 * names one: the evidence of OpenTab's latest recorded run, as its web app serves it
 * (apps/web/public/evidence/latest.json). The bundle only names transactions; every claim in it is
 * re-checked on chain, so this default is a convenience, not a trust anchor.
 */
export const DEFAULT_EVIDENCE_URL = 'https://app.useopentab.com/evidence/latest.json';

/**
 * The web app `init` and `line open` link to when PUBLIC_BASE_URL names none: OpenTab's own, which
 * serves the consent page (`/line/<token>`), the onboarding companion (`/init`) and the guides. A
 * link only carries unsigned data in its fragment; the owner signs in Browser Wallet there.
 */
export const DEFAULT_WEB_URL = 'https://app.useopentab.com';

/**
 * OpenTab's hosted testnet facilitator, which the commands `init` prints name when FACILITATOR_URL
 * is unset. It is only a suggestion in printed text: no command talks to a facilitator unless
 * FACILITATOR_URL names one.
 */
export const DEFAULT_FACILITATOR_URL = 'https://pay.useopentab.com';

export interface CliConfig {
  readonly grpcHost: string;
  readonly grpcPort: number;
  readonly bureau: ContractAddress;
  readonly anchorAccount: string;
  /** The accounts that may send a DRP-1 anchor (`OPENTAB_DRP_ANCHOR_ACCOUNTS`, comma-separated). */
  readonly drpAnchorAccounts: readonly string[];
  /** Standing API (indexer) base URL, used only to locate transactions. */
  readonly indexerUrl: string | null;
  /** The web app (consent page, demo evidence). */
  readonly publicBaseUrl: string | null;
  /** The web app the links of `init` and `line open` point at: PUBLIC_BASE_URL, else {@link DEFAULT_WEB_URL}. */
  readonly webUrl: string;
  /**
   * The bundle `verify demo` reads without --bundle: OPENTAB_EVIDENCE_URL, else
   * `<PUBLIC_BASE_URL>/evidence/latest.json`, else {@link DEFAULT_EVIDENCE_URL}.
   */
  readonly evidenceUrl: string;
  readonly notaryUrl: string | null;
  readonly facilitatorUrl: string | null;
  readonly keydSocket: string;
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

function optionalUrl(env: Readonly<Record<string, string | undefined>>, name: string): string | null {
  const v = env[name];
  if (v === undefined || v === '') return null;
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    throw new CliError('bad_config', `${name} is not a URL`);
  }
  if (!allowedUrl(u)) throw new CliError('bad_config', `${name} must be https (http only for localhost)`);
  return v.replace(/\/+$/, '');
}

const ACCOUNT_RE = /^[1-9A-HJ-NP-Za-km-z]{50}$/;

/** A comma-separated list of base58 account addresses, or null when unset or empty. */
function accountList(env: Readonly<Record<string, string | undefined>>, name: string): readonly string[] | null {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') return null;
  const list = raw.split(',').map((s) => s.trim()).filter((s) => s !== '');
  if (list.length === 0 || !list.every((a) => ACCOUNT_RE.test(a))) {
    throw new CliError('bad_config', `${name} must be a comma-separated list of account addresses`);
  }
  return list;
}

/** Reads `OPENTAB_*` and the shared service variables. */
export function cliConfig(env: Readonly<Record<string, string | undefined>>): CliConfig {
  const port = Number(env.OPENTAB_GRPC_PORT ?? '20000');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new CliError('bad_config', 'OPENTAB_GRPC_PORT must be a port number');
  let bureau = TESTNET_BUREAU;
  if (env.OPENTAB_BUREAU !== undefined && env.OPENTAB_BUREAU !== '') {
    try {
      bureau = parseContractAddress(env.OPENTAB_BUREAU);
    } catch {
      throw new CliError('bad_config', 'OPENTAB_BUREAU must be `index,subindex`');
    }
  }
  const home = env.HOME ?? homedir();
  const publicBaseUrl = optionalUrl(env, 'PUBLIC_BASE_URL');
  return {
    grpcHost: env.OPENTAB_GRPC_HOST ?? 'grpc.testnet.concordium.com',
    grpcPort: port,
    bureau,
    anchorAccount: env.OPENTAB_ANCHOR_ACCOUNT ?? TESTNET_ANCHOR_ACCOUNT,
    drpAnchorAccounts: accountList(env, 'OPENTAB_DRP_ANCHOR_ACCOUNTS') ?? TESTNET_DRP_ANCHOR_ACCOUNTS,
    indexerUrl: optionalUrl(env, 'INDEXER_URL'),
    publicBaseUrl,
    webUrl: publicBaseUrl ?? DEFAULT_WEB_URL,
    evidenceUrl: optionalUrl(env, 'OPENTAB_EVIDENCE_URL') ?? (publicBaseUrl === null ? DEFAULT_EVIDENCE_URL : `${publicBaseUrl}/evidence/latest.json`),
    notaryUrl: optionalUrl(env, 'NOTARY_URL'),
    facilitatorUrl: optionalUrl(env, 'FACILITATOR_URL'),
    keydSocket: env.KEYD_SOCKET ?? join(home, '.opentab', 'run', 'keyd.sock'),
    keysDir: env.OPENTAB_KEYS_DIR ?? join(home, 'opentab-keys'),
  };
}
