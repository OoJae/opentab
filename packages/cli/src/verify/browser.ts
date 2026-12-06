/**
 * `opentab/browser`: the part of the verify kit that runs in a browser, for the web app's /verify
 * and /agents pages. It imports @opentab/codec, @concordium/web-sdk, zod and
 * @opentab/registry/browser only: no Node built-in, and not the rest of @opentab/registry (whose
 * SSRF-safe fetch needs Node).
 *
 * - expectRules.ts: the rules for a bundle entry's own transaction and the order they run in
 *   (`verifyTxWith`): an expected rejection with its code and, for a `Flagged` openLine, the owner
 *   flagged at the block before; a ladder step or none; a DRP-1 anchor and its root; an exact
 *   payment to an agent's registry agentWallet; a setAgentURI's URI, hash and pinned badge (through
 *   the context's `badges` port); the sender, amount, tab and line. `verifyTx` runs the same
 *   functions with every kind check.
 * - line.ts: `verifyLine`, the checks `verify demo` runs for each line of a bundle: the openLine
 *   and its commitment, the terms, the ConsentAttestationV1's signature and attestor (allow-listed
 *   in the bureau config at the block before), its CCDVRA and CCDVAA anchors, and the stored line.
 * - nodeReads.ts: the node reads over any web-sdk gRPC client (`NodeVerifyChain`; the CLI's
 *   `GrpcVerifyChain` adds its retries around the same reads), and `txRecordOf`.
 * - agents.ts and agentList.ts: the six checks of `verify agents` for one agent (`verifyAgent`, over
 *   the ports a caller gives: the web app's /agents and /verify read the registry from the node in
 *   the browser and take the card bytes, CIS-8 registrations and hosted verdict its server read),
 *   and OpenTab's agents as docs/deployments/testnet.json lists them.
 *
 * Inside this repository only: the published package exports no library entry points.
 */
export * from './expectRules.js';
export { verifyLine } from './line.js';
export { memoizeChain } from './memo.js';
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
  type BureauModuleHistory,
  MODULE_CHECK,
  type ModuleRun,
  type PinnedModule,
  placeUpgrades,
  standingOf,
  tabOf,
  type UpgradePlacement,
  verifyBureauModule,
  type VerifyContext,
} from './common.js';
export type { ContractCall, TransferOut, TxLookup, TxRecord, VerifyChain } from './chain.js';
export { type Check, type Report, ReportBuilder } from '../report.js';
export {
  CHECK_ACTIVE,
  CHECK_BADGE,
  CHECK_CARD,
  CHECK_REGISTERED,
  CHECK_SIGNATURE,
  CHECK_WALLET,
  type AgentCheckPorts,
  type AgentRegistryReader,
  BADGE_NOT_CHECKED,
  type CardResult,
  verifyAgent,
} from './agents.js';
export { type ListedAgent, listedAgents } from './agentList.js';
export { type HostedBadgeVerdict, HostedUnavailableError, hostedUnavailable } from './hostedVerdict.js';
