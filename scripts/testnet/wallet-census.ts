/**
 * The agentWallet census behind the count on the agentWallet guide
 * (apps/web/src/guides/walletCount.ts), as pure functions: how one agent's CIS-8004 record
 * classifies, the totals over every agent, and where the OpenTab indexer disagrees with the chain.
 * `count-agent-wallets.ts` reads the records; this file only decides.
 *
 * "Separate" means what a seller's settlement needs: an agentWallet is set and it is another account
 * than the owner. An alias of the owner (the same first 29 address bytes, the same account) is not
 * separate, though the registry stores it as a different address.
 */

export type AgentStatus = 'Active' | 'Revoked';

/** The fields of an `agentOf` answer the census reads. */
export interface CensusAgent {
  readonly tokenId: bigint;
  readonly owner: string;
  readonly agentWallet: string | null;
  readonly status: AgentStatus;
}

export type WalletClass = 'separate' | 'owner' | 'alias' | 'none';

/** Whether two account addresses are aliases of one account (`isAccountAlias` of @opentab/registry). */
export type AliasCheck = (a: string, b: string) => boolean;

export function walletClass(a: Pick<CensusAgent, 'owner' | 'agentWallet'>, isAlias: AliasCheck): WalletClass {
  if (a.agentWallet === null) return 'none';
  if (a.agentWallet === a.owner) return 'owner';
  return isAlias(a.agentWallet, a.owner) ? 'alias' : 'separate';
}

export interface CensusTotals {
  /** Every agent the registry holds, Active or Revoked. */
  readonly registered: number;
  readonly active: number;
  /** Active agents whose agentWallet is set and is another account than the owner. */
  readonly separate: number;
  /** Of those, the agents whose owner is a team account (docs/provenance.md). */
  readonly separateOurs: number;
  readonly separateOthers: number;
  /** Distinct owners of the other agents with a separate wallet. */
  readonly separateOtherOwners: number;
  /** Active agents whose agentWallet is the owner itself. */
  readonly walletIsOwner: number;
  /** Active agents whose agentWallet is an alias of the owner. */
  readonly walletIsAlias: number;
  /** Active agents with no agentWallet. */
  readonly noWallet: number;
  /** The Active agents with a separate wallet, by token id. */
  readonly separateTokens: readonly string[];
  /** The Active agents with no agentWallet, by token id. */
  readonly noWalletTokens: readonly string[];
}

const byId = (ids: readonly bigint[]): string[] => [...ids].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0)).map(String);

/** Totals over every agent; `team` is the set of team-controlled accounts. */
export function census(agents: readonly CensusAgent[], team: ReadonlySet<string>, isAlias: AliasCheck): CensusTotals {
  const seen = new Set<bigint>();
  let active = 0;
  let separateOurs = 0;
  let walletIsOwner = 0;
  let walletIsAlias = 0;
  const noWalletTokens: bigint[] = [];
  const separateTokens: bigint[] = [];
  const otherOwners = new Set<string>();
  for (const a of agents) {
    if (seen.has(a.tokenId)) throw new Error(`agent ${a.tokenId} is listed twice`);
    seen.add(a.tokenId);
    if (a.status !== 'Active') continue;
    active++;
    switch (walletClass(a, isAlias)) {
      case 'none':
        noWalletTokens.push(a.tokenId);
        break;
      case 'owner':
        walletIsOwner++;
        break;
      case 'alias':
        walletIsAlias++;
        break;
      case 'separate':
        separateTokens.push(a.tokenId);
        if (team.has(a.owner)) separateOurs++;
        else otherOwners.add(a.owner);
        break;
    }
  }
  const separate = separateTokens.length;
  return {
    registered: agents.length,
    active,
    separate,
    separateOurs,
    separateOthers: separate - separateOurs,
    separateOtherOwners: otherOwners.size,
    walletIsOwner,
    walletIsAlias,
    noWallet: noWalletTokens.length,
    separateTokens: byId(separateTokens),
    noWalletTokens: byId(noWalletTokens),
  };
}

/** One agent as the indexer lists it (`GET /v1/agents`). */
export interface IndexedAgent {
  readonly token: string;
  readonly owner: string;
  readonly agentWallet: string | null;
  readonly status: AgentStatus;
}

/**
 * Kinds of disagreement. `owner_wallet_not_indexed` is its own kind because it is systematic: the
 * live registry sets a new agent's agentWallet to its owner at `register` (agent 1307 at its
 * register block, 19 Nov 2026) without an AgentWalletSet event, and an indexer that learns wallets
 * from that event alone lists no wallet for such an agent.
 */
export type DifferenceKind = 'not_indexed' | 'not_on_chain' | 'owner' | 'status' | 'owner_wallet_not_indexed' | 'agent_wallet';

export interface IndexerDifference {
  readonly token: string;
  readonly kind: DifferenceKind;
  readonly text: string;
}

/**
 * Where the indexer's list differs from the chain: agents only one side has, and agents whose
 * owner, wallet or status differ. The indexer may have followed a block or two past the census
 * block, so a difference is reported, not fatal.
 */
export function indexerDifferences(chain: readonly CensusAgent[], indexed: readonly IndexedAgent[]): IndexerDifference[] {
  const byToken = new Map(indexed.map((a) => [a.token, a]));
  const out: IndexerDifference[] = [];
  const add = (token: string, kind: DifferenceKind, text: string): void => void out.push({ token, kind, text: `agent ${token}: ${text}` });
  for (const a of chain) {
    const token = a.tokenId.toString();
    const i = byToken.get(token);
    byToken.delete(token);
    if (i === undefined) {
      add(token, 'not_indexed', 'on chain, not listed by the indexer');
      continue;
    }
    if (i.owner !== a.owner) add(token, 'owner', `owner ${a.owner} on chain, ${i.owner} in the indexer`);
    if (i.agentWallet !== a.agentWallet) {
      const kind = a.agentWallet === a.owner && i.agentWallet === null ? 'owner_wallet_not_indexed' : 'agent_wallet';
      add(token, kind, `agentWallet ${a.agentWallet ?? 'none'} on chain, ${i.agentWallet ?? 'none'} in the indexer`);
    }
    if (i.status !== a.status) add(token, 'status', `${a.status} on chain, ${i.status} in the indexer`);
  }
  for (const token of byToken.keys()) add(token, 'not_on_chain', 'listed by the indexer, not found on chain');
  return out;
}

/** How many differences of each kind, in a fixed order, leaving out kinds that did not occur. */
export function differenceCounts(diffs: readonly IndexerDifference[]): Partial<Record<DifferenceKind, number>> {
  const order: readonly DifferenceKind[] = ['not_indexed', 'not_on_chain', 'owner', 'status', 'owner_wallet_not_indexed', 'agent_wallet'];
  const counts: Partial<Record<DifferenceKind, number>> = {};
  for (const kind of order) {
    const n = diffs.filter((d) => d.kind === kind).length;
    if (n > 0) counts[kind] = n;
  }
  return counts;
}
