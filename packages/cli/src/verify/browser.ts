/**
 * `opentab/browser`: the part of the verify kit that runs in a browser, for the web app's /verify
 * page. It imports @opentab/codec, @concordium/web-sdk and zod only: no Node built-in and no
 * @opentab/registry (whose SSRF-safe fetch needs Node).
 *
 * - expectRules.ts: the rules for a bundle entry's own transaction and the order they run in
 *   (`verifyTxWith`): an expected rejection with its code and, for a `Flagged` openLine, the owner
 *   flagged at the block before; a ladder step or none; a DRP-1 anchor and its root; an exact
 *   payment to an agent's registry agentWallet; a setAgentURI's URI, hash and pinned badge (through
 *   the context's `badges` port); the sender, amount, tab and line. `verifyTx` runs the same
 *   functions with every kind check.
 * - nodeReads.ts: the node reads over any web-sdk gRPC client (`NodeVerifyChain`; the CLI's
 *   `GrpcVerifyChain` adds its retries around the same reads), and `txRecordOf`.
 *
 * Inside this repository only: the published package exports no library entry points.
 */
export * from './expectRules.js';
export { NodeVerifyChain, type ReadFn, txRecordOf, type VerifyGrpc } from './nodeReads.js';
export {
  attempt,
  bureauCall,
  bureauEvents,
  ccd,
  finalizedTx,
  HASH_RE,
  lineOf,
  type PinnedBadgeCheck,
  type PinnedBadgeVerdict,
  type PinnedCard,
  standingOf,
  tabOf,
  type VerifyContext,
} from './common.js';
export type { ContractCall, TransferOut, TxLookup, TxRecord, VerifyChain } from './chain.js';
export { type Check, type Report, ReportBuilder } from '../report.js';
