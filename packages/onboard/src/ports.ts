/**
 * Ports: everything onboarding reads from or sends to the outside world. `adapters/` holds the
 * real implementations (web-sdk gRPC, the hosted registry MCP, key files, keyd key files, an
 * SSRF-safe card fetch); the tests use fakes.
 */
import type { AgentWalletProof, AgentWalletProofInput } from '@opentab/keyd';
import type { AgentCardSignatureJson, ContractAddress, ExternalKeyId, SellerView } from '@opentab/codec';
import type { AgentView } from '@opentab/registry';

/** One contract update, as dry-run and as sent. */
export interface ContractUpdate {
  /** Base58 sender (and dry-run invoker). */
  readonly sender: string;
  readonly contract: ContractAddress;
  /** `<contract name>.<entrypoint>`. */
  readonly receiveName: string;
  readonly parameter: Uint8Array;
  /** Attached microCCD. */
  readonly amount: bigint;
}

export type DryRunResult =
  | { readonly ok: true; readonly usedEnergy: bigint }
  | { readonly ok: false; readonly rejectCode: number | null; readonly reason: string };

/** Logged events of one contract inside a finalized transaction. */
export interface ContractEventLog {
  readonly contract: ContractAddress;
  /** Raw event bytes, in order. */
  readonly events: readonly Uint8Array[];
}

export interface TxOutcome {
  readonly txHash: string;
  readonly blockHash: string;
  /** False when the transaction was rejected. */
  readonly ok: boolean;
  readonly sender: string;
  readonly rejectReason: string | null;
  readonly rejectCode: number | null;
  readonly contractEvents: readonly ContractEventLog[];
}

export type TxStatus = 'absent' | 'received' | 'committed' | 'finalized';

/** Read-only chain access plus raw block-item submission. */
export interface OnboardChain {
  /** Fails unless the node is on testnet. */
  assertTestnet(): Promise<void>;
  agentOf(tokenId: bigint): Promise<AgentView | null>;
  agentWalletNonce(tokenId: bigint): Promise<bigint | null>;
  /** CIS-8 `ownerOfKey` for the exact key id: the owner and status, or null when never bound. */
  ownerOfKey(key: ExternalKeyId): Promise<{ readonly owner: string; readonly status: 'Active' | 'Revoked' } | null>;
  sellerOf(bureau: ContractAddress, tokenId: bigint): Promise<SellerView | null>;
  /** Available balance, microCCD. */
  balance(address: string): Promise<bigint>;
  nextNonce(address: string): Promise<bigint>;
  dryRun(update: ContractUpdate): Promise<DryRunResult>;
  /** Sends a signed block item (hex); returns its hash. Re-sending the same item is harmless. */
  send(blockItemHex: string): Promise<string>;
  status(txHash: string): Promise<TxStatus>;
  waitForFinalization(txHash: string, timeoutMs: number): Promise<TxOutcome>;
}

/** The hosted Agent Registry MCP: one tool call with `network: "testnet"`, payload parsed as JSON. */
export interface RegistryMcp {
  call(tool: string, args: Readonly<Record<string, unknown>>): Promise<unknown>;
  /** Hosted check-badge verdict for a badge. */
  checkBadge(badge: string): Promise<{ readonly badgeValid: boolean; readonly issues: readonly string[] }>;
}

/** A signed account transaction ready to send. */
export interface SignedBlockItem {
  readonly txHash: string;
  readonly blockItemHex: string;
}

/** Signs owner transactions (key-file mode). */
export interface OwnerSigner {
  readonly address: string;
  /** Builds and signs a V0 UpdateContract from `update.sender` (which must be this account). */
  signUpdate(update: ContractUpdate, opts: { readonly energy: bigint; readonly nonce: bigint; readonly expiry: bigint }): Promise<SignedBlockItem>;
}

/** The agent wallet's one-time raw ed25519 proof over the 162-byte setAgentWallet message. */
export interface WalletProver {
  readonly address: string;
  prove(input: AgentWalletProofInput): Promise<AgentWalletProof>;
}

/** A session (or attestor) key held in keyd's key directory. */
export interface SessionKeyInfo {
  readonly name: string;
  /** 32 bytes (ed25519), or 33 (compressed secp256k1, an EVM buyer session key). */
  readonly publicKey: Uint8Array;
  readonly keyId: ExternalKeyId;
}

/** Which key {@link SessionKeys.ensure} is asked for. */
export interface SessionKeyRequest {
  /** Refuse to generate: the key must already be in keyd's directory. */
  readonly mustExist: boolean;
  /** `secp256k1` for an EVM buyer session key (spec §1.2); absent or `ed25519` for an ed25519 key. */
  readonly keyType?: 'ed25519' | 'secp256k1';
  /** The `eip155:<chain id>` namespace of an EVM key; given only with `keyType: 'secp256k1'`. */
  readonly namespace?: string;
}

export interface SessionKeys {
  /**
   * The key `name`, generated for `role` when absent unless `mustExist`. A key of another type
   * than the one asked for (or an EVM key under another namespace) is refused (`key_mismatch`).
   */
  ensure(name: string, role: SessionKeyRole, opts: SessionKeyRequest): Promise<SessionKeyInfo>;
  /**
   * The key's CIS-8 proof over the canonical bytes, in the key's scheme: its raw ed25519 signature
   * (`solana-ed25519`, 64 bytes) for an ed25519 key, the `ethereum-personal-sign` proof (65 bytes
   * `r‖s‖v`) for an EVM key, which signs only its own binding.
   */
  signCis8(name: string, canonical: Uint8Array): Promise<Uint8Array>;
  /**
   * The agent's A2A card signature by the key (spec §2.12), through keyd's typed `signCard`: keyd
   * checks the card and builds the JWS signing input itself.
   */
  signCard(name: string, card: Readonly<Record<string, unknown>>): Promise<AgentCardSignatureJson>;
}

export type SessionKeyRole = 'buyer' | 'seller' | 'attestor' | 'ci-attestor';

/** Where built cards are written for hosting. */
export interface CardStore {
  /** Stores `bytes` (content hash `sha256`); returns where it went (a path or URL), for the report. */
  put(sha256: string, bytes: Uint8Array): Promise<string>;
}

/** Fetches a hosted card (SSRF-safe). Never throws. */
export interface CardFetcher {
  fetch(url: string): Promise<{ readonly ok: true; readonly body: Uint8Array } | { readonly ok: false; readonly error: string }>;
}

/** A line of progress for the operator (no secrets). */
export type OnboardLog = (event: { readonly step: string; readonly message: string; readonly txHash?: string }) => void;
