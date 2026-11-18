/**
 * Network constants (spec §1.1), domain tags (spec §2, §5) and names.
 */
import { type ContractAddress, contractAddress } from './address.js';
import { fromHex } from './bytes.js';

export const TESTNET_GENESIS_HEX = '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796';
/** CAIP-2 / x402 network id of Concordium testnet. */
export const TESTNET_CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
/** CIS-8004 Agent Registry on testnet. */
export const TESTNET_CIS8004: ContractAddress = contractAddress(12802n, 0n);
export const TESTNET_CIS8004_MODULE_HEX = '0e57473715d1c2a364fa626b8783688db32b7fac9d0e2fc97043da91e1a7d3eb';
/** CIS-8 External Key Registry on testnet. */
export const TESTNET_CIS8: ContractAddress = contractAddress(12801n, 0n);
export const TESTNET_CIS8_MODULE_HEX = '3236c12fade1b559935906df2e0e43a372234eac5d40599d6e6cb12cdd6b9afd';

/** A fresh copy of the testnet genesis hash (32 bytes). */
export function testnetGenesis(): Uint8Array {
  return fromHex(TESTNET_GENESIS_HEX, 32);
}

export const CIS8004_CONTRACT_NAME = 'CIS-8004';
export const CIS8_CONTRACT_NAME = 'CIS-8';
export const BUREAU_CONTRACT_NAME = 'tab_bureau';

/** Domain tags: raw ASCII, no length prefix. Every signed message starts with one. */
export const DOMAIN_TAGS = Object.freeze({
  lineTerms: 'CCD-TAB/v1/line',
  consent: 'CCD-TAB/v1/consent',
  tabAgreement: 'CCD-TAB/v1/tab',
  voucher: 'CCD-TAB/v1/voucher',
  receipt: 'CCD-TAB/v1/receipt',
  close: 'CCD-TAB/v1/close',
  closeAck: 'CCD-TAB/v1/close-ack',
  report: 'CCD-TAB/v1/report',
  limit: 'CCD-TAB/v1/limit',
  hello: 'CCD-TAB/v1/hello',
  accept: 'CCD-TAB/v1/accept',
} as const);

/** CIS-8 bindings of OpenTab keys (spec §1.2). */
export const SESSION_KEY_NAMESPACE = 'ccdtab:session-v1';
export const ATTESTOR_KEY_NAMESPACE = 'ccdtab:attestor-v1';
export const KEY_TYPE_ED25519 = 'ed25519';
/** Raw ed25519 over the CIS-8 canonical bytes. */
export const PROOF_SCHEME_SOLANA_ED25519 = 'solana-ed25519';

/** Lane limit from the spec (`Config.max_lanes` = 16). */
export const MAX_LANES = 16;
/** `reportDefault` carries at most this many vouchers (one per lane). */
export const MAX_REPORT_VOUCHERS = 16;

/** Credit tiers (ConsentAttestationV1.tier). */
export const TIER = Object.freeze({ T0: 0, T1: 1, T2: 2 } as const);
export type Tier = (typeof TIER)[keyof typeof TIER];
