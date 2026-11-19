/**
 * CCDExplorer links (testnet).
 */
import { type ContractAddress, toHex } from '@opentab/codec';

export const EXPLORER_BASE = 'https://ccdexplorer.io/testnet';

export const explorerTx = (hash: string): string => `${EXPLORER_BASE}/transaction/${hash}`;
export const explorerAccount = (address: string): string => `${EXPLORER_BASE}/account/${address}`;
export const explorerInstance = (c: ContractAddress): string => `${EXPLORER_BASE}/instance/${c.index}/${c.subindex}`;

/** The token page of a CIS-8004 agent: the token id as u64 little-endian hex. */
export function explorerAgentToken(registry: ContractAddress, tokenId: bigint): string {
  const le = new Uint8Array(8);
  new DataView(le.buffer).setBigUint64(0, tokenId, true);
  return `${EXPLORER_BASE}/token/${registry.index}/${registry.subindex}/${toHex(le)}`;
}
