/**
 * @opentab/keyd: the only process holding OpenTab's session and attestor keys (buyer session key,
 * ed25519 or an EVM secp256k1 key; seller session key, Bureau attestor, CI attestor: ed25519);
 * account keys never enter it. Typed,
 * policy-checked signing with durable lane high-water marks, restore detection, a hash-chained
 * audit log, a Unix-socket daemon and its client, in-process signers for tests, and Concordium
 * account-transaction signers (used in the services' own processes, not in the daemon).
 */
export * from './signer.js';
export { aauthSigningBytes, parseAAuthAuthorities } from './aauth.js';
export * from './statusRequest.js';
export * from './drpRequest.js';
export * from './errors.js';
export * from './roles.js';
export { MAX_ATTESTATION_TTL_MS, MAX_LIMIT_TTL_MS } from './validate.js';
export {
  type KeyInfo,
  KEY_NAME_RE,
  keyFromSecp256k1Secret,
  keyFromSeed,
  keyInfo,
  keyTypeOfId,
  type LoadedKey,
  verifiesUnderKey,
} from './keys/key.js';
export { Ed25519Secret, KEY_TYPES, type KeyType, Secp256k1Secret, type SessionSecret } from './keys/secret.js';
export {
  defaultKeyDir,
  generateKeyFile,
  type GenerateKeyOptions,
  KEY_FILE_FORMAT,
  KEY_FILE_FORMAT_V2,
  keyFilePath,
  loadKeyDir,
  readKeyFile,
} from './keys/keyfile.js';
export { DEFAULT_MAX_SKEW_MS, KeydCore, type KeydCoreOptions, type KeydStatus, type KeydStorage, KEYD_VERSION } from './core.js';
export {
  FRESH_REREAD_WITHIN_MS,
  type LaneSyncResult,
  PolicyEngine,
  type PolicyEngineOptions,
  type PruneResult,
  tabExposure,
  type VoucherSpend,
} from './policy/engine.js';
export {
  ALERT_TIMEOUT_MS,
  AlertLedger,
  type AlertKind,
  alertRequest,
  alertText,
  closeLineUrl,
  DEFAULT_ALERT_THRESHOLDS,
  DEFAULT_ALERT_WEB_URL,
  isNtfyHost,
  MAX_ALERTS_IN_FLIGHT,
  parseAlertThresholds,
  type SpendAlert,
  SpendAlerts,
  type SpendAlertsOptions,
  type SpendObserver,
} from './alerts.js';
export { cycleOf, MAX_VOUCHER_AHEAD_MS, planClose, planResync, planVoucher } from './policy/rules.js';
export { isRestoreFlag, MAX_SUPERSEDED, RESTORE_FLAG_RE } from './policy/state.js';
export {
  FileStateStore,
  type FileStateStoreOptions,
  type LoadedState,
  MAX_STATE_BYTES,
  MemoryStateStore,
  NO_STATE_REASON,
  RESTORE_FLAG_EXAMPLE,
  type StateStore,
} from './policy/store.js';
export { StaticTabDirectory, type TabDirectory, type TabLookupOptions, type TabTerms } from './policy/tabs.js';
export {
  AUDIT_GENESIS_HASH,
  AUDIT_ROTATE_BYTES,
  type AuditChainResult,
  type AuditEntry,
  type AuditHead,
  type AuditRecord,
  type AuditSegment,
  type AuditSink,
  type AuditVerifyResult,
  auditEntryHash,
  FileAuditLog,
  type FileAuditLogOptions,
  MAX_AUDIT_BYTES,
  MemoryAuditLog,
  sealedSegmentPath,
  sealedSegments,
  verifyAuditChain,
  verifyAuditLog,
  verifyAuditText,
} from './audit/log.js';
export * from './signers.js';
export * from './local.js';
export { KeydServer, type KeydServerOptions } from './rpc/server.js';
export { DEFAULT_KEYD_TIMEOUT_MS, KeydClient, type KeydClientOptions } from './rpc/client.js';
export { MAX_MESSAGE_BYTES, RPC_METHODS, type RpcMethod } from './rpc/protocol.js';
export { BureauTabDirectory, type BureauGrpcClient, type BureauTabDirectoryOptions } from './chain/bureauTabDirectory.js';
export { isRateLimited, isTransientNodeError, ReadRetry, type ReadRetryOptions } from './chain/retry.js';
export {
  DEFAULT_PRUNE_INTERVAL_MS,
  MIN_PRUNE_INTERVAL_MS,
  type DaemonConfig,
  daemonConfigFromEnv,
  defaultSocketPath,
  KEYD_GRPC_CHANNEL_OPTIONS,
  type RunningDaemon,
  type StartDaemonOptions,
  startDaemon,
} from './daemon.js';
export { KeyFileAccountSigner } from './account/keyFileSigner.js';
export { CcdSignerAccountSigner, type CcdSignerOptions } from './account/ccdSigner.js';
export { type McpToolClient, type McpToolResult, McpStdioClient, type McpStdioOptions } from './account/mcpStdio.js';
export { transactionDigest, unsignedTransactionHex } from './account/transaction.js';
export {
  destroyWallet,
  type LoadedWallet,
  loadWalletExport,
  parseWalletExport,
  type WalletKey,
  type WalletLoadOptions,
} from './account/walletExport.js';
export { type AgentWalletProof, type AgentWalletProofInput, agentWalletProof } from './account/agentWalletProof.js';
