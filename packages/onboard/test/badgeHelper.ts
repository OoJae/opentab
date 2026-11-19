/** Small shared helpers for the onboarding tests. */
import { localBadge, type Badge } from '../src/badge.js';

export type { AgentView } from '@opentab/registry';

/** The local badge block (what the honest fake MCP inserts). */
export function localBadgeFor(tokenId: bigint, owner: string, agentWallet: string): Badge {
  return localBadge({ tokenId, owner, agentWallet });
}
