/**
 * Coordination around settlement. A settlement check (every `SETTLE_EVERY_MS`) and a report run
 * share the testnet node and Scout's wallet:
 *
 * - while a check runs and a held tab has a finished cycle to settle, the run's evidence reads wait
 *   (each at most `maxEvidencePauseMs`), so the settlement's chain reads are not queued behind the
 *   run's burst against the rate-limited node near a grace deadline ({@link SettlementGate.evidenceTurn});
 * - the report anchor (a RegisterData from the wallet, outside the client's sponsored queue) takes
 *   the wallet's nonce only at a moment when no check runs, no settlement is in flight (one that
 *   passed its check's deadline may still send) and no other wallet transaction of Scout's runs (a
 *   run's openTab or exact payment, {@link SettlementGate.walletUse}), and holds new checks and
 *   wallet transactions back only while it reads the nonce and sends, so none of them takes the
 *   same nonce ({@link SettlementGate.walletExclusive}).
 *
 * It also keeps the outcome of the last check, for `/healthz`.
 */

/** Most one evidence read waits for a running settlement check. */
export const MAX_EVIDENCE_PAUSE_MS = 120_000;
/** Most the anchor waits for running checks and settlements in flight before it gives up (and tries again later). */
export const MAX_WALLET_WAIT_MS = 300_000;

/** The outcome of one settlement check. */
export interface SettleCheckRecord {
  /** When the check finished (ISO time). */
  readonly at: string;
  readonly settled: number;
  readonly failed: number;
  /** Sellers whose settlement passed its deadline (it may still finish later). */
  readonly timedOut: number;
}

export interface SettlementGateOptions {
  /** Whether a held tab has a finished cycle to settle now. Default: never. */
  readonly due?: () => boolean;
  readonly maxEvidencePauseMs?: number;
  readonly maxWalletWaitMs?: number;
}

/** Thrown by {@link SettlementGate.walletExclusive} when settlements kept the wallet busy too long. */
export class WalletBusyError extends Error {
  override readonly name = 'WalletBusyError';
  readonly code = 'wallet_busy';
}

export class SettlementGate {
  readonly #due: () => boolean;
  readonly #maxPauseMs: number;
  readonly #maxWalletWaitMs: number;
  #checks = 0;
  /** Settlements started by a check; one may outlive its check. */
  readonly #inFlight = new Set<Promise<unknown>>();
  /** Other wallet transactions in progress (a run's openTab or exact payment). */
  readonly #walletUsers = new Set<Promise<unknown>>();
  #exclusive: Promise<void> | null = null;
  #idle: (() => void)[] = [];
  #last: SettleCheckRecord | null = null;

  constructor(opts: SettlementGateOptions = {}) {
    this.#due = opts.due ?? (() => false);
    this.#maxPauseMs = opts.maxEvidencePauseMs ?? MAX_EVIDENCE_PAUSE_MS;
    this.#maxWalletWaitMs = opts.maxWalletWaitMs ?? MAX_WALLET_WAIT_MS;
  }

  /** Whether a settlement check is running. */
  get settling(): boolean {
    return this.#checks > 0;
  }

  /** Settlements still running (some may have passed their check's deadline). */
  get inFlight(): number {
    return this.#inFlight.size;
  }

  /** The outcome of the last check, or null before the first one. */
  get lastCheck(): SettleCheckRecord | null {
    return this.#last;
  }

  record(check: SettleCheckRecord): void {
    this.#last = check;
  }

  /** Runs a settlement check; it waits for a wallet-exclusive task to finish first. */
  async check<T>(task: () => Promise<T>): Promise<T> {
    while (this.#exclusive !== null) await this.#exclusive;
    this.#checks++;
    try {
      return await task();
    } finally {
      this.#checks--;
      this.#wake();
    }
  }

  /** Counts `settlement` as in flight until it settles, whether or not its check still waits for it. */
  track(settlement: Promise<unknown>): void {
    this.#inFlight.add(settlement);
    const done = (): void => {
      this.#inFlight.delete(settlement);
      this.#wake();
    };
    settlement.then(done, done);
  }

  /**
   * Runs a wallet transaction of Scout's outside the settlement checks (a run's openTab or exact
   * payment): after a wallet-exclusive task in progress ends, and counted until it ends, so that a
   * wallet-exclusive task waits for it.
   */
  async walletUse<T>(task: () => Promise<T>): Promise<T> {
    while (this.#exclusive !== null) await this.#exclusive;
    // Started and counted in one synchronous step: no exclusive task can claim the wallet in between.
    const running = task();
    this.#walletUsers.add(running);
    const done = (): void => {
      this.#walletUsers.delete(running);
      this.#wake();
    };
    running.then(done, done);
    return running;
  }

  /**
   * Runs `task` with the wallet to itself: once no check runs, no settlement is in flight and no
   * other wallet transaction runs, with new checks and wallet transactions held back until it
   * ends. While it waits for that moment, they go on as usual (a settlement never waits for the
   * anchor to find a gap). Keep `task` short (read the nonce, sign, send): checks started meanwhile
   * wait for it. @throws WalletBusyError after `maxWalletWaitMs` without such a moment.
   */
  async walletExclusive<T>(task: () => Promise<T>): Promise<T> {
    const deadline = Date.now() + this.#maxWalletWaitMs;
    for (;;) {
      while (this.#exclusive !== null) await this.#exclusive;
      // Checked and claimed in one synchronous step: no check can start in between.
      if (this.#walletQuiet()) break;
      const left = deadline - Date.now();
      if (left <= 0 || !(await this.#quiet(left))) throw new WalletBusyError('settlements kept the wallet busy; try again later');
    }
    let release!: () => void;
    this.#exclusive = new Promise<void>((r) => {
      release = r;
    });
    try {
      return await task();
    } finally {
      this.#exclusive = null;
      release();
    }
  }

  /**
   * Resolves when an evidence read may go to the node: at once, unless a settlement check is
   * running while a tab is due; then when the check ends, or after `maxEvidencePauseMs`.
   */
  async evidenceTurn(): Promise<void> {
    if (this.#checks === 0 || !this.#isDue()) return;
    await this.#until(() => this.#checks === 0, this.#maxPauseMs);
  }

  #isDue(): boolean {
    try {
      return this.#due();
    } catch {
      return false;
    }
  }

  #wake(): void {
    for (const wake of this.#idle.splice(0)) wake();
  }

  #walletQuiet(): boolean {
    return this.#checks === 0 && this.#inFlight.size === 0 && this.#walletUsers.size === 0;
  }

  /** Whether no check runs and nothing is in flight within `ms`. */
  #quiet(ms: number): Promise<boolean> {
    return this.#until(() => this.#walletQuiet(), ms);
  }

  /** Waits until `ok()` holds (true) or `ms` passes (false). */
  async #until(ok: () => boolean, ms: number): Promise<boolean> {
    if (ok()) return true;
    const deadline = Date.now() + ms;
    let timer: NodeJS.Timeout | undefined;
    try {
      while (!ok()) {
        const left = deadline - Date.now();
        if (left <= 0) return false;
        // Referenced (and cleared once the wait ends): a CLI process waiting here stays alive.
        await new Promise<void>((r) => {
          this.#idle.push(r);
          timer = setTimeout(r, left);
        });
        clearTimeout(timer);
      }
      return true;
    } finally {
      clearTimeout(timer);
    }
  }
}
