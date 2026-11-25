/**
 * Retry with exponential backoff and jitter for chain reads. The public testnet node answers bursts
 * with HTTP 429 (surfaced by gRPC as UNAVAILABLE); a 429 closes a gate shared by every caller, so
 * concurrent workers back off together instead of hammering the node.
 *
 * The shared pause after a 429 follows the node, not one read: it doubles with the 429s in a row
 * node-wide (a burst of refusals to reads sent together counts once) and drops back to one base
 * step as soon as any read is answered. Before, it doubled with the attempts of the read that got
 * the 429, so one unlucky read closed the gate for every worker for up to a minute while the node
 * was serving the others (README, "Catch-up speed"). Other transient errors (timeouts, dropped
 * connections) back off per read, as before, without closing the gate.
 *
 * On shutdown the `signal` fires: waits end at once, a read still in flight is abandoned (reads only,
 * so nothing is left half done), and every later `run` rejects with the signal's AbortError without
 * calling the node.
 */
import { abortableSleep } from '../util/sleep.js';
import { ChainCompatError, type ChainPort, type ChainRates, type BlockInfo, type ContractRef, InvokeRejectedError, type RawTx } from './types.js';

export interface RetryOptions {
  /** Attempts after the first. Default 8. */
  readonly retries?: number;
  /** First backoff. Default 500 ms. */
  readonly baseMs?: number;
  /** Backoff ceiling. Default 60 s. */
  readonly maxMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
  readonly random?: () => number;
  readonly onRetry?: (error: unknown, attempt: number, delayMs: number) => void;
  /** Stops every wait and read (shutdown). */
  readonly signal?: AbortSignal;
  /**
   * Reads started per second across every caller, evenly spaced (retries included); 0 or unset:
   * no limit. Staying under the node's limit avoids its refusals and the pauses they cause.
   */
  readonly ratePerSecond?: number;
}

/** The signal's reason (an AbortError), thrown when work is cut short by a stop. */
function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? Object.assign(new Error('stopped'), { name: 'AbortError' });
}

/** Settles like `p`, or rejects with the abort reason as soon as `signal` fires (`p` is then ignored). */
export function unlessAborted<T>(p: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return p;
  if (signal.aborted) {
    p.catch(() => undefined);
    return Promise.reject(abortReason(signal));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(abortReason(signal));
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (e: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(e);
      },
    );
  });
}

/** gRPC status codes (names and numbers) that a retry can fix. */
const TRANSIENT_CODES = new Set<string | number>(['UNAVAILABLE', 'DEADLINE_EXCEEDED', 'RESOURCE_EXHAUSTED', 'ABORTED', 14, 4, 8, 10]);

/** Whether a chain error is worth retrying (rate limits, timeouts, dropped connections). */
export function isTransient(e: unknown): boolean {
  if (e instanceof InvokeRejectedError || e instanceof ChainCompatError) return false;
  const code = (e as { code?: unknown } | null)?.code;
  if (typeof code === 'string' || typeof code === 'number') {
    if (TRANSIENT_CODES.has(code)) return true;
  }
  const msg = e instanceof Error ? e.message : String(e);
  return /\b(429|502|503|504)\b|timed? ?out|ECONNRESET|ECONNREFUSED|EPIPE|socket hang up|network/i.test(msg);
}

export function isRateLimited(e: unknown): boolean {
  const msg = e instanceof Error ? e.message : String(e);
  return /\b429\b|RESOURCE_EXHAUSTED|rate.?limit/i.test(msg) || (e as { code?: unknown } | null)?.code === 'RESOURCE_EXHAUSTED';
}

/** Runs `op` with retries; a rate-limited failure pauses every caller sharing `gate`. */
export class Backoff {
  readonly #retries: number;
  readonly #base: number;
  readonly #max: number;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #now: () => number;
  readonly #random: () => number;
  readonly #onRetry: (error: unknown, attempt: number, delayMs: number) => void;
  readonly #signal: AbortSignal | undefined;
  /** Milliseconds between read starts; 0: no limit. */
  readonly #interval: number;
  /** The earliest time the next read may start. */
  #nextSlot = 0;
  #pausedUntil = 0;
  /** 429s in a row, node-wide: raised once per burst, reset by any answered read. */
  #streak = 0;
  /** Reads sent so far, and how many had been sent when the streak was last raised. */
  #sent = 0;
  #raisedAt = 0;

  constructor(opts: RetryOptions = {}) {
    this.#retries = opts.retries ?? 8;
    this.#base = opts.baseMs ?? 500;
    this.#max = opts.maxMs ?? 60_000;
    // The default wait clears its timer on a stop, so no timer outlives the process's work.
    const stop = opts.signal;
    this.#sleep = opts.sleep ?? ((ms) => (stop === undefined ? new Promise((r) => setTimeout(r, ms)) : abortableSleep(ms, stop)));
    this.#now = opts.now ?? Date.now;
    this.#random = opts.random ?? Math.random;
    this.#onRetry = opts.onRetry ?? (() => {});
    this.#signal = opts.signal;
    const rate = opts.ratePerSecond ?? 0;
    if (!(rate >= 0)) throw new RangeError('ratePerSecond must be 0 or more');
    this.#interval = rate === 0 ? 0 : 1_000 / rate;
  }

  /** Milliseconds until the shared gate opens. */
  get pausedForMs(): number {
    return Math.max(0, this.#pausedUntil - this.#now());
  }

  /**
   * Waits until a read may start: out the shared pause, then for the next slot of `ratePerSecond`
   * (a pause raised meanwhile comes first). `run` takes a turn before every attempt; a read sent
   * elsewhere (the badge checks' own client) takes one to share the same budget.
   */
  async turn(): Promise<void> {
    const signal = this.#signal;
    for (;;) {
      if (signal?.aborted === true) throw abortReason(signal);
      const wait = this.pausedForMs;
      if (wait > 0) await unlessAborted(this.#sleep(wait), signal);
      const slot = this.#takeSlot();
      if (slot > 0) await unlessAborted(this.#sleep(slot), signal);
      if (this.pausedForMs === 0) return;
    }
  }

  async run<T>(op: () => Promise<T>): Promise<T> {
    const signal = this.#signal;
    // A function, so the check is not narrowed away: the signal fires while we wait.
    const stopped = (): boolean => signal?.aborted === true;
    for (let attempt = 0; ; attempt++) {
      if (signal !== undefined && stopped()) throw abortReason(signal);
      await this.turn();
      const seq = ++this.#sent;
      try {
        const value = await unlessAborted(op(), signal);
        this.#streak = 0;
        return value;
      } catch (e) {
        if (signal !== undefined && stopped()) throw abortReason(signal);
        if (!isTransient(e) || attempt >= this.#retries) throw e;
        let delay: number;
        if (isRateLimited(e)) {
          // Only a read sent after the streak was last raised raises it again, so reads refused
          // together count once; the pause is the streak's step, the same for every caller.
          if (seq > this.#raisedAt) {
            this.#streak += 1;
            this.#raisedAt = this.#sent;
          }
          delay = this.#delay(Math.max(1, this.#streak) - 1);
          this.#pausedUntil = Math.max(this.#pausedUntil, this.#now() + delay);
        } else {
          delay = this.#delay(attempt);
        }
        this.#onRetry(e, attempt + 1, delay);
        await unlessAborted(this.#sleep(delay), signal);
      }
    }
  }

  /** Reserves the next start slot; returns how long to wait for it (0 without a rate). */
  #takeSlot(): number {
    if (this.#interval === 0) return 0;
    const t = this.#now();
    const at = Math.max(t, this.#nextSlot);
    this.#nextSlot = at + this.#interval;
    return at - t;
  }

  /** The jittered wait of backoff step `step`: between half and all of base * 2^step, at most the ceiling. */
  #delay(step: number): number {
    const exp = Math.min(this.#max, this.#base * 2 ** step);
    return Math.round(exp / 2 + this.#random() * (exp / 2));
  }
}

/** A {@link ChainPort} whose every read goes through a shared {@link Backoff}. */
export class RetryingChain implements ChainPort {
  readonly #inner: ChainPort;
  readonly #backoff: Backoff;

  constructor(inner: ChainPort, backoff: Backoff) {
    this.#inner = inner;
    this.#backoff = backoff;
  }

  lastFinalizedHeight(): Promise<bigint> {
    return this.#backoff.run(() => this.#inner.lastFinalizedHeight());
  }

  blockAt(height: bigint): Promise<string> {
    return this.#backoff.run(() => this.#inner.blockAt(height));
  }

  blockHashes(from: bigint, to: bigint): Promise<string[]> {
    return this.#backoff.run(() => this.#inner.blockHashes(from, to));
  }

  blockInfo(hash: string): Promise<BlockInfo> {
    return this.#backoff.run(() => this.#inner.blockInfo(hash));
  }

  blockItems(hash: string): Promise<RawTx[]> {
    return this.#backoff.run(() => this.#inner.blockItems(hash));
  }

  rates(blockHash: string): Promise<ChainRates> {
    return this.#backoff.run(() => this.#inner.rates(blockHash));
  }

  invoke(contract: ContractRef, method: string, parameter: Uint8Array, blockHash: string): Promise<Uint8Array> {
    return this.#backoff.run(() => this.#inner.invoke(contract, method, parameter, blockHash));
  }

  finalizedTxBlock(txHash: string): Promise<string | null> {
    return this.#backoff.run(() => this.#inner.finalizedTxBlock(txHash));
  }

  instanceExists(contract: ContractRef, blockHash: string): Promise<boolean> {
    return this.#backoff.run(() => this.#inner.instanceExists(contract, blockHash));
  }

  instanceModule(contract: ContractRef, blockHash: string): Promise<string | null> {
    return this.#backoff.run(() => this.#inner.instanceModule(contract, blockHash));
  }
}
