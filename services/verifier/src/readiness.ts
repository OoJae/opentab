/**
 * Readiness for `GET /healthz`: whether a new line can open right now, beyond the database the
 * process itself needs. It checks:
 *
 * - the verification service answers (`cvs_unreachable` otherwise): it anchors every request;
 * - keyd answers and is not stopped (`keyd_unavailable`), when keyd holds the attestor key;
 * - the ANCHOR account's available balance, a public node read, is at least the low-float
 *   threshold (`anchor_low_float`), or could be read at all (`anchor_balance_unknown`). A failed
 *   read reuses the last balance read within `balanceGraceMs`: the public node often answers a
 *   single read with HTTP 429, and that alone does not stop a line from opening;
 * - the daily anchor budget is not used up (`anchor_budget_exhausted`): once it is, no request
 *   anchors and no line opens until its window ends.
 *
 * A failed check makes the status `degraded` with the alarm named; the HTTP answer stays 200, so a
 * deploy is not blocked by a dependency that starts later, while the uptime monitor reports it.
 * Results are reused for `cacheMs`, and concurrent checks share one run: the public node answers
 * bursts with HTTP 429, and health checks come often.
 */

export type ReadinessAlarm = 'cvs_unreachable' | 'keyd_unavailable' | 'anchor_low_float' | 'anchor_balance_unknown' | 'anchor_budget_exhausted';

export interface ReadinessProbes {
  /** Resolves when the verification service answers. */
  readonly cvs: () => Promise<void>;
  /** Resolves when keyd answers and signs; null when seed files sign (dev and CI). */
  readonly keyd: (() => Promise<void>) | null;
  /** The ANCHOR account's available balance, microCCD. */
  readonly anchorBalance: () => Promise<bigint>;
  /** Anchors the daily budget has left; absent, the budget is not checked. */
  readonly anchorsLeftToday?: () => number;
}

export interface ReadinessOptions {
  /** Base58 address of the ANCHOR account (reported, never read from the request). */
  readonly anchorAccount: string;
  /** `anchor_low_float` below this balance, microCCD. */
  readonly lowFloatMicroCcd: bigint;
  readonly now: () => number;
  /** How long a result is reused (default 30 s). */
  readonly cacheMs?: number;
  /** Per probe (default 5 s); a probe that takes longer counts as failed. */
  readonly timeoutMs?: number;
  /**
   * How long the last balance read stands in for a failed read (default 5 min). Only when no read
   * succeeded within it is `anchor_balance_unknown` raised.
   */
  readonly balanceGraceMs?: number;
}

export interface ReadinessReport {
  readonly status: 'ok' | 'degraded';
  readonly alarms: readonly ReadinessAlarm[];
  readonly cvs: 'ok' | 'unreachable';
  readonly keyd: 'ok' | 'unavailable' | 'not_used';
  readonly anchor: {
    readonly address: string;
    /** Null when no read succeeded within the grace period. */
    readonly balanceMicroCcd: string | null;
    /** ISO time of the read the balance comes from (earlier than `checkedAt` when reused). */
    readonly balanceReadAt: string | null;
    readonly lowFloatMicroCcd: string;
    readonly lowFloat: boolean | null;
  };
  /** ISO time the checks ran. */
  readonly checkedAt: string;
}

class ProbeTimeout extends Error {
  override readonly name = 'ProbeTimeout';
}

async function within<T>(ms: number, run: () => Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      run(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new ProbeTimeout('probe timed out')), ms);
        timer.unref();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export class Readiness {
  readonly #probes: ReadinessProbes;
  readonly #opts: Required<ReadinessOptions>;
  #last: { readonly at: number; readonly report: ReadinessReport } | null = null;
  #running: Promise<ReadinessReport> | null = null;
  /** The last balance that was read, and when. */
  #balance: { readonly at: number; readonly value: bigint } | null = null;

  constructor(probes: ReadinessProbes, opts: ReadinessOptions) {
    this.#probes = probes;
    this.#opts = { cacheMs: 30_000, timeoutMs: 5_000, balanceGraceMs: 300_000, ...opts };
  }

  /** The latest report, run again once it is older than `cacheMs`. Never throws. */
  async check(): Promise<ReadinessReport> {
    const now = this.#opts.now();
    if (this.#last !== null && now - this.#last.at < this.#opts.cacheMs) return this.#last.report;
    if (this.#running === null) {
      this.#running = this.#run().finally(() => {
        this.#running = null;
      });
    }
    return this.#running;
  }

  async #run(): Promise<ReadinessReport> {
    const { timeoutMs } = this.#opts;
    const ok = (p: Promise<unknown>): Promise<boolean> => p.then(() => true, () => false);
    const keydProbe = this.#probes.keyd;
    const [cvs, keyd, read] = await Promise.all([
      ok(within(timeoutMs, this.#probes.cvs)),
      keydProbe === null ? Promise.resolve(null) : ok(within(timeoutMs, keydProbe)),
      within(timeoutMs, this.#probes.anchorBalance).then(
        (b) => b,
        () => null,
      ),
    ]);
    const at = this.#opts.now();
    if (read !== null) this.#balance = { at, value: read };
    const recent = this.#balance !== null && at - this.#balance.at <= this.#opts.balanceGraceMs ? this.#balance : null;
    const lowFloat = recent === null ? null : recent.value < this.#opts.lowFloatMicroCcd;
    const budgetExhausted = this.#probes.anchorsLeftToday !== undefined && this.#probes.anchorsLeftToday() <= 0;
    const alarms: ReadinessAlarm[] = [];
    if (!cvs) alarms.push('cvs_unreachable');
    if (keyd === false) alarms.push('keyd_unavailable');
    if (recent === null) alarms.push('anchor_balance_unknown');
    else if (lowFloat === true) alarms.push('anchor_low_float');
    if (budgetExhausted) alarms.push('anchor_budget_exhausted');
    const report: ReadinessReport = {
      status: alarms.length === 0 ? 'ok' : 'degraded',
      alarms,
      cvs: cvs ? 'ok' : 'unreachable',
      keyd: keyd === null ? 'not_used' : keyd ? 'ok' : 'unavailable',
      anchor: {
        address: this.#opts.anchorAccount,
        balanceMicroCcd: recent === null ? null : recent.value.toString(),
        balanceReadAt: recent === null ? null : new Date(recent.at).toISOString(),
        lowFloatMicroCcd: this.#opts.lowFloatMicroCcd.toString(),
        lowFloat,
      },
      checkedAt: new Date(at).toISOString(),
    };
    this.#last = { at, report };
    return report;
  }
}

/** What {@link keydProbe} reads from keyd (`KeydClient.status`). */
export interface KeydStatusSource {
  status(): Promise<{ readonly failure: string | null; readonly keys: readonly { readonly name: string }[] }>;
}

/** The keyd probe: keyd answers, has not stopped signing, and holds the attestor key `keyName`. */
export function keydProbe(keyd: KeydStatusSource, keyName: string): () => Promise<void> {
  return async () => {
    const status = await keyd.status();
    if (status.failure !== null) throw new Error('keyd stopped signing');
    if (!status.keys.some((k) => k.name === keyName)) throw new Error('keyd does not hold the attestor key');
  };
}
