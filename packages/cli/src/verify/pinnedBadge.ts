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

/**
 * The verify kit's pinned-badge check over `chain`; `fetchCard` replaces the live card fetch (tests).
 *
 * Loading pinnedBadgeLive.ts loads undici, which takes Node's fetch dispatcher when nothing holds it
 * yet (registry's nodeFetchFirst.ts). This check no longer guards against that itself: from source,
 * registry's own guard runs before undici loads; in the published bundle, the CLI entry's runs first
 * (src/bin.ts), before any command's chunk (build/build.test.ts checks it on commands that load undici).
 */
export function nodePinnedBadge(chain: VerifyChain, fetchCard?: PinnedCardFetch): PinnedBadgeCheck {
  return async (pin) => {
    const { pinnedVerdict } = await import('./pinnedBadgeLive.js');
    return { ...(await pinnedVerdict(chain, pin, fetchCard)), source: 'recomputed locally: agent at the block, card fetched now' };
  };
}
