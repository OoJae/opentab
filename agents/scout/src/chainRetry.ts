/**
 * Scout's chain reads with retries. A full run reads every Active agent (1,222 on 25 Nov 2026),
 * and the public node answers bursts with HTTP 429 (`UNAVAILABLE`): without retries 778 of 1,222
 * agents ended `unknown` ("the chain could not be read"). Each evidence read now waits out a
 * rate-limit spell (waits from 1 s doubling to 15 s, up to 8 attempts within 90 s) before it gives
 * up, and first waits while a settlement check has the node near a grace deadline (`before`, the
 * settlement gate's `evidenceTurn`).
 *
 * The buyer client's own reads (tab and line views, the wallet nonce, dry runs) share the node:
 * on 28 Nov 2026 the settlement check logged `UNAVAILABLE` twice per seller. They are retried too
 * ({@link retryingClientChain}), with a shorter budget so a settlement stays inside its deadline.
 * A transaction is never re-sent from here: the self-paid fallback passes through unchanged.
 */
import type { ClientChain } from '@opentab/client';
import { type ReadRetryInfo, type ReadRetryOptions, retryRead } from '@opentab/registry';
import type { ChainReader } from './ports.js';

export const EVIDENCE_READ_RETRY = { attempts: 8, baseDelayMs: 1_000, maxDelayMs: 15_000, budgetMs: 90_000 } as const satisfies ReadRetryOptions;

/** Settlement reads: up to 6 attempts within 45 s, waits of 1 s doubling to 10 s. */
export const SETTLEMENT_READ_RETRY = { attempts: 6, baseDelayMs: 1_000, maxDelayMs: 10_000, budgetMs: 45_000 } as const satisfies ReadRetryOptions;

type RetryOpts = { readonly onRetry?: (info: ReadRetryInfo) => void; readonly retry?: Omit<ReadRetryOptions, 'label' | 'onRetry'> };

/**
 * `inner` with every read retried on transient node errors (429, UNAVAILABLE, deadlines). `before`
 * is awaited before each read.
 */
export function retryingChainReader(inner: ChainReader, opts: RetryOpts & { readonly before?: () => Promise<void> } = {}): ChainReader {
  const base: ReadRetryOptions = { ...EVIDENCE_READ_RETRY, ...opts.retry, ...(opts.onRetry === undefined ? {} : { onRetry: opts.onRetry }) };
  const before = opts.before ?? (() => Promise.resolve());
  const read = async <T>(label: string, fn: () => Promise<T>): Promise<T> => {
    await before();
    return retryRead(fn, { ...base, label });
  };
  return {
    agentOf: (...args: Parameters<ChainReader['agentOf']>) => read('agentOf', () => inner.agentOf(...args)),
    ownerOfKey: (...args: Parameters<ChainReader['ownerOfKey']>) => read('ownerOfKey', () => inner.ownerOfKey(...args)),
    accountEvidence: (...args: Parameters<ChainReader['accountEvidence']>) => read('accountEvidence', () => inner.accountEvidence(...args)),
  };
}

/**
 * The buyer client's chain with every read retried on transient node errors. An answer (a view
 * that failed, a dry run the contract would reject) is never retried, and `sendSelfPaid` (a
 * transaction) is passed through as it is.
 */
export function retryingClientChain(inner: ClientChain, opts: RetryOpts = {}): ClientChain {
  const base: ReadRetryOptions = { ...SETTLEMENT_READ_RETRY, ...opts.retry, ...(opts.onRetry === undefined ? {} : { onRetry: opts.onRetry }) };
  const chain: ClientChain = {
    tabOf: (tabId) => retryRead(() => inner.tabOf(tabId), { ...base, label: 'tabOf' }),
    lineOf: (lineId) => retryRead(() => inner.lineOf(lineId), { ...base, label: 'lineOf' }),
    nextNonce: (address) => retryRead(() => inner.nextNonce(address), { ...base, label: 'nextNonce' }),
    dryRun: (request) => retryRead(() => inner.dryRun(request), { ...base, label: `dryRun ${request.entrypoint}` }),
  };
  const selfPaid = inner.sendSelfPaid;
  if (selfPaid !== undefined) chain.sendSelfPaid = (transactionHex) => selfPaid.call(inner, transactionHex);
  return chain;
}
