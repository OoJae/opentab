/**
 * Links the guides use: files in the repository (the reference implementation), the hosted Agent
 * Registry's check-badge, and npm. A test checks that every repository path named here exists.
 */
import { agentTokenAddress, TESTNET_CIS8004 } from '@opentab/codec';

export const REPO_URL = 'https://github.com/OoJae/opentab';

/** A file of the repository on GitHub (main branch). */
export function repoFile(path: string): string {
  return `${REPO_URL}/blob/main/${path}`;
}

export const NPM_CLI = 'https://www.npmjs.com/package/@useopentab/cli';

/** The badge of a testnet agent: the Base58Check CIS-2 token address of its CIS-8004 token. */
export function agentBadge(tokenId: bigint): string {
  return agentTokenAddress(TESTNET_CIS8004, tokenId);
}

/** The hosted check-badge (Concordium Agent Registry, REST) for a testnet agent. */
export function checkBadgeUrl(tokenId: bigint): string {
  return `https://agent-registry-mcp.concordium.com/v1/check-badge/${agentBadge(tokenId)}?network=testnet`;
}
