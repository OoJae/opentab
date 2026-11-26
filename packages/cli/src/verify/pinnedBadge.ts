/**
 * The CLI's {@link PinnedBadgeCheck} (`expect.badgeValid`): the badge a setAgentURI pinned,
 * recomputed from the agent at the transaction's block and the card its host serves now
 * (pinnedBadgeLive.ts, loaded on first use so a `verify demo` of a record without a pinned badge
 * never loads the SSRF-safe fetch).
 */
import type { VerifyChain } from './chain.js';
import type { PinnedBadgeCheck } from './common.js';
import type { PinnedCardFetch } from './pinnedBadgeLive.js';

export type { PinnedCardFetch } from './pinnedBadgeLive.js';

/** The verify kit's pinned-badge check over `chain`; `fetchCard` replaces the live card fetch (tests). */
export function nodePinnedBadge(chain: VerifyChain, fetchCard?: PinnedCardFetch): PinnedBadgeCheck {
  return async (pin) => {
    const { pinnedVerdict } = await import('./pinnedBadgeLive.js');
    return { ...(await pinnedVerdict(chain, pin, fetchCard)), source: 'recomputed locally: agent at the block, card fetched now' };
  };
}
