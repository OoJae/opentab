/**
 * Offline helper for the one-time CIS-8004 `setAgentWallet` proof: the new agent wallet W signs the
 * 162-byte message (codec `setAgentWalletMessage`) with raw ed25519, no signMessage prefix, using
 * credential 0 key 0 of its exported Browser Wallet key file.
 */
import {
  type ContractAddress,
  encodeSetAgentWalletParams,
  SET_AGENT_WALLET_MESSAGE_LENGTH,
  setAgentWalletMessage,
  singleKeyAccountSignatures,
} from '@opentab/codec';
import { KeydError } from '../errors.js';
import type { LoadedWallet } from './walletExport.js';

export interface AgentWalletProofInput {
  tokenId: bigint;
  /** Current owner of the agent token (32 bytes). */
  owner: Uint8Array;
  /** From `getAgentWalletNonce`. */
  walletSetNonce: bigint;
  /** ms since the epoch. */
  deadline: bigint;
  /** Defaults to the testnet CIS-8004 instance. */
  contract?: ContractAddress;
  /** Defaults to the testnet genesis. */
  genesis?: Uint8Array;
}

export interface AgentWalletProof {
  /** The new wallet W (base58). */
  newWallet: string;
  /** The 162 signed bytes. */
  message: Uint8Array;
  /** Raw 64-byte ed25519 signature by W's credential 0 key 0. */
  signature: Uint8Array;
  /** Serialized AccountSignatures (credential 0, key 0): the parameter's `signature` field. */
  accountSignatures: Uint8Array;
  /** The full `setAgentWallet` parameter. */
  parameter: Uint8Array;
}

export function agentWalletProof(wallet: LoadedWallet, input: AgentWalletProofInput): AgentWalletProof {
  const key = wallet.keys.find((k) => k.credential === 0 && k.key === 0);
  if (key === undefined) throw new KeydError('key_file_invalid', 'the wallet export has no credential 0 key 0');
  const message = setAgentWalletMessage({
    tokenId: input.tokenId,
    owner: input.owner,
    newWallet: wallet.addressBytes,
    walletSetNonce: input.walletSetNonce,
    deadline: input.deadline,
    ...(input.contract === undefined ? {} : { contract: input.contract }),
    ...(input.genesis === undefined ? {} : { genesis: input.genesis }),
  });
  if (message.length !== SET_AGENT_WALLET_MESSAGE_LENGTH) {
    throw new KeydError('internal', `setAgentWallet message is ${message.length} bytes, expected ${SET_AGENT_WALLET_MESSAGE_LENGTH}`);
  }
  const signature = key.secret.sign(message);
  const accountSignatures = singleKeyAccountSignatures(signature);
  const parameter = encodeSetAgentWalletParams({
    tokenId: input.tokenId,
    newWallet: wallet.addressBytes,
    deadline: input.deadline,
    signature: accountSignatures,
  });
  return { newWallet: wallet.address, message, signature, accountSignatures, parameter };
}
