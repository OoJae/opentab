/**
 * opentab: the OpenTab CLI. The verify kit (`opentab verify …`) re-checks OpenTab transactions,
 * lines, tabs, settlements, receipt logs and whole evidence bundles from public chain data; the
 * other commands onboard agents (`init`), manage lines and tabs, ask the Notary for card repairs
 * and print tab-gate configuration.
 */
export * from './bundle.js';
export { cliConfig, type CliConfig, TESTNET_ANCHOR_ACCOUNT, TESTNET_BUREAU } from './config.js';
export { CliError } from './errors.js';
export { type CliIo, processIo } from './io.js';
export { type Check, errorReport, type Report, ReportBuilder, renderReport, reportJson } from './report.js';
export { runCli, USAGE } from './cli.js';
export type { CommandEnv } from './commands/env.js';
export type { SettleOutcome, SettleRequest, TabSettler } from './commands/tab.js';
export { liveEnv } from './live.js';
export { HttpIndexer, type IndexedBureauEvent, type IndexerPort } from './indexer.js';
export type { ContractCall, TransferOut, TxLookup, TxRecord, VerifyChain } from './verify/chain.js';
export { GrpcVerifyChain, txRecordOf, type VerifyGrpc } from './verify/grpc.js';
export type { PinnedBadgeCheck, PinnedBadgeVerdict, PinnedCard, VerifyContext } from './verify/common.js';
export { type HostedBadgeVerdict, hostedCheckBadge } from './verify/hostedBadge.js';
export { nodePinnedBadge } from './verify/pinnedBadge.js';
export { pinnedVerdict, registryAgentView } from './verify/pinnedBadgeLive.js';
export { verifySettlement } from './verify/settlement.js';
export { verifyLine } from './verify/line.js';
export { verifyTab } from './verify/tab.js';
export { inferKind, verifyTx } from './verify/tx.js';
export { verifyReceipts } from './verify/receipts.js';
export { type DemoOptions, verifyDemo } from './verify/demo.js';
