/**
 * The census behind the agentWallet guide's count (scripts/testnet/count-agent-wallets.ts): which
 * agents have a separate agentWallet, how the totals add up, and where the indexer's list differs
 * from the chain.
 */
import { describe, expect, it } from 'vitest';
import { type CensusAgent, census, differenceCounts, indexerDifferences, walletClass } from '../../scripts/testnet/wallet-census.js';

/** Aliases in these tests: addresses that share everything before the last character. */
const alias = (a: string, b: string): boolean => a.slice(0, -1) === b.slice(0, -1);

const agent = (tokenId: number, owner: string, agentWallet: string | null, status: CensusAgent['status'] = 'Active'): CensusAgent => ({ tokenId: BigInt(tokenId), owner, agentWallet, status });

describe('walletClass', () => {
  it('tells a separate wallet from the owner, an alias of it and none', () => {
    expect(walletClass({ owner: 'ownerA', agentWallet: null }, alias)).toBe('none');
    expect(walletClass({ owner: 'ownerA', agentWallet: 'ownerA' }, alias)).toBe('owner');
    expect(walletClass({ owner: 'ownerA', agentWallet: 'ownerB' }, alias)).toBe('alias');
    expect(walletClass({ owner: 'ownerA', agentWallet: 'walletW' }, alias)).toBe('separate');
  });
});

describe('census', () => {
  const agents = [
    agent(0, 'teamOwner', 'teamWallet1'),
    agent(1, 'teamOwner', 'teamWallet2'),
    agent(2, 'otherOwnerX', 'otherWallet1'),
    agent(3, 'otherOwnerX', 'otherWallet2'),
    agent(4, 'otherOwnerY', 'otherWallet3'),
    agent(5, 'otherOwnerY', 'otherOwnerY'),
    agent(6, 'otherOwnerZ', 'otherOwnerQ'),
    agent(7, 'otherOwnerZ', null),
    // Revoked agents count as registered only, whatever their wallet.
    agent(8, 'otherOwnerX', 'otherWallet9', 'Revoked'),
  ];

  it('counts Active agents only, and splits ours by the owner', () => {
    const t = census(agents, new Set(['teamOwner']), alias);
    expect(t).toEqual({
      registered: 9,
      active: 8,
      separate: 5,
      separateOurs: 2,
      separateOthers: 3,
      separateOtherOwners: 2,
      walletIsOwner: 1,
      walletIsAlias: 1,
      noWallet: 1,
      separateTokens: ['0', '1', '2', '3', '4'],
      noWalletTokens: ['7'],
    });
    expect(t.separate + t.walletIsOwner + t.walletIsAlias + t.noWallet).toBe(t.active);
  });

  it('refuses an agent listed twice', () => {
    expect(() => census([agent(1, 'a', null), agent(1, 'a', null)], new Set(), alias)).toThrow(/agent 1 is listed twice/);
  });
});

describe('indexerDifferences', () => {
  it('names every agent the two sides disagree on, by kind', () => {
    const chain = [
      agent(0, 'ownerA', 'walletW'),
      agent(1, 'ownerA', null),
      agent(2, 'ownerB', null, 'Revoked'),
      // The registry sets a new agent's wallet to its owner without an AgentWalletSet event.
      agent(4, 'ownerD', 'ownerD'),
      agent(5, 'ownerE', 'walletE', 'Revoked'),
    ];
    const diffs = indexerDifferences(chain, [
      { token: '0', owner: 'ownerA', agentWallet: 'walletW', status: 'Active' },
      { token: '1', owner: 'ownerA', agentWallet: 'walletV', status: 'Active' },
      { token: '3', owner: 'ownerC', agentWallet: null, status: 'Active' },
      { token: '4', owner: 'ownerD', agentWallet: null, status: 'Active' },
      { token: '5', owner: 'ownerF', agentWallet: 'walletE', status: 'Active' },
    ]);
    expect(diffs.map((d) => d.text)).toEqual([
      'agent 1: agentWallet none on chain, walletV in the indexer',
      'agent 2: on chain, not listed by the indexer',
      'agent 4: agentWallet ownerD on chain, none in the indexer',
      'agent 5: owner ownerE on chain, ownerF in the indexer',
      'agent 5: Revoked on chain, Active in the indexer',
      'agent 3: listed by the indexer, not found on chain',
    ]);
    expect(differenceCounts(diffs)).toEqual({ not_indexed: 1, not_on_chain: 1, owner: 1, status: 1, owner_wallet_not_indexed: 1, agent_wallet: 1 });
    expect(indexerDifferences(chain.slice(0, 1), [{ token: '0', owner: 'ownerA', agentWallet: 'walletW', status: 'Active' }])).toEqual([]);
    expect(differenceCounts([])).toEqual({});
  });
});
