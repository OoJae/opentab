/**
 * The ports Scout reads the world through. Each has a live implementation in another OpenTab
 * package (named below) and a fake in the tests.
 */
import type { IndexerClient } from '@opentab/indexer-client';
import type { CardFetch, HostedRegistry, RegistryReader } from '@opentab/registry';

/** Chain reads: `RegistryReader` over gRPC (agentOf, CIS-8 ownerOfKey, getAccountInfo evidence). */
export type ChainReader = Pick<RegistryReader, 'agentOf' | 'ownerOfKey' | 'accountEvidence'>;

/** The free indexer / standing API: `IndexerClient` from @opentab/indexer-client. */
export type IndexerPort = Pick<IndexerClient, 'agents' | 'seller' | 'standing'>;

/** SSRF-safe card fetch: `fetchAgentCard` from @opentab/registry. Never throws. */
export type CardFetcher = (uri: string) => Promise<CardFetch>;

/** The hosted check-badge (cross-check only): `HostedRegistry` from @opentab/registry. */
export type HostedBadges = Pick<HostedRegistry, 'checkBadge'>;

/** Notary's lint of an agent's card: the free pass/fail lint, or the detailed one Scout bought. */
export interface NotaryLint {
  readonly pass: boolean;
  /** Issue texts from Notary (untrusted: quote before showing a model). */
  readonly issues: readonly string[];
  /** Bought from Notary's detailed lint: failed rules carry their messages. */
  readonly detailed?: true;
}

export interface NotaryPort {
  lint(token: bigint): Promise<NotaryLint>;
}

/** An anchor transaction the node took: its hash and when it expires (ms since the epoch). */
export interface SentAnchor {
  readonly txHash: string;
  readonly expiresAt: number;
}

/** What became of an anchor transaction sent earlier. */
export type AnchorOutcome = 'finalized' | 'failed' | 'pending' | 'absent';

/** Sends a RegisterData transaction carrying `data` and returns its hash once finalized. */
export interface AnchorSigner {
  /** `onSent` runs once the node took the transaction, before the wait for its finalization. */
  anchor(data: Uint8Array, opts?: { readonly onSent?: (sent: SentAnchor) => Promise<void> | void }): Promise<{ readonly txHash: string }>;
  /**
   * The outcome of an anchor sent earlier: finalized (and successful), failed, still pending in the
   * node, or absent (the node does not know it). Absent: the anchor is not checked before a new one.
   */
  outcome?(txHash: string): Promise<AnchorOutcome>;
}
