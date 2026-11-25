/**
 * @opentab/keyd: the only process holding OpenTab's hot non-treasury keys (buyer session key,
 * seller session key, Bureau attestor, CI attestor). Typed, policy-checked signing with durable
 * lane high-water marks, restore detection, a hash-chained audit log, a Unix-socket daemon and
 * its client, in-process signers for tests, and Concordium account-transaction signers.
 */
export * from './signer.js';
export * from './statusRequest.js';
export * from './drpRequest.js';
export * from './errors.js';
export * from './roles.js';
export { MAX_LIMIT_TTL_MS } from './validate.js';
export { type KeyInfo, KEY_NAME_RE, keyFromSeed, keyInfo, type LoadedKey } from './keys/key.js';
export { Ed25519Secret } from './keys/secret.js';
export { defaultKeyDir, generateKeyFile, KEY_FILE_FORMAT, keyFilePath, loadKeyDir, readKeyFile } from './keys/keyfile.js';
export { DEFAULT_MAX_SKEW_MS, KeydCore, type KeydCoreOptions, type KeydStatus, KEYD_VERSION } from './core.js';
export { type LaneSyncResult, PolicyEngine, type PolicyEngineOptions } from './policy/engine.js';
export { cycleOf, planClose, planResync, planVoucher } from './policy/rules.js';
export { FileStateStore, type LoadedState, MemoryStateStore, type StateStore } from './policy/store.js';
export { StaticTabDirectory, type TabDirectory, type TabLookupOptions, type TabTerms } from './policy/tabs.js';
export {
  AUDIT_GENESIS_HASH,
  type AuditEntry,
  type AuditHead,
  type AuditRecord,
  type AuditSink,
  type AuditVerifyResult,
  auditEntryHash,
  FileAuditLog,
  MemoryAuditLog,
  verifyAuditLog,
  verifyAuditText,
} from './audit/log.js';
export * from './signers.js';
export * from './local.js';
export { KeydServer, type KeydServerOptions } from './rpc/server.js';
export { KeydClient, type KeydClientOptions } from './rpc/client.js';
export { MAX_MESSAGE_BYTES, RPC_METHODS, type RpcMethod } from './rpc/protocol.js';
export { BureauTabDirectory, type BureauGrpcClient, type BureauTabDirectoryOptions } from './chain/bureauTabDirectory.js';
export { isRateLimited, isTransientNodeError, ReadRetry, type ReadRetryOptions } from './chain/retry.js';
export { type DaemonConfig, daemonConfigFromEnv, defaultSocketPath, type RunningDaemon, startDaemon } from './daemon.js';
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
