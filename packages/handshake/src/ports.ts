/**
 * Ports: everything the handshake reads from the chain, the network or a store goes through these
 * small interfaces. `adapters/registry.ts` implements them over @opentab/registry and gRPC; the
 * tests use in-memory fakes.
 *
 * Values use the @opentab/codec types (raw bytes, bigint), exactly as the contracts return them.
 */
import type {
  AgentView,
  ExternalKeyId,
  LineView,
  Registration,
  SellerView,
  Standing,
  StandingKey,
} from '@opentab/codec';

/**
 * Chain reads used by both sides. Every method reads live state (the adapter may cache only where
 * its documentation says so) and throws on any read or parse failure; callers fail closed.
 */
export interface HandshakeChain {
  /** CIS-8004 `agentOf`; `null` when the token does not exist. */
  agentOf(tokenId: bigint): Promise<AgentView | null>;
  /** CIS-8 `ownerOfKey`, as stored (it may be Revoked or hold another form of the key). */
  ownerOfKey(key: ExternalKeyId): Promise<Registration | null>;
  /** tab_bureau `lineOf`. */
  lineOf(lineId: bigint): Promise<LineView | null>;
  /** tab_bureau `sellerOf`. */
  sellerOf(tokenId: bigint): Promise<SellerView | null>;
  /** tab_bureau `standingOf` (all zero for an unknown key). */
  standingOf(key: StandingKey): Promise<Standing>;
  /** Whether both registries still run their pinned modules (spec §3.5); `false` means RegistryChanged. */
  registryModulesOk(): Promise<boolean>;
}

/**
 * A card's A2A signature (spec §2.12): `unsigned`, `valid` (one signature verifies with a key CIS-8
 * binds, Active, to the agent's owner), `unverifiable` (every signature names a key outside CIS-8,
 * such as a stock A2A SDK's: not checked, and never refused) or `invalid` (it carries OpenTab
 * signatures and none stands).
 */
export type CardSignatureStatus = { readonly status: 'unsigned' | 'valid' | 'unverifiable' } | { readonly status: 'invalid'; readonly reason: string };

/** An agent card whose bytes hashed to the agent's on-chain `metadata_hash`. */
export interface VerifiedCard {
  readonly tokenId: bigint;
  /** The parsed card JSON (untrusted content, but authenticated by the registry). */
  readonly json: unknown;
  /** Its signature, when the source checks it; a signature is never required, an invalid one is refused. */
  readonly signature?: CardSignatureStatus;
}

/** Fetches an agent's card from its registered `agent_uri` and checks it against `metadata_hash`. */
export interface CardSource {
  /** `null` when the agent has no card or the card does not match its on-chain hash. Throws on fetch failure. */
  verifiedCard(tokenId: bigint): Promise<VerifiedCard | null>;
}

/** Local badge recomputation (P1): the hosted check-badge rules, evaluated locally. */
export interface BadgeVerifier {
  /**
   * The verdict. Throws when the badge could not be checked (a read failed, or the card at
   * `agent_uri` could not be fetched): the handshake reports that as unavailable, never as an
   * invalid badge, and a caching implementation must not cache it.
   */
  verifyBadge(tokenId: bigint): Promise<{ readonly valid: boolean; readonly issues: readonly string[] }>;
}

/** Identity credential expiry of an account (P1), from `getAccountInfo`. */
export interface CredentialSource {
  /**
   * For each credential on `account`, the first millisecond after it stops being valid (the start
   * of the month after its `validTo` month, UTC). An empty list means no credentials.
   */
  credentialExpiries(account: Uint8Array): Promise<readonly bigint[]>;
}

/** One HTTP exchange of the initiator. */
export interface TransportResponse {
  readonly status: number;
  readonly contentType: string | null;
  readonly body: Uint8Array;
}

export interface TransportOptions {
  readonly timeoutMs: number;
  /** The transport must stop reading and throw once the response exceeds this many bytes. */
  readonly maxBytes: number;
}

/** POSTs a JSON body to the exact URL given and returns the raw response. Throws on network failure. */
export interface HandshakeTransport {
  post(url: string, body: string, options: TransportOptions): Promise<TransportResponse>;
}

export type ReplayVerdict = 'fresh' | 'replay' | 'full';

/**
 * Remembers hello nonces until they expire. `checkAndSet` must be atomic: of two concurrent calls
 * with the same key, at most one gets `fresh`. `full` means the store cannot take another entry,
 * and the hello is refused (fail closed).
 */
export interface ReplayStore {
  checkAndSet(key: string, expiresAtMs: number): ReplayVerdict | Promise<ReplayVerdict>;
}
