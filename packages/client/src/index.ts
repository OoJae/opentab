/**
 * @opentab/client: the buyer SDK of ccd-tab/v1. Opens tabs (handshake, then a sponsored openTab
 * from the buyer wallet), pays calls with VoucherV1 on up to 16 lanes and verifies every ReceiptV1
 * before a lane moves on, resyncs lanes from corrective snapshots, and settles once per cycle
 * (CloseVoucherV1, CloseAckV1, a sponsored settleTab through the facilitator's /redeem).
 */
export * from './errors.js';
export type * from './ports.js';
export * from './wire.js';
export * from './receipts.js';
export { FRESH_LANE, headOf, type LaneHead, Lanes } from './lanes.js';
export { energyWithMargin, type SelfPaidUpdate, signSelfPaidUpdate, signSponsoredUpdate, sponsoredRequestKey, type SponsoredUpdate } from './tx.js';
export { type ReconcileOptions, SponsoredSender, type SponsoredSenderOptions, UNRESOLVED_CODES } from './sponsored.js';
export { cycleAt, type SettleOptions, type Settlement, Tab, type TabDeps, type TabSigner, type TabStatus } from './tab.js';
export { type OpenedTab, OpenTabClient, type OpenTabClientOptions, type OpenTabRequest } from './client.js';
export {
  type CountedTab,
  type OpenTabAsk,
  type OpenTabFacts,
  type OpenTabPlan,
  type OpenTabReads,
  type OpenTabRefusal,
  openTabRefused,
  planOpenTab,
  readOpenTabFacts,
} from './room.js';
export {
  CCD_ASSET,
  DEFAULT_MAX_EXACT_AMOUNT,
  EXACT_SCHEME,
  exactOffer,
  type ExactPayment,
  type ExactPaymentInfo,
  ExactPayer,
  type ExactPayerOptions,
  type ExactPurchase,
  type ExactRequest,
} from './exact.js';
export { type ClientGrpc, GrpcClientChain, type GrpcClientChainOptions } from './adapters/grpc.js';
export { HttpFacilitator, type HttpFacilitatorOptions } from './adapters/facilitator.js';
