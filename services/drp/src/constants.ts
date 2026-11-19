/**
 * Fixed strings of DRP-1. Each byte-level tag is domain-separated from every ccd-tab/v1 tag.
 */

/** `format` of a DRP-1 pack. */
export const DRP_FORMAT = 'DRP-1';
/** `format` of a DRP-1 case file (the claimant's input). */
export const DRP_CASE_FORMAT = 'DRP-1/case';
/** RegisterData anchor prefix: the anchored data is `"OTDRP1" ‖ root` (38 bytes). */
export const ANCHOR_PREFIX = 'OTDRP1';
/** Domain tag of a salted leaf: `HMAC-SHA256(key, LEAF_TAG ‖ string(path) ‖ string(value))`. */
export const LEAF_TAG = 'OTDRP1/leaf';
/** Prefix bytes of Merkle leaf and inner nodes (second-preimage separation). */
export const MERKLE_LEAF_PREFIX = 0x00;
export const MERKLE_NODE_PREFIX = 0x01;
/** A pack key is 32 random bytes; it never leaves the claimant except towards an Authority. */
export const PACK_KEY_LENGTH = 32;
/** A case names at most this many default reports. */
export const MAX_CASE_REPORTS = 32;
/** Case bodies larger than this are refused before parsing. */
export const MAX_CASE_BYTES = 16 * 1024;
/** Packs larger than this are refused by `verifyPack` before parsing. */
export const MAX_PACK_BYTES = 4 * 1024 * 1024;
/**
 * The default minimum number of distinct owner accounts with proven defaults that makes a
 * "pattern across accounts". It can be raised, never set below 2.
 */
export const DEFAULT_PATTERN_MIN_ACCOUNTS = 2;

/** What a DRP-1 pack is for, stated in every pack. */
export const PURPOSE =
  'DRP-1 complaint pack for a competent Authority about a suspected malpractice pattern across accounts. ' +
  'It is not a debt-collection tool. Every value in it is public Concordium testnet data. ' +
  'Identity disclosure needs an Authority, a court order in the Privacy Guardians’ jurisdiction, ' +
  'two of three Privacy Guardians and the identity provider; nothing in this pack discloses an identity.';
