/**
 * Where Meter's data comes from. The indexer (services/indexer, through @opentab/indexer-client)
 * serves everything; a registry fallback reads single records straight from the chain when the
 * indexer cannot answer. Every answer says which source it came from.
 */
import type { AgentDetail, AgentSummary, Cis8Key, Page, Standing, WalletHistory } from '@opentab/indexer-client';

/** An agent read straight from CIS-8004 `agentOf` (no history: the chain keeps only the current record). */
export interface ChainAgent {
  readonly token: string;
  readonly owner: string;
  readonly agentWallet: string | null;
  readonly uri: string | null;
  readonly metadataHash: string | null;
  readonly status: 'Active' | 'Revoked';
  readonly registeredAt: string;
  readonly revokedAt: string | null;
}

/** A key read straight from CIS-8 `ownerOfKey`. */
export interface ChainKey {
  readonly namespace: string;
  readonly keyType: string;
  readonly keyId: string;
  readonly owner: string;
  readonly status: 'Active' | 'Revoked';
  readonly proofScheme: string;
  readonly lastUpdatedAt: string;
}

export type AgentRecord =
  | { readonly source: 'indexer'; readonly agent: AgentDetail }
  | { readonly source: 'registry'; readonly agent: ChainAgent };

export type KeyRecord = { readonly source: 'indexer'; readonly key: Cis8Key } | { readonly source: 'registry'; readonly key: ChainKey };

/** Filters of an agent list (the indexer's `GET /v1/agents`). */
export interface AgentFilter {
  readonly status?: 'Active' | 'Revoked';
  readonly owner?: string;
  readonly limit?: number;
  readonly cursor?: string;
}

/** Filters of a CIS-8 key list (the indexer's `GET /v1/cis8/keys`). */
export interface KeyFilter {
  readonly owner?: string;
  readonly namespace?: string;
  readonly status?: 'Active' | 'Revoked';
  readonly limit?: number;
  readonly cursor?: string;
}

/** One exact CIS-8 ExternalKeyId. */
export interface KeyRef {
  readonly namespace: string;
  readonly keyType: string;
  /** Lowercase hex of the key bytes. */
  readonly keyId: string;
}

/** Meter's data port. `null` means the record does not exist. */
export interface MeterData {
  agents(q: AgentFilter): Promise<Page<AgentSummary>>;
  agent(token: bigint): Promise<AgentRecord | null>;
  walletHistory(token: bigint): Promise<WalletHistory | null>;
  cis8Keys(q: KeyFilter): Promise<Page<Cis8Key>>;
  cis8Key(ref: KeyRef): Promise<KeyRecord | null>;
  /** Bureau standing of a standing key (an owner account for T0 lines). */
  standing(key: string): Promise<Standing | null>;
}

/** The lookups a chain-only source can answer. */
export type SingleLookups = Pick<MeterData, 'agent' | 'cis8Key'>;

/**
 * A data source could not answer: `unavailable` (down, timed out, malformed answer) or
 * `unsupported` (this source cannot serve this query). Routes answer 503 and charge nothing.
 */
export class DataError extends Error {
  override readonly name = 'DataError';
  readonly kind: 'unavailable' | 'unsupported';

  constructor(kind: 'unavailable' | 'unsupported', message: string) {
    super(message);
    this.kind = kind;
  }
}

/**
 * `primary` for everything; `fallback` for single agent and key lookups when `primary` is
 * unavailable. Lists, histories and standing have no fallback.
 */
export function withFallback(primary: MeterData, fallback: SingleLookups | null): MeterData {
  if (fallback === null) return primary;
  const orFallback = async <T>(first: () => Promise<T>, second: () => Promise<T>): Promise<T> => {
    try {
      return await first();
    } catch (e) {
      if (e instanceof DataError && e.kind === 'unavailable') return second();
      throw e;
    }
  };
  return {
    agents: (q) => primary.agents(q),
    agent: (token) => orFallback(() => primary.agent(token), () => fallback.agent(token)),
    walletHistory: (token) => primary.walletHistory(token),
    cis8Keys: (q) => primary.cis8Keys(q),
    cis8Key: (ref) => orFallback(() => primary.cis8Key(ref), () => fallback.cis8Key(ref)),
    standing: (key) => primary.standing(key),
  };
}
