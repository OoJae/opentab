/**
 * The feedback a seller posts: the off-chain file (ERC-8004 §Off-Chain Feedback File Structure)
 * as JCS bytes in a `data:application/json;base64,` URI, `feedbackHash = keccak256(bytes)`, and
 * the `giveFeedback` arguments.
 *
 * The bytes are deterministic: the same window, standing and links always give the same file and
 * hash (`createdAt` is the window's end, not the wall clock), which is what makes a post idempotent.
 * The file holds no owner address and no amount; the transaction hashes are already public.
 */
import {
  agentTokenAddress,
  bytesEqual,
  encodeExternalKeyId,
  type ExternalKeyId,
  keccak256,
  parseEvmAddress,
  sha256,
  TESTNET_CIS8004,
  toHex,
} from '@opentab/codec';
import { type AbiValue, encodeCall } from './abi.js';
import {
  AGENT_REGISTRY_ID,
  BASE_SEPOLIA_CAIP2,
  BUREAU_ID,
  CCD_NETWORK,
  CIS8_REF,
  CIS8004_REF,
  CONSENT_KEY,
  MAX_LISTED_SETTLEMENTS,
  MIN_VALUE,
  RULE_TEXT,
  TAG1,
  TAG2,
  VALUE_DECIMALS,
  WINDOW_DAYS,
} from './constants.js';
import { jcsBytes, jsonDataUri } from './jcs.js';
import type { Settlement, StandingResult } from './standing.js';

export interface FeedbackWindow {
  readonly fromMs: bigint;
  readonly toMs: bigint;
  /** The first block with a slot time at or after `fromMs`. */
  readonly fromHeight: bigint;
  /** The last block with a slot time before `toMs`. */
  readonly toHeight: bigint;
  readonly toBlock: string;
}

export interface FeedbackInput {
  readonly agentId: bigint;
  /** The poster (the seller's bound EVM key). */
  readonly clientAddress: string;
  readonly buyerToken: bigint;
  readonly sellerToken: bigint;
  readonly sellerKey: ExternalKeyId;
  readonly window: FeedbackWindow;
  readonly standing: StandingResult;
  /** SHA-256 of the consent value read at `window.toBlock`. */
  readonly consentSha256: string;
}

export interface BuiltFeedback {
  readonly file: FeedbackFile;
  readonly bytes: Uint8Array;
  readonly uri: string;
  readonly hash: Uint8Array;
  readonly value: number;
  /** `giveFeedback(agentId, value, 2, tag1, tag2, "", uri, hash)`. */
  readonly args: readonly AbiValue[];
  readonly calldata: Uint8Array;
}

export interface ListedSettlement {
  readonly tab: string;
  readonly cycle: number;
  readonly tx: string;
  readonly ok: boolean;
}

export interface FeedbackFile {
  readonly agentRegistry: string;
  readonly agentId: number;
  readonly clientAddress: string;
  readonly createdAt: string;
  readonly value: number;
  readonly valueDecimals: number;
  readonly tag1: string;
  readonly tag2: string;
  readonly ccdTab: {
    readonly v: 1;
    readonly network: string;
    readonly bureau: string;
    readonly buyer: { readonly cis8004: string; readonly tokenId: string; readonly badge: string };
    readonly seller: { readonly cis8004: string; readonly tokenId: string; readonly cis8: string; readonly keyId: string };
    readonly window: { readonly from: string; readonly to: string; readonly fromHeight: string; readonly toHeight: string; readonly toBlock: string };
    readonly rules: { readonly minCycles: number; readonly minValue: number; readonly windowDays: number };
    readonly settledCycles: number;
    readonly onTimeAckedCycles: number;
    readonly openDefaults: number;
    readonly defaultsInWindow: number;
    readonly settlements: readonly ListedSettlement[];
    readonly settlementsRoot: string;
    readonly consent: { readonly key: string; readonly valueSha256: string; readonly block: string };
    readonly rule: string;
    readonly verify: string;
  };
}

/** ISO 8601 UTC with seconds precision. */
export const isoSeconds = (ms: bigint): string => new Date(Number(ms)).toISOString().replace(/\.\d{3}Z$/, 'Z');

const listed = (s: Settlement): ListedSettlement => ({ tab: s.tab.toString(), cycle: s.cycle, tx: s.txHash, ok: s.onTime && s.acked });

/** SHA-256 over the JCS list of every settled cycle `{tab, cycle, tx, ok}`, sorted by tab then cycle. */
export function settlementsRoot(settlements: readonly Settlement[]): string {
  const all = [...settlements].sort((a, b) => (a.tab < b.tab ? -1 : a.tab > b.tab ? 1 : a.cycle - b.cycle)).map(listed);
  return toHex(sha256(jcsBytes(all)));
}

/** The newest {@link MAX_LISTED_SETTLEMENTS} settled cycles, newest first. */
export function newestSettlements(settlements: readonly Settlement[]): ListedSettlement[] {
  return [...settlements]
    .sort((a, b) => (a.blockHeight > b.blockHeight ? -1 : a.blockHeight < b.blockHeight ? 1 : a.tab > b.tab ? -1 : a.tab < b.tab ? 1 : b.cycle - a.cycle))
    .slice(0, MAX_LISTED_SETTLEMENTS)
    .map(listed);
}

/** `eip155:84532:<lowercase address>` (CAIP-10). */
export const caip10 = (address: string): string => `${BASE_SEPOLIA_CAIP2}:0x${toHex(parseEvmAddress(address))}`;

/**
 * The feedback for an eligible standing, or null. Null whenever the standing is not eligible or its
 * value is below 95.00 %: no path builds a lower value.
 */
export function buildFeedback(input: FeedbackInput): BuiltFeedback | null {
  const s = input.standing;
  if (!s.eligible || s.value === null || s.value < MIN_VALUE || s.openDefaults !== 0 || s.defaultsInWindow !== 0 || s.settledCycles < s.minCycles) return null;
  if (input.agentId > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError('the ERC-8004 agent id is too large for a JSON number');
  const file: FeedbackFile = {
    agentRegistry: AGENT_REGISTRY_ID,
    agentId: Number(input.agentId),
    clientAddress: caip10(input.clientAddress),
    createdAt: isoSeconds(input.window.toMs),
    value: s.value,
    valueDecimals: VALUE_DECIMALS,
    tag1: TAG1,
    tag2: TAG2,
    ccdTab: {
      v: 1,
      network: CCD_NETWORK,
      bureau: BUREAU_ID,
      buyer: { cis8004: CIS8004_REF, tokenId: input.buyerToken.toString(), badge: agentTokenAddress(TESTNET_CIS8004, input.buyerToken) },
      seller: { cis8004: CIS8004_REF, tokenId: input.sellerToken.toString(), cis8: CIS8_REF, keyId: toHex(encodeExternalKeyId(input.sellerKey)) },
      window: {
        from: isoSeconds(input.window.fromMs),
        to: isoSeconds(input.window.toMs),
        fromHeight: input.window.fromHeight.toString(),
        toHeight: input.window.toHeight.toString(),
        toBlock: input.window.toBlock,
      },
      rules: { minCycles: s.minCycles, minValue: MIN_VALUE, windowDays: WINDOW_DAYS },
      settledCycles: s.settledCycles,
      onTimeAckedCycles: s.onTimeAckedCycles,
      openDefaults: s.openDefaults,
      defaultsInWindow: s.defaultsInWindow,
      settlements: newestSettlements(s.settlements),
      settlementsRoot: settlementsRoot(s.settlements),
      consent: { key: CONSENT_KEY, valueSha256: input.consentSha256, block: input.window.toBlock },
      rule: RULE_TEXT,
      verify: 'opentab verify erc8004 <Base Sepolia transaction hash of this post>',
    },
  };
  const bytes = jcsBytes(file);
  const uri = jsonDataUri(bytes);
  const hash = keccak256(bytes);
  const args: AbiValue[] = [input.agentId, BigInt(s.value), BigInt(VALUE_DECIMALS), TAG1, TAG2, '', uri, hash];
  return { file, bytes, uri, hash, value: s.value, args, calldata: encodeCall('giveFeedback', args) };
}

/** True when two feedback hashes are equal. */
export const sameHash = (a: Uint8Array, b: Uint8Array): boolean => bytesEqual(a, b);
