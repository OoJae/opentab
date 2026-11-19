/**
 * The real {@link BadgePort}: local recomputation and the hosted check-badge from
 * @opentab/registry (testnet only). Hosted rate limits become {@link BadgeBackoffError} with the
 * service's Retry-After.
 */
import type { BadgeResult } from '@opentab/indexer-client';
import { agentBadge, type HostedRegistry, RateLimitedError, recomputeBadge, type RegistryReader } from '@opentab/registry';
import { BadgeBackoffError, type BadgePort, type BadgeSource } from './worker.js';

function reasonText(v: unknown): string {
  return (typeof v === 'string' ? v : JSON.stringify(v) ?? String(v)).slice(0, 500);
}

export function registryBadgePort(reader: RegistryReader, hosted: HostedRegistry | null, now: () => number = Date.now): BadgePort {
  return {
    async check(source: BadgeSource, token: bigint): Promise<BadgeResult> {
      if (source === 'local') {
        const v = await recomputeBadge(reader, token);
        return { valid: v.badgeValid, source, checkedAt: new Date(now()).toISOString(), reasons: v.issues.slice(0, 64).map(reasonText) };
      }
      if (hosted === null) throw new Error('the hosted badge check is not configured');
      try {
        const v = await hosted.checkBadge(agentBadge(token), { cache: false });
        return { valid: v.badgeValid, source, checkedAt: new Date(now()).toISOString(), reasons: v.issues.slice(0, 64).map(reasonText) };
      } catch (e) {
        if (e instanceof RateLimitedError) throw new BadgeBackoffError(e.retryAfterMs, e.message);
        throw e;
      }
    },
  };
}
