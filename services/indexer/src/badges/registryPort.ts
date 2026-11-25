/**
 * The real {@link BadgePort}: local recomputation and the hosted check-badge from
 * @opentab/registry (testnet only). Hosted rate limits become {@link BadgeBackoffError} with the
 * service's Retry-After; local node reads that stay rate limited after the gate's retries become a
 * {@link BadgeBackoffError} too, for the gate's pause.
 *
 * Local checks read the node through a {@link ReadGate} ({@link localBadgeReader}): bounded
 * concurrency and rate, retries with backoff for transient errors, and a pause shared by every
 * badge read (and the follower's own backoff) after an HTTP 429.
 */
import type { BadgeResult } from '@opentab/indexer-client';
import {
  agentBadge,
  gatedRegistryClient,
  type HostedRegistry,
  isRateLimitedReadError,
  RateLimitedError,
  type ReadGate,
  ReadRetryExhaustedError,
  recomputeBadge,
  type RegistryGrpcClient,
  RegistryReader,
} from '@opentab/registry';
import { BadgeBackoffError, type BadgePort, type BadgeSource } from './worker.js';

/** How long a badge reader trusts its last registry module check (2 node reads), 5 minutes. */
export const BADGE_MODULE_CHECK_TTL_MS = 5 * 60_000;

/** The local loop's wait after reads that kept failing in transit (or the gate's pause, if longer). */
const LOCAL_BACKOFF_MS = 60_000;

/**
 * A RegistryReader for badge checks whose node reads all pass through `gate`. With `turn` (the chain
 * reads' `Backoff.turn`), every read the gate sends, retries included, first waits for a slot of the
 * node budget the follower and the backfill use too (`CHAIN_READS_PER_SECOND`) and for their pause.
 */
export function localBadgeReader(client: RegistryGrpcClient, gate: ReadGate, turn?: () => Promise<void>): RegistryReader {
  return new RegistryReader(gatedRegistryClient(turn === undefined ? client : budgetedClient(client, turn), gate), { moduleCheckTtlMs: BADGE_MODULE_CHECK_TTL_MS });
}

/** `client` with `turn()` awaited before each read. */
function budgetedClient(client: RegistryGrpcClient, turn: () => Promise<void>): RegistryGrpcClient {
  return {
    invokeContract: async (...args) => (await turn(), client.invokeContract(...args)),
    getInstanceInfo: async (...args) => (await turn(), client.getInstanceInfo(...args)),
    getAccountInfo: async (...args) => (await turn(), client.getAccountInfo(...args)),
    getConsensusStatus: async () => (await turn(), client.getConsensusStatus()),
  };
}

function reasonText(v: unknown): string {
  return (typeof v === 'string' ? v : JSON.stringify(v) ?? String(v)).slice(0, 500);
}

/**
 * Whether a local check failed in transit (the gate's retries ran out: 429s, timeouts, or a pause
 * longer than the time allowed): the node is busy, the agent is not at fault.
 */
function nodeBusy(e: unknown): boolean {
  return e instanceof ReadRetryExhaustedError || isRateLimitedReadError(e);
}

export interface BadgePortOptions {
  /** The gate of the local reader; its pause becomes the worker's wait after a rate-limited check. */
  readonly gate?: ReadGate;
}

export function registryBadgePort(reader: RegistryReader, hosted: HostedRegistry | null, now: () => number = Date.now, opts: BadgePortOptions = {}): BadgePort {
  return {
    async check(source: BadgeSource, token: bigint): Promise<BadgeResult> {
      if (source === 'local') {
        try {
          const v = await recomputeBadge(reader, token);
          return { valid: v.badgeValid, source, checkedAt: new Date(now()).toISOString(), reasons: v.issues.slice(0, 64).map(reasonText) };
        } catch (e) {
          if (nodeBusy(e)) throw new BadgeBackoffError(Math.max(opts.gate?.pausedForMs ?? 0, LOCAL_BACKOFF_MS), 'badge reads stayed rate limited or timed out');
          throw e;
        }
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
