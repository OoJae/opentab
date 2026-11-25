/**
 * Scout's evidence reads with retries. A full run reads every Active agent (1,222 on 25 Nov 2026),
 * and the public node answers bursts with HTTP 429 (`UNAVAILABLE`): without retries 778 of 1,222
 * agents ended `unknown` ("the chain could not be read"). Each read now waits out a rate-limit
 * spell (waits from 1 s doubling to 15 s, up to 8 attempts within 90 s) before it gives up.
 */
import { type ReadRetryInfo, type ReadRetryOptions, retryRead } from '@opentab/registry';
import type { ChainReader } from './ports.js';

export const EVIDENCE_READ_RETRY = { attempts: 8, baseDelayMs: 1_000, maxDelayMs: 15_000, budgetMs: 90_000 } as const satisfies ReadRetryOptions;

/** `inner` with every read retried on transient node errors (429, UNAVAILABLE, deadlines). */
export function retryingChainReader(
  inner: ChainReader,
  opts: { readonly onRetry?: (info: ReadRetryInfo) => void; readonly retry?: Omit<ReadRetryOptions, 'label' | 'onRetry'> } = {},
): ChainReader {
  const base: ReadRetryOptions = { ...EVIDENCE_READ_RETRY, ...opts.retry, ...(opts.onRetry === undefined ? {} : { onRetry: opts.onRetry }) };
  return {
    agentOf: (...args: Parameters<ChainReader['agentOf']>) => retryRead(() => inner.agentOf(...args), { ...base, label: 'agentOf' }),
    ownerOfKey: (...args: Parameters<ChainReader['ownerOfKey']>) => retryRead(() => inner.ownerOfKey(...args), { ...base, label: 'ownerOfKey' }),
    accountEvidence: (...args: Parameters<ChainReader['accountEvidence']>) => retryRead(() => inner.accountEvidence(...args), { ...base, label: 'accountEvidence' }),
  };
}
