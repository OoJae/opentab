/**
 * CLI configuration from the environment. Every public URL comes from here (no domain is built
 * in); the chain defaults are the testnet deployment in docs/deployments/testnet.json.
 */
import { homedir } from 'node:os';
import { join } from 'node:path';
import { type ContractAddress, contractAddress, parseContractAddress } from '@opentab/codec';
import { CliError } from './errors.js';

/** tab_bureau on testnet (docs/deployments/testnet.json). */
export const TESTNET_BUREAU = contractAddress(13064n, 0n);
/** The verifier's anchor account that sends every CCDVRA and CCDVAA (docs/provenance.md, ANCHOR). */
export const TESTNET_ANCHOR_ACCOUNT = '4HT2tWdvyiZ4TcZ6WnCWJhs8Vid8PTREVvTh597b9aTaYXMGeo';

export interface CliConfig {
  readonly grpcHost: string;
  readonly grpcPort: number;
  readonly bureau: ContractAddress;
  readonly anchorAccount: string;
  /** Standing API (indexer) base URL, used only to locate transactions. */
  readonly indexerUrl: string | null;
  /** The web app (consent page, demo evidence). */
  readonly publicBaseUrl: string | null;
  readonly notaryUrl: string | null;
  readonly facilitatorUrl: string | null;
  readonly keydSocket: string;
  readonly keysDir: string;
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
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1'))) {
    throw new CliError('bad_config', `${name} must be https (http only for localhost)`);
  }
  return v.replace(/\/+$/, '');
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
  return {
    grpcHost: env.OPENTAB_GRPC_HOST ?? 'grpc.testnet.concordium.com',
    grpcPort: port,
    bureau,
    anchorAccount: env.OPENTAB_ANCHOR_ACCOUNT ?? TESTNET_ANCHOR_ACCOUNT,
    indexerUrl: optionalUrl(env, 'INDEXER_URL'),
    publicBaseUrl: optionalUrl(env, 'PUBLIC_BASE_URL'),
    notaryUrl: optionalUrl(env, 'NOTARY_URL'),
    facilitatorUrl: optionalUrl(env, 'FACILITATOR_URL'),
    keydSocket: env.KEYD_SOCKET ?? join(home, '.opentab', 'run', 'keyd.sock'),
    keysDir: env.OPENTAB_KEYS_DIR ?? join(home, 'opentab-keys'),
  };
}
