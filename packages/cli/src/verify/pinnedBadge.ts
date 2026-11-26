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
    // Node's fetch must own the process-wide dispatcher before undici loads: undici sets its own
    // Agent there when none is set, and Node 26.0.0's fetch then answers https requests with no
    // headers (e2e/testnet/src/nodeFetch.ts). A Headers object loads Node's fetch first; later
    // fetches in this process (a hosted bundle, check-badge) keep their headers.
    void new Headers();
    const { pinnedVerdict } = await import('./pinnedBadgeLive.js');
    return { ...(await pinnedVerdict(chain, pin, fetchCard)), source: 'recomputed locally: agent at the block, card fetched now' };
  };
}
