/**
 * Identifiers of the `batch-settlement` scheme on Concordium (spec/scheme_batch_settlement_concordium.md).
 */
import type { Network } from '@x402/core/types';

/** The x402 scheme name, as the upstream generic `batch-settlement` specification defines it. */
export const BATCH_SETTLEMENT = 'batch-settlement';

/** `extra.binding` of every requirement of this binding: the wire formats of spec/ccd-tab-v1.md. */
export const CCD_TAB_BINDING = 'ccd-tab/v1';

/** CAIP-2 id of Concordium testnet: `ccd:` and the first 16 bytes of the genesis hash, hex. */
export const CONCORDIUM_TESTNET: Network = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';

/** CAIP-2 id of Concordium mainnet. */
export const CONCORDIUM_MAINNET: Network = 'ccd:9dd9ca4d19e9393877d2c44b70f89acb';

/** The CAIP family the facilitator scheme groups its signers under. */
export const CONCORDIUM_CAIP_FAMILY = 'ccd:*';

/** Native CCD as an x402 asset id; amounts are microCCD (6 decimals). */
export const CCD_ASSET = 'CCD';
export const CCD_DECIMALS = 6;

/** `payload.type` of a redemption payload (facilitator `settle` only). */
export const REDEEM_PAYLOAD_TYPE = 'redeem';

/** The non-terminal x402 settle failure that carries a broadcast transaction hash. */
export const SETTLEMENT_PENDING = 'settlement_pending';

/**
 * Error codes a seller answers before it admits a voucher (spec §4 and @opentab/seller): a voucher
 * refused with one of these never reached the seller's books, so the buyer may rewind its lane.
 * Every other refusal without a receipt leaves the lane unknown until a resync.
 */
export const PRE_ADMISSION_CODES: ReadonlySet<string> = new Set([
  'malformed_payment',
  'payment_required',
  'unsupported_scheme',
  'wrong_network',
  'wrong_domain',
  'request_hash_mismatch',
  'voucher_stale',
  'unknown_tab',
  'wrong_seller',
  'lane_out_of_range',
  'key_not_bound',
  'bad_signature',
  'max_price_too_low',
  'lane_out_of_sync',
  'lane_busy',
  'voucher_conflict',
  'past_due',
  'request_too_large',
  'chain_unavailable',
  'price_unavailable',
  // check_spend NoGo reasons (spec §3.9), snake_case
  'tab_not_active',
  'line_not_active',
  'line_expired',
  'owner_defaulted',
  'registry_changed',
  'agent_revoked',
  'owner_changed',
  'key_revoked_or_displaced',
  'seller_not_active',
  'over_limit',
]);
