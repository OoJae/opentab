/**
 * New tabs per line owner per UTC day, counted by the responder (`LocalPolicy`'s
 * `maxNewTabsPerOwnerPerDay`).
 *
 * The bureau counts a seller's new tabs per UTC day (`max_new_tabs_per_day`), not per buyer, so one
 * owner's lines could take them all and leave other buyers refused for the rest of the day. The
 * responder takes one of the owner's tabs of the day as it signs an agreement, and gives it back when
 * the agreement cannot be signed. An agreement opens at most one tab, so the count bounds the tabs
 * the owner can open with this seller; one whose tab is never opened still counts until the day ends.
 *
 * Each tab counts against the owner account (keyed on its first 29 bytes, which all aliases of an
 * account share) and, for a T1/T2 line, against the line's standing key as well (its subject key:
 * one identity), so one identity cannot pass the cap through several owner accounts with T1/T2
 * lines. A T0 line's standing key is its owner account, so one identity with several accounts and a
 * T0 line on each still gets the cap per account.
 *
 * The counts live in an {@link OwnerBudgetStore}: in memory by default (a restart forgets the day's
 * counts); tab-gate keeps them in its SQLite store, so a restart does not reset them. Several
 * instances of one seller need one shared store.
 */
import { type StandingKey, toHex } from '@opentab/codec';
import { DAY_MS } from './checks.js';

/** Bytes an account address shares with all its aliases. */
const ACCOUNT_ALIAS_PREFIX = 29;

/**
 * Where the day's counts live. Synchronous, so two concurrent handshakes of one owner cannot both
 * take the last tab. `day` is the UTC day number (ms since the epoch / 86 400 000).
 */
export interface OwnerBudgetStore {
  /** Tabs `key` has taken on `day` (0 when none). */
  used(day: bigint, key: string): number;
  /** Sets the count of `key` on `day`, and may drop the counts of earlier days. */
  set(day: bigint, key: string, used: number): void;
}

/** In memory: one day's counts; a restart forgets them. */
export class MemoryOwnerBudgetStore implements OwnerBudgetStore {
  #day: bigint | null = null;
  readonly #used = new Map<string, number>();

  used(day: bigint, key: string): number {
    return this.#day === day ? (this.#used.get(key) ?? 0) : 0;
  }

  set(day: bigint, key: string, used: number): void {
    if (this.#day !== day) {
      if (this.#day !== null && day < this.#day) return;
      this.#day = day;
      this.#used.clear();
    }
    if (used <= 0) this.#used.delete(key);
    else this.#used.set(key, used);
  }
}

export class DailyOwnerBudget {
  readonly #max: number;
  readonly #store: OwnerBudgetStore;

  constructor(maxPerDay: number, store: OwnerBudgetStore = new MemoryOwnerBudgetStore()) {
    if (!Number.isSafeInteger(maxPerDay) || maxPerDay < 1) throw new RangeError('maxNewTabsPerOwnerPerDay must be a positive integer');
    this.#max = maxPerDay;
    this.#store = store;
  }

  get maxPerDay(): number {
    return this.#max;
  }

  /** New tabs `owner` has taken on the UTC day of `nowMs`. */
  used(owner: Uint8Array, nowMs: bigint): number {
    return this.#store.used(nowMs / DAY_MS, ownerKey(owner));
  }

  /**
   * Takes one of `owner`'s new tabs of the UTC day of `nowMs` (and one of `standing`'s, when it is
   * a subject key). Returns the function that gives it back, or `null` when the owner or the
   * identity has used its day's allowance. Synchronous, so two concurrent handshakes of one owner
   * cannot both take the last one.
   */
  take(owner: Uint8Array, nowMs: bigint, standing?: StandingKey): (() => void) | null {
    const day = nowMs / DAY_MS;
    const keys = [ownerKey(owner)];
    if (standing?.kind === 'subject') keys.push(`subject:${toHex(standing.subjectKey)}`);
    if (keys.some((k) => this.#store.used(day, k) >= this.#max)) return null;
    for (const k of keys) this.#store.set(day, k, this.#store.used(day, k) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      for (const k of keys) {
        const now = this.#store.used(day, k);
        if (now > 0) this.#store.set(day, k, now - 1);
      }
    };
  }
}

function ownerKey(owner: Uint8Array): string {
  return toHex(owner.subarray(0, ACCOUNT_ALIAS_PREFIX));
}
