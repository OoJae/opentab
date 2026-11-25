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

/** Sends a RegisterData transaction carrying `data` and returns its hash once finalized. */
export interface AnchorSigner {
  anchor(data: Uint8Array): Promise<{ readonly txHash: string }>;
}
