/**
 * The chain fallback for single lookups: CIS-8004 `agentOf` and CIS-8 `ownerOfKey` read directly
 * through @opentab/registry (gRPC, pinned module refs, strict parsers). It answers when the indexer
 * cannot; it has no history, lists or standing.
 */
import { type AgentView, type Cis8Registration, type ExternalKeyId, externalKeyId, registrationIsForKey } from '@opentab/registry';
import { type ChainAgent, DataError, type KeyRecord, type KeyRef, type SingleLookups } from './port.js';

/** The registry reads this source needs; `RegistryReader` implements them. */
export interface RegistryReads {
  agentOf(tokenId: bigint): Promise<AgentView | null>;
  ownerOfKey(key: ExternalKeyId): Promise<Cis8Registration | null>;
}

const iso = (ms: bigint): string => new Date(Number(ms)).toISOString();

/** A {@link ChainAgent} from an `agentOf` view. */
export function chainAgent(v: AgentView): ChainAgent {
  return {
    token: v.tokenId.toString(),
    owner: v.ownerAccount,
    agentWallet: v.agentWallet,
    uri: v.agentUri,
    metadataHash: v.metadataHash,
    status: v.status,
    registeredAt: iso(v.registeredAt),
    revokedAt: v.revokedAt === null ? null : iso(v.revokedAt),
  };
}

export class RegistryData implements SingleLookups {
  readonly #reads: RegistryReads;

  constructor(reads: RegistryReads) {
    this.#reads = reads;
  }

  async agent(token: bigint) {
    let view: AgentView | null;
    try {
      view = await this.#reads.agentOf(token);
    } catch {
      throw new DataError('unavailable', 'registry: agentOf failed');
    }
    return view === null ? null : { source: 'registry' as const, agent: chainAgent(view) };
  }

  async cis8Key(ref: KeyRef): Promise<KeyRecord | null> {
    const id = externalKeyId(ref.namespace, ref.keyType, ref.keyId);
    let reg: Cis8Registration | null;
    try {
      reg = await this.#reads.ownerOfKey(id);
    } catch {
      throw new DataError('unavailable', 'registry: ownerOfKey failed');
    }
    // ownerOfKey may answer with a canonical form of another key; only the exact id counts.
    if (reg === null || !registrationIsForKey(reg, id)) return null;
    return {
      source: 'registry',
      key: {
        namespace: reg.externalKey.namespace,
        keyType: reg.externalKey.keyType,
        keyId: reg.externalKey.publicKey,
        owner: reg.owner,
        status: reg.status,
        proofScheme: reg.proofScheme,
        lastUpdatedAt: iso(reg.lastUpdated),
      },
    };
  }
}
