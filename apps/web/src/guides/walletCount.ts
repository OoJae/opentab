/**
 * How many Active testnet agents pay to an agentWallet that is not their owner, counted once
 * (read-only) for the agentWallet guide by `scripts/testnet/count-agent-wallets.ts`: CIS-8004
 * `agentOf` for every token id on the public testnet node, all at one finalized block, after the
 * genesis and both registries' module references were checked. An alias of the owner (the same
 * first 29 address bytes) would not count as separate; there was none. "Ours" are the agents whose
 * owner is a team account in docs/provenance.md. Run the script again to refresh these figures.
 */
export const WALLET_COUNT = {
  /** The census block's time (UTC). */
  countedAt: '2026-11-26T04:50:08.495Z',
  blockHeight: '51304991',
  blockHash: 'c95f5dca34c9a9606e379382e194bda5b35f9d857f67b48bffa60b495cc13a23',
  registered: 1514,
  active: 1232,
  /** Active agents whose agentWallet is set and is another account than the owner. */
  separate: 37,
  separateOurs: 13,
  separateOthers: 24,
  /** Distinct owners of the other teams' agents with a separate wallet. */
  separateOtherOwners: 20,
  /** Active agents whose agentWallet is the owner itself. */
  walletIsOwner: 1018,
  /** Active agents with no agentWallet at all. */
  noWallet: 177,
} as const;
