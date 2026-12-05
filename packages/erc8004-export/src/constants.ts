/**
 * The ERC-8004 registries OpenTab exports to, the Concordium contracts it reads from, and the
 * rules of the export.
 *
 * Registries: the official ERC-8004 deployment on Base Sepolia
 * (https://github.com/erc-8004/erc-8004-contracts, README "Base Sepolia", at commit b9e466c250),
 * both ERC-1967 proxies whose `getVersion()` answered "2.0.0" on 5 Dec 2026. The proxies are
 * upgradeable by their owner, so every run checks the chain id and both versions first and stops
 * on any other answer.
 */
import { BASE_SEPOLIA_CAIP2, BASE_SEPOLIA_CHAIN_ID, type ContractAddress, contractAddress, TESTNET_CAIP2, TESTNET_CIS8, TESTNET_CIS8004 } from '@opentab/codec';

export { BASE_SEPOLIA_CAIP2, BASE_SEPOLIA_CHAIN_ID };

export const IDENTITY_REGISTRY = '0x8004A818BFB912233c491871b3d84c89A494BD9e';
export const REPUTATION_REGISTRY = '0x8004B663056A597Dffe9eCcC1965A193B7388713';
/** `getVersion()` of both registries: anything else stops the export. */
export const REGISTRY_VERSION = '2.0.0';
/** `{namespace}:{chainId}:{identityRegistry}`, as the feedback and registration files name it. */
export const AGENT_REGISTRY_ID = `${BASE_SEPOLIA_CAIP2}:${IDENTITY_REGISTRY}`;
export const REPUTATION_REGISTRY_ID = `${BASE_SEPOLIA_CAIP2}:${REPUTATION_REGISTRY}`;
export const DEFAULT_RPC_URL = 'https://sepolia.base.org';
/**
 * A Base Sepolia block from 5 Dec 2026, before any OpenTab posting key had sent a transaction (all
 * three had nonce 0 at block 67,874,840). Scans for OpenTab's own NewFeedback logs start here.
 */
export const FIRST_POST_BLOCK = 67_870_000n;

/** The tab_bureau instance on testnet (docs/deployments/testnet.json). */
export const BUREAU: ContractAddress = contractAddress(13064n, 0n);
export const CCD_NETWORK = TESTNET_CAIP2;
const id = (c: ContractAddress): string => `${c.index}.${c.subindex}`;
export const CIS8004_REF = id(TESTNET_CIS8004);
export const CIS8_REF = id(TESTNET_CIS8);
/** `ccd:<genesis prefix>:12802.0`: the CIS-8004 registry, in the form Scout's card already uses. */
export const CCD_AGENT_REGISTRY_ID = `${TESTNET_CAIP2}:${CIS8004_REF}`;
export const BUREAU_ID = `${TESTNET_CAIP2}:${id(BUREAU)}`;

/** The CIS-8004 on-chain metadata key of the buyer owner's consent. */
export const CONSENT_KEY = 'opentab.erc8004/v1';
/** The largest consent value accepted. */
export const MAX_CONSENT_BYTES = 400;

export const TAG1 = 'paymentReliability';
export const TAG2 = 'month';
export const VALUE_DECIMALS = 2;
/** 100.00 %. */
export const FULL_VALUE = 10_000;
/** 95.00 %: nothing lower is ever posted. */
export const MIN_VALUE = 9_500;
export const DEFAULT_MIN_CYCLES = 3;
export const WINDOW_DAYS = 30;
export const DAY_MS = 86_400_000n;
export const WINDOW_MS = BigInt(WINDOW_DAYS) * DAY_MS;
/** The newest settlements listed in a feedback file; `settlementsRoot` covers all of them. */
export const MAX_LISTED_SETTLEMENTS = 8;

/** OpenTab's agents on testnet (docs/deployments/testnet.json). */
export const AGENT_TOKENS = Object.freeze({ scout: 1492n, meter: 1494n, notary: 1495n } as const);
export type AgentSlug = keyof typeof AGENT_TOKENS;
export const SELLER_SLUGS = ['meter', 'notary'] as const;
export type SellerSlug = (typeof SELLER_SLUGS)[number];

/**
 * What the poster may send: chain 84532 only, to the Reputation Registry only, `giveFeedback` or
 * `revokeFeedback` only, no value, at most 800k gas and 1 gwei per gas.
 */
export const POSTER_LIMITS = Object.freeze({
  chainId: BASE_SEPOLIA_CHAIN_ID,
  maxGas: 800_000n,
  maxFeePerGas: 1_000_000_000n,
});

/** The rule a feedback file states, word for word. */
export const RULE_TEXT =
  "Posted only with the buyer owner's on-chain consent, with at least rules.minCycles settled cycles in the window, no open default and no default in the window, and an on-time acknowledged share of at least 95.00%. Silence is not a negative signal.";
