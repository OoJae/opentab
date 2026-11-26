/**
 * The worked example of the agentWallet guide: spike S1's setAgentWallet on testnet (agent 1307, a
 * team CI agent). The transaction hashes, the agent, its owner and its wallet come from
 * docs/deployments/testnet-spikes.json; the rest was read from the public testnet node on
 * 26 Nov 2026 (read-only): the transaction's parameter, the agent wallet's credential 0 key 0 at
 * the transaction's block, getAgentWalletNonce at the block before it, and agentOf at the register
 * transaction's block. The page rebuilds the
 * 162 bytes from these with @opentab/codec and checks the signature in the browser; the tests check
 * the same against the codec's own vectors.
 */
import spikes from '../../../../docs/deployments/testnet-spikes.json' with { type: 'json' };

export const S1 = {
  agent: {
    tokenId: BigInt(spikes.agent.tokenId),
    owner: spikes.agent.owner,
    wallet: spikes.S1.confirmed.agentOfWallet,
  },
  registerTx: spikes.S1.register.txHash,
  setAgentWalletTx: spikes.S1.setAgentWallet.txHash,
  setAgentWalletBlock: spikes.S1.setAgentWallet.blockHash,
  /** The block's time (UTC). */
  setAgentWalletAt: '2026-11-19T19:04:34.939Z',
  /** The parameter the owner sent to CIS-8004.setAgentWallet, as the node returns it. */
  parameterHex:
    '081b05000000000000ecad6e0ea7b6c1e738408aaf2230ef2be5d57e518e612ae5e7172f136d8da047704f3bf5a1010000450000000100010000f034be060ee2a7d8a8874522fcbd581f016a468fe2281f8badd6a3beffd6f086131115e86fef0c39d0ca7155a8efba6695dc74328253b155f06d41ac9e55a80c',
  /** getAgentWalletNonce(1307) at the block before: the nonce the message carried. */
  walletSetNonce: 0n,
  /** The agent wallet's verify key (credential 0, key 0) at that block. */
  walletVerifyKey: 'd6869a7d12e4592a9797593c1c51d9c3a202eeb452f68867b71619fa8a446122',
  /** The hosted MCP's get_agent_wallet_nonce for 1307 on 26 Nov 2026: one more, after S1. */
  nonceAfter: 1n,
  /**
   * agentOf(1307).agent_wallet at the end of the register transaction's block, read from the public
   * node on 26 Nov 2026: the owner. The registry gave the new agent its owner as wallet.
   */
  registerBlock: spikes.S1.register.blockHash,
  walletAtRegister: '3bo3GZpLcA5mNakdq8uBndAR2JMk2rxYVAryTa3eh1pUYryBNP',
} as const;
