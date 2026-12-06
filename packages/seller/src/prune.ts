/**
 * `pruneExpired` (spec §3.8): anyone may expire the default record of standing keys that have
 * nothing open and whose flag has run out. The facilitator's relay account sends it (`POST /relay`
 * allows `pruneExpired` with 1 to 64 keys), so a seller, an operator or a script can tidy the
 * standing records it reads without holding an account key; any funded account can also send it
 * directly.
 *
 * The rule, per key, at the block's time `now`:
 * - expired: `open_limits = 0`, `open_defaults = 0`, a flag that was set (`flag_until != 0`) and
 *   `now >= flag_until`;
 * - an expired key that earned ladder steps or on-time cycles (`k > 0` or `on_time_cycles > 0`)
 *   keeps them: only `flag_until` and `defaults_total` are zeroed;
 * - any other expired record is deleted (`standingOf` then answers all zeros);
 * - every other key is skipped silently.
 */
import { encodePruneExpiredParams, type Standing, type StandingKey } from '@opentab/codec';
import type { RelayPort, RelayResult } from './ports.js';

/** What pruneExpired does to one key: delete its record, zero its default fields, or nothing. */
export type PruneEffect = 'delete' | 'clear_default' | 'skip';

/** Most keys one relayed pruneExpired may carry (the facilitator's `MAX_PRUNE_KEYS`). */
export const MAX_RELAYED_PRUNE_KEYS = 64;

/** Whether `s` is expired at `nowMs` (spec §3.8 pruneExpired). */
export function isPrunable(s: Standing, nowMs: bigint): boolean {
  return s.openLimits === 0n && s.openDefaults === 0 && s.flagUntil !== 0n && nowMs >= s.flagUntil;
}

export function pruneEffect(s: Standing, nowMs: bigint): PruneEffect {
  if (!isPrunable(s, nowMs)) return 'skip';
  return s.k > 0 || s.onTimeCycles > 0 ? 'clear_default' : 'delete';
}

/** The record `standingOf` returns after pruneExpired ran at `nowMs` (all zeros once deleted). */
export function standingAfterPrune(s: Standing, nowMs: bigint): Standing {
  switch (pruneEffect(s, nowMs)) {
    case 'skip':
      return s;
    case 'clear_default':
      return { ...s, flagUntil: 0n, defaultsTotal: 0 };
    case 'delete':
      return { k: 0, openLimits: 0n, openDefaults: 0, flagUntil: 0n, defaultsTotal: 0, onTimeCycles: 0 };
  }
}

/**
 * Sends pruneExpired for `keys` from the facilitator's relay account. The facilitator relays it only
 * when every key is prunable now and no key repeats; otherwise it answers 422 `nothing_to_prune`
 * with the index of the first key it refuses. Filter the keys with {@link isPrunable} against
 * `standingOf` and remove duplicates first.
 */
export async function relayPruneExpired(relay: RelayPort, keys: readonly StandingKey[]): Promise<RelayResult> {
  if (keys.length === 0 || keys.length > MAX_RELAYED_PRUNE_KEYS) throw new RangeError(`pruneExpired through the relay takes 1..${MAX_RELAYED_PRUNE_KEYS} keys`);
  return relay.relay('pruneExpired', encodePruneExpiredParams([...keys]));
}
