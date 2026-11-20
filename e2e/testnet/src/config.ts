/**
 * What the golden path runs against and with: the live instance, the team accounts it uses
 * (docs/provenance.md), the keyd key names, the tab terms of each leg, and where keys and state
 * live. Everything here is public: account addresses, public keys and file *paths*. Key material is
 * read only by keyd and by the key-file signers, at runtime, from the paths below.
 */
import { homedir } from 'node:os';
import path from 'node:path';
import { type ContractAddress, contractAddress } from '@opentab/codec';

export const CCD = 1_000_000n;

/** tab_bureau `<13064,0>` (docs/deployments/testnet.json). */
export const BUREAU: ContractAddress = contractAddress(13064n, 0n);

/** Team accounts the run uses (docs/provenance.md). */
export const ACCOUNTS = {
  CI_OWNER: '3bo3GZpLcA5mNakdq8uBndAR2JMk2rxYVAryTa3eh1pUYryBNP',
  CI_WALLET: '4jynW1xpkbChDBbbsSsJTkqzwAZtLvAQemVdLsU5wAiQaPEDF1',
  CI_SELLER_OWNER: '3y72KbTqDiWwxMBo2uu7ytBkEzRgpoyBjLRFmPbQmogM6akNVL',
  CI_SELLER1_WALLET: '4REvxqE1oc48FXfHj6ZTiqHdFxHfmSHP6ry4KC9NjdAvk16gaq',
  CI_SELLER2_WALLET: '3UrRJHiUmYPTpac1m1Uo7kQuR71KLwCG2NBV1hmnAE4zPa6ZEZ',
  SPONSOR: '3DG5CPMm8SX6yFymJBs8C37ijkenDa3irdVF47pcUZ87KEkXrE',
  /** The local facilitator's relay account R (it must differ from the sponsor). */
  SPONSOR2: '3eATHFosYU76oJmETE3PKBmmzVSYJYfFG7QEEu9Rq5dfqwvRXn',
} as const;
export type AccountName = keyof typeof ACCOUNTS;

/** The CI probe agent (docs/deployments/testnet-spikes.json): the buyer. */
export const BUYER = {
  token: 1307n,
  owner: ACCOUNTS.CI_OWNER,
  wallet: ACCOUNTS.CI_WALLET,
  /** Its Active `ccdtab:session-v1` key in CIS-8; keyd is searched for the key with this public key. */
  sessionPublicKey: '059e1ce90a77faefb7118bbd8fbbe495544c22a84804bb831aac71839d5722c1',
} as const;

/** The CI attestor (ci_attestors of <13064,0>); its lines are flagged CI on chain. */
export const CI_ATTESTOR = {
  keyName: 'ci-attestor',
  publicKey: '3c8558ffe8076f9bde49805c9854f15229fd4bdc0f44b5a1d1bd65715fa5e507',
} as const;

export interface SellerDef {
  readonly slug: 'ci-seller-1' | 'ci-seller-2';
  readonly name: string;
  readonly owner: AccountName;
  readonly wallet: AccountName;
  /** keyd key name of its ccdtab:session-v1 key. */
  readonly keyName: string;
  /** The placeholder agent URI: CI agents live under ci.opentab.invalid, never the real domain. */
  readonly agentUri: string;
}

export const SELLERS: readonly [SellerDef, SellerDef] = [
  {
    slug: 'ci-seller-1',
    name: 'opentab-ci-seller-1',
    owner: 'CI_SELLER_OWNER',
    wallet: 'CI_SELLER1_WALLET',
    keyName: 'ci-seller-1',
    agentUri: 'https://ci.opentab.invalid/cards/seller-1.json',
  },
  {
    slug: 'ci-seller-2',
    name: 'opentab-ci-seller-2',
    owner: 'CI_SELLER_OWNER',
    wallet: 'CI_SELLER2_WALLET',
    keyName: 'ci-seller-2',
    agentUri: 'https://ci.opentab.invalid/cards/seller-2.json',
  },
];

/** Price of one upstream call through a tab, microCCD (0.001 CCD). */
export const PRICE = 1_000n;
/** The tab-gates' price table; the seller policy's price_schedule_hash is H(JCS(PRICES)). */
export const PRICES: Readonly<Record<string, string>> = { 'GET /v1/*': PRICE.toString() };
/** The x402 exact price per call at the gates, microCCD (0.05 CCD). */
export const EXACT_PRICE = 50_000n;

/**
 * The CI seller policy: the shortest cycle the contract permits (1 minute, spec §3.7 openTab check
 * 11), so the default leg is quick, and limits sized for CI.
 */
export const SELLER_POLICY = {
  maxTabLimit: 5n * CCD,
  minBuyerTier: 0,
  minBuyerK: 0,
  minCycleMs: 60_000n,
  maxCycleMs: 86_400_000n,
  maxNewTabsPerDay: 200,
  admitBadgeInvalid: true,
} as const;

/** The CI line's terms (T0 base cap 500 CCD; the line stays far below it). */
export const LINE_TERMS = {
  lineLimit: 20n * CCD,
  perSellerMax: 10n * CCD,
  maxCycleMs: 86_400_000n,
  /** How long a new CI line is valid. */
  validForMs: 180n * 86_400_000n,
  /** A line closer to its expiry than this is replaced by a new one. */
  minRemainingMs: 6n * 3_600_000n,
} as const;

/** Tab A: the burst and the on-time settlement (cycle 0, one hour). */
export const HAPPY_TAB = { limit: 2n * CCD, cycleMs: 3_600_000n, maxLanes: 16, calls: 400 } as const;
/** Tab D: the default leg, on the shortest cycle. */
export const DEFAULT_TAB = { limit: 1n * CCD, cycleMs: 60_000n, maxLanes: 4, calls: 8 } as const;

/** Where the runner reads keys and keeps state. Every path is outside the repository. */
export interface Paths {
  /** Browser Wallet key exports (`<NAME>.export`), read by path at runtime. */
  readonly keysDir: string;
  /** keyd key directories (each 0700, key files 0600). */
  readonly buyerKeyDir: string;
  readonly sellerKeyDir: string;
  readonly attestorKeyDir: string;
  /** Durable runner state: keyd lane state, onboarding plans, sockets, per-run stores. */
  readonly stateDir: string;
}

export function defaultPaths(env: NodeJS.ProcessEnv = process.env): Paths {
  const home = homedir();
  return {
    keysDir: env.OPENTAB_KEYS_DIR ?? path.join(home, 'opentab-keys'),
    buyerKeyDir: env.GP_BUYER_KEY_DIR ?? path.join(home, '.opentab', 'keyd-ci'),
    sellerKeyDir: env.GP_SELLER_KEY_DIR ?? path.join(home, '.opentab', 'keyd-ci-sellers'),
    attestorKeyDir: env.GP_ATTESTOR_KEY_DIR ?? path.join(home, '.opentab', 'keyd'),
    stateDir: env.GP_STATE_DIR ?? path.join(home, '.opentab', 'golden-path'),
  };
}

/** The env variable that names an account's key file (CI; SPONSOR2 is the facilitator's relay key). */
export const keyFileVariable = (name: AccountName): string => (name === 'SPONSOR2' ? 'RELAY_KEY_FILE' : `${name}_KEY_FILE`);

/**
 * The key file of a team account: the variable {@link keyFileVariable} names when set (CI:
 * infra/entrypoint.mjs writes the secret to a 0600 file on a tmpfs and sets it), else
 * `<keysDir>/<NAME>.export`.
 */
export function keyFileOf(name: AccountName, env: NodeJS.ProcessEnv, keysDir: string): string {
  const set = env[keyFileVariable(name)];
  if (set !== undefined && set !== '') return set;
  return path.join(keysDir, `${name}.export`);
}
