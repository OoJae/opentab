/**
 * A per-run cap on Claude calls: planner turns, card extractions and the synthesis together. The
 * cost of a run otherwise grows with the number of cards in scope, and anyone can register
 * testnet agents with large cards. The synthesis is kept one call: the planner is given at most
 * what is left after it, extraction stops cleanly when the rest is spent (the report counts the
 * cards it skipped), and the report is still written.
 */
export class ClaudeCallBudget {
  readonly max: number;
  #used = 0;

  constructor(max: number) {
    if (!Number.isInteger(max) || max < 2) throw new RangeError('the Claude call budget must be an integer of at least 2');
    this.max = max;
  }

  get used(): number {
    return this.#used;
  }

  /** Calls left for steps before the synthesis (one is always kept for it). */
  get beforeSynthesis(): number {
    return Math.max(0, this.max - this.#used - 1);
  }

  /** Counts `n` calls already made (the planner's turns). */
  spend(n: number): void {
    this.#used += Math.max(0, Math.floor(n));
  }

  /** Takes one call for a step before the synthesis; false when only the synthesis's call is left. */
  take(): boolean {
    if (this.beforeSynthesis === 0) return false;
    this.#used += 1;
    return true;
  }

  /** Takes the synthesis's call (always available). */
  takeSynthesis(): void {
    this.#used += 1;
  }
}
