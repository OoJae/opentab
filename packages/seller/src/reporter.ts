/**
 * Automatic default reports (spec §2.8, §3.7 reportDefault, §4).
 *
 * For every tab with calls, once the report window of a cycle has opened
 * (`now >= end(cycle) + grace_ms + settle_window_ms`), the reporter takes the latest such cycle and
 * the buyer's highest voucher on each lane issued between the tab's `opened_at` and the end of that
 * cycle. It computes what `reportDefault` will prove, exactly as the contract does
 * (`Σ_lanes max(recorded charged_cumulative, voucher acked_cumulative)`, capped at
 * `settled_total + limit`), and reports only when that exceeds both `settled_total` and
 * `reported_total`. It signs ReportV1 (codec `reportFor`: `issued_at` = the end of the cycle) with
 * the seller key, encodes `ReportDefaultParams` with the codec and submits it through the
 * facilitator's `POST /relay`. While a tab stays Defaulted, later cycles are reported as more debt
 * becomes provable.
 *
 * When the contract refuses a report, the facilitator's answer names the reject (`bureauError`):
 * - `TooEarly`: the chain's block time has not reached the report window that the reporter's clock
 *   already passed; the same cycle is retried `tooEarlyRetryMs` (10 s) after the window opened or
 *   the last attempt, whichever is later, instead of after the generic `retryAfterMs` backoff;
 * - `NoDebt`: the chain says the evidence proves nothing beyond what is settled or already
 *   reported; the cycle is not tried again unless the evidence later proves a larger total.
 */
import {
  type ContractAddress,
  decodeVoucherV1,
  encodeReportDefaultParams,
  MAX_REPORT_VOUCHERS,
  reportFor,
  type SignedVoucher,
  type TabView,
} from '@opentab/codec';
import { type Clock, type SellerConfig, systemClock } from './config.js';
import { cycleEndOf, latestReportableCycle, reportOpensAt } from './cycles.js';
import type { BureauPort, RelayPort } from './ports.js';
import type { SellerSigner } from './signer.js';
import type { SellerStore } from './store/types.js';

export interface ReportInput {
  readonly genesis: Uint8Array;
  readonly bureau: ContractAddress;
  readonly tabId: bigint;
  readonly cycle: number;
  /** One per lane, increasing lanes, at most 16. */
  readonly vouchers: readonly SignedVoucher[];
  /** From tabOf. */
  readonly openedAt: bigint;
  readonly cycleMs: bigint;
}

/** Signs the ReportV1 for `input` and encodes the `reportDefault` parameter a relay sends. */
export async function buildReportDefault(
  input: ReportInput,
  signer: Pick<SellerSigner, 'signReport'>,
): Promise<{ parameter: Uint8Array; reportSig: Uint8Array; vouchersHash: Uint8Array }> {
  if (input.vouchers.length > MAX_REPORT_VOUCHERS) throw new RangeError(`at most ${MAX_REPORT_VOUCHERS} vouchers`);
  const vouchers = [...input.vouchers];
  const report = reportFor({ ...input, vouchers });
  const reportSig = await signer.signReport(report);
  const parameter = encodeReportDefaultParams({ tabId: input.tabId, cycle: input.cycle, vouchers, reportSig });
  return { parameter, reportSig, vouchersHash: report.vouchersHash };
}

/** The contract's proven total for `vouchers` on `tab` (spec §3.7 reportDefault, check 6). */
export function provenTotal(tab: Pick<TabView, 'lanes' | 'settledTotal' | 'limit'>, vouchers: readonly SignedVoucher[]): bigint {
  const perLane = tab.lanes.map((l) => l.chargedCumulative);
  for (const { voucher } of vouchers) {
    const recorded = perLane[voucher.lane];
    if (recorded !== undefined && voucher.ackedCumulative > recorded) perLane[voucher.lane] = voucher.ackedCumulative;
  }
  const total = perLane.reduce((a, b) => a + b, 0n);
  const cap = tab.settledTotal + tab.limit;
  return total < cap ? total : cap;
}

export type ReportOutcome =
  | {
      readonly tabId: bigint;
      readonly kind: 'submitted';
      readonly cycle: number;
      readonly proven: bigint;
      readonly txHash: string;
      readonly blockHash: string;
    }
  | {
      readonly tabId: bigint;
      readonly kind: 'failed';
      readonly cycle: number;
      readonly proven: bigint;
      readonly error: string;
      /** The contract's reject name (`TooEarly`, `NoDebt`, ...) or the relay's error code; null if unknown. */
      readonly errorCode: string | null;
    }
  | { readonly tabId: bigint; readonly kind: 'skipped'; readonly reason: SkipReason };

export type SkipReason =
  | 'unknown_tab'
  | 'wrong_seller'
  | 'closed'
  | 'not_due'
  | 'no_debt'
  | 'already_reported'
  | 'backoff'
  /** The chain refused the report as TooEarly; it is retried shortly. */
  | 'too_early'
  | 'chain_unavailable';

/** The contract rejects the reporter reacts to (spec §3.11). */
const TOO_EARLY = 'TooEarly';
const NO_DEBT = 'NoDebt';

/**
 * The machine-readable reason of a relay failure: the contract's reject name when the facilitator
 * reported one (`RelayError.bureauError`), else the relay's error code, else null. Read by shape so
 * any {@link RelayPort} implementation can surface it.
 */
function errorCodeOf(e: unknown): string | null {
  if (typeof e !== 'object' || e === null) return null;
  const { bureauError, code } = e as { bureauError?: unknown; code?: unknown };
  if (typeof bureauError === 'string' && bureauError !== '') return bureauError;
  return typeof code === 'string' && code !== '' ? code : null;
}

export interface DefaultReporterDeps {
  readonly config: SellerConfig;
  /** Read fresh (uncached): reports must see the chain's current settled and reported totals. */
  readonly bureau: BureauPort;
  readonly store: SellerStore;
  readonly signer: Pick<SellerSigner, 'signReport'>;
  readonly relay: RelayPort;
  readonly clock?: Clock;
  /** Wait this long after a failed submission before retrying the same cycle. Default 60 s. */
  readonly retryAfterMs?: number;
  /**
   * After a `TooEarly` refusal, retry this long after the later of the report window's opening and
   * the refused attempt (the chain's block time lags the reporter's clock). Default 10 s.
   */
  readonly tooEarlyRetryMs?: number;
  /** Called with every outcome of {@link DefaultReporter.tick}. */
  readonly onOutcome?: (outcome: ReportOutcome) => void;
}

export class DefaultReporter {
  readonly #d: DefaultReporterDeps;
  readonly #clock: Clock;
  readonly #retryAfter: bigint;
  readonly #tooEarlyRetry: bigint;
  #timer: ReturnType<typeof setInterval> | undefined;
  #running: Promise<ReportOutcome[]> | undefined;

  constructor(deps: DefaultReporterDeps) {
    this.#d = deps;
    this.#clock = deps.clock ?? systemClock;
    this.#retryAfter = BigInt(deps.retryAfterMs ?? 60_000);
    this.#tooEarlyRetry = BigInt(deps.tooEarlyRetryMs ?? 10_000);
  }

  /** Considers one tab and reports it when a report is due. */
  async reportTab(tabId: bigint): Promise<ReportOutcome> {
    const skip = (reason: SkipReason): ReportOutcome => ({ tabId, kind: 'skipped', reason });
    const { config, bureau, store } = this.#d;
    const now = this.#clock();
    let tab: TabView | null;
    try {
      tab = await bureau.tabOf(tabId);
    } catch {
      return skip('chain_unavailable');
    }
    if (tab === null) return skip('unknown_tab');
    if (tab.sellerToken !== config.sellerToken) return skip('wrong_seller');
    if (tab.status === 'Closed') {
      await store.retireTab(tabId);
      return skip('closed');
    }
    const cycle = latestReportableCycle(tab, now);
    if (cycle === null) return skip('not_due');

    const records = await store.highestVouchers(tabId, tab.openedAt, cycleEndOf(tab, BigInt(cycle)));
    const vouchers: SignedVoucher[] = records
      .map((r) => ({ voucher: decodeVoucherV1(r.voucher), sig: r.sig }))
      .filter(({ voucher }) => voucher.lane < tab.maxLanes && voucher.ackedCumulative > (tab.lanes[voucher.lane]?.chargedCumulative ?? 0n))
      .slice(0, MAX_REPORT_VOUCHERS);
    const proven = provenTotal(tab, vouchers);
    if (proven <= tab.settledTotal || proven <= tab.reportedTotal) return skip('no_debt');

    const history = (await store.reports(tabId)).filter((r) => r.cycle === cycle);
    if (history.some((r) => r.status === 'submitted' && r.proven >= proven)) return skip('already_reported');
    // The chain refused this evidence as NoDebt: stop, unless the evidence now proves more.
    if (history.some((r) => r.status === 'failed' && r.errorCode === NO_DEBT && r.proven >= proven)) return skip('no_debt');
    const last = history.at(-1);
    if (last?.status === 'failed') {
      if (last.errorCode === TOO_EARLY) {
        const opens = reportOpensAt(tab, BigInt(cycle));
        if (now < (last.at > opens ? last.at : opens) + this.#tooEarlyRetry) return skip('too_early');
      } else if (last.errorCode !== NO_DEBT && now - last.at < this.#retryAfter) {
        return skip('backoff');
      }
    }

    const built = await buildReportDefault(
      { genesis: config.genesis, bureau: config.bureau, tabId, cycle, vouchers, openedAt: tab.openedAt, cycleMs: tab.cycleMs },
      this.#d.signer,
    );
    const base = { tabId, cycle, proven, vouchersHash: built.vouchersHash, at: now };
    try {
      const sent = await this.#d.relay.relay('reportDefault', built.parameter);
      await store.recordReport({ ...base, status: 'submitted', txHash: sent.txHash, blockHash: sent.blockHash, error: null, errorCode: null });
      return { tabId, kind: 'submitted', cycle, proven, txHash: sent.txHash, blockHash: sent.blockHash };
    } catch (e) {
      const error = (e as Error).message;
      const errorCode = errorCodeOf(e);
      await store.recordReport({ ...base, status: 'failed', txHash: null, blockHash: null, error, errorCode });
      return { tabId, kind: 'failed', cycle, proven, error, errorCode };
    }
  }

  /** One pass over every tracked tab. Concurrent calls share the running pass. */
  tick(): Promise<ReportOutcome[]> {
    this.#running ??= (async () => {
      try {
        const out: ReportOutcome[] = [];
        for (const tabId of await this.#d.store.trackedTabs()) {
          const outcome = await this.reportTab(tabId);
          this.#d.onOutcome?.(outcome);
          out.push(outcome);
        }
        return out;
      } finally {
        this.#running = undefined;
      }
    })();
    return this.#running;
  }

  /** Runs {@link DefaultReporter.tick} every `intervalMs`. Errors go to `onError`. */
  start(intervalMs: number, onError: (e: unknown) => void = () => {}): void {
    if (this.#timer !== undefined) return;
    this.#timer = setInterval(() => {
      this.tick().catch(onError);
    }, intervalMs);
    this.#timer.unref();
  }

  stop(): void {
    if (this.#timer !== undefined) clearInterval(this.#timer);
    this.#timer = undefined;
  }
}
