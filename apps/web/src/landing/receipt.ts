/**
 * What the landing's tab prints: the figures of Scout's latest live run (the run a visitor can
 * start on /verify), or, when this deployment offers no live run or it cannot be read, example
 * figures in the same shape, labelled as an example.
 */
import type { LiveLatest } from '../api/liveRun.js';

export interface TabReceipt {
  readonly tabId: string;
  readonly seller: string;
  /** The paid request, e.g. `GET /v1/agents/1492`. */
  readonly request: string;
  /** Paid calls the receipt lists. */
  readonly calls: number;
  readonly priceMicroCcd: bigint;
  /** ISO date of the run, or null for the example. */
  readonly runDate: string | null;
  readonly source: 'live' | 'example';
}

/** The most lines the tab prints; a longer run shows its first lines and its total. */
export const MAX_LINES = 20;

export const EXAMPLE_RECEIPT: TabReceipt = {
  tabId: '33',
  seller: 'meter',
  request: 'GET /v1/agents/1492',
  calls: 20,
  priceMicroCcd: 5000n,
  runDate: null,
  source: 'example',
};

export function receiptFromLatest(latest: LiveLatest | null): TabReceipt {
  const run = latest?.run ?? null;
  if (run === null) return EXAMPLE_RECEIPT;
  const summary = run.summary;
  const calls = summary === null ? run.start.calls : summary.receipted;
  if (calls < 1) return EXAMPLE_RECEIPT;
  const price = summary === null ? BigInt(run.start.maxPricePerCallMicroCcd) : BigInt(summary.chargedMicroCcd) / BigInt(calls);
  return {
    tabId: run.start.tabId,
    seller: run.start.seller,
    request: run.start.request,
    calls,
    priceMicroCcd: price,
    runDate: (summary?.finishedAt ?? run.start.startedAt).slice(0, 10),
    source: 'live',
  };
}

/** CCD from microCCD, at least three decimals: 5000 → "0.005", 100000 → "0.100", 1234567 → "1.234567". */
export function ccd(micro: bigint): string {
  const neg = micro < 0n;
  const v = neg ? -micro : micro;
  const whole = v / 1_000_000n;
  let frac = (v % 1_000_000n).toString().padStart(6, '0');
  while (frac.length > 3 && frac.endsWith('0')) frac = frac.slice(0, -1);
  return `${neg ? '-' : ''}${whole}.${frac}`;
}

/** The request as it fits a receipt line: the method and path, shortened from the middle. */
export function shortRequest(request: string, max = 22): string {
  return request.length <= max ? request : `${request.slice(0, max - 1)}…`;
}
