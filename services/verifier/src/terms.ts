/**
 * Decoding a line's `LineTermsV1` and deriving what its eligibility proof must be bound to:
 * `contextString = hex(terms_hash)` and `resourceId` = the buyer agent token's CAIP-19 id (spec §2.1).
 */
import {
  accountAddressToBase58,
  agentCaip19,
  bytesEqual,
  caip2FromGenesis,
  type ContractAddress,
  contractAddressEqual,
  fromHex,
  type LineTermsV1,
  LineTermsV1Codec,
  TESTNET_CIS8004,
  termsHash,
  toHex,
} from '@opentab/codec';
import { refuse, VerifierError } from './errors.js';

export const LINE_TERMS_LENGTH = 184;
/** Latest `valid_until` accepted: the end of year 9998, the last date a `YYYYMMDD` statement can hold. */
export const MAX_VALID_UNTIL_MS = BigInt(Date.UTC(9998, 11, 31, 23, 59, 59, 999));

export interface DecodedTerms {
  readonly terms: LineTermsV1;
  readonly termsHash: Uint8Array;
  /** hex(terms_hash): the proof's ContextString. */
  readonly contextString: string;
  /** CAIP-19 id of the buyer agent token: the proof's ResourceID. */
  readonly resourceId: string;
  /** The owner account, base58. */
  readonly owner: string;
}

/** Decodes hex `LineTermsV1` bytes (tag included). Throws `bad_terms`. */
export function decodeTerms(hex: string): DecodedTerms {
  let terms: LineTermsV1;
  try {
    terms = LineTermsV1Codec.decode(fromHex(hex, LINE_TERMS_LENGTH));
  } catch {
    throw new VerifierError('bad_terms', 400, 'terms must be the hex of a LineTermsV1 message');
  }
  const hash = termsHash(terms);
  return {
    terms,
    termsHash: hash,
    contextString: toHex(hash),
    resourceId: agentCaip19(caip2FromGenesis(terms.genesis), TESTNET_CIS8004, terms.buyerToken),
    owner: accountAddressToBase58(terms.owner),
  };
}

export interface TermsDomain {
  readonly genesis: Uint8Array;
  readonly bureau: ContractAddress;
}

/**
 * Checks the terms' domain and dates: this network and bureau, a positive limit, and `now` before
 * both `expiry` (openLine must land before it) and `valid_until`.
 */
export function checkTerms(decoded: DecodedTerms, domain: TermsDomain, nowMs: number): void {
  const { terms } = decoded;
  if (!bytesEqual(terms.genesis, domain.genesis) || !contractAddressEqual(terms.bureau, domain.bureau)) {
    throw refuse('wrong_domain', 'the terms name another network or bureau');
  }
  if (terms.lineLimit <= 0n) throw refuse('bad_terms', 'the line limit must be positive');
  if (terms.validUntil > MAX_VALID_UNTIL_MS) throw refuse('bad_terms', 'valid_until is too far in the future');
  const now = BigInt(nowMs);
  if (now >= terms.expiry || now >= terms.validUntil) throw refuse('terms_expired', 'the terms have expired');
}
