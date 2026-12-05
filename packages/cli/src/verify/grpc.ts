/**
 * {@link VerifyChain} over a web-sdk 12 gRPC client (read-only: block item status, block info,
 * instance info and view invocations).
 *
 * The public testnet node rate-limits (HTTP 429) and has slow spells (deadline exceeded, "Waiting
 * for LB pick"). Every read goes through @opentab/registry's `retryRead`: a transient failure is
 * asked again with exponential backoff and jitter, up to 12 attempts within 60 s per read, and never
 * past the command's deadline (`verify demo --timeout`). An answer is never retried: NOT_FOUND is an
 * absent transaction and a failed view fails at once. When the retries run out the read fails with
 * `node_unavailable`, naming the read, the attempts and the last error. An attempt given up at the
 * deadline is cancelled at the transport (registry's `withCallSignal`), not left open until the
 * client's own 30 s gRPC deadline.
 */
import type { AgentView, ContractAddress } from '@opentab/codec';
import { ReadRetryExhaustedError, type ReadRetryOptions, retryRead, withCallSignal } from '@opentab/registry';
import { CliError } from '../errors.js';
import type { TxLookup, VerifyChain } from './chain.js';
import { NodeVerifyChain, type VerifyGrpc } from './nodeReads.js';

// The reads themselves and the summary reduction are browser-safe (nodeReads.ts, `opentab/browser`).
export { txRecordOf, type VerifyGrpc } from './nodeReads.js';

/**
 * Per read: waits of 0.25–0.5 s doubling to 4–8 s (random within each range), at most 12 attempts
 * and 60 s. Measured on the public node, a rate-limit spell can outlast six attempts (about 15 s), so
 * the time budget, not the attempt count, is meant to end a read that keeps failing.
 */
export const VERIFY_READ_RETRY = { attempts: 12, baseDelayMs: 500, maxDelayMs: 8_000, budgetMs: 60_000 } as const satisfies ReadRetryOptions;

/**
 * Runs the node read `read` (named `label`) with the verify kit's retries (`retry`, usually
 * {@link VERIFY_READ_RETRY} plus a deadline). When they run out it fails with `node_unavailable`,
 * naming the read, the attempts and the last error; any other error is thrown unchanged. The gRPC
 * calls `read` makes on a client from `createTestnetGrpcClient` are cancelled when their attempt is
 * given up.
 */
export async function verifyRead<T>(label: string, read: () => Promise<T>, retry: Omit<ReadRetryOptions, 'label'>): Promise<T> {
  try {
    return await retryRead((signal) => withCallSignal(signal, read), { ...retry, label });
  } catch (err) {
    if (err instanceof ReadRetryExhaustedError) throw new CliError('node_unavailable', err.message, { cause: err });
    throw err;
  }
}

export interface GrpcVerifyChainOptions {
  /** Overrides of {@link VERIFY_READ_RETRY}: a shared `deadlineAt`, and the clock in tests. */
  readonly retry?: Omit<ReadRetryOptions, 'label'>;
}

export class GrpcVerifyChain implements VerifyChain {
  readonly #node: NodeVerifyChain;
  readonly #retry: Omit<ReadRetryOptions, 'label'>;
  #retries = 0;

  constructor(client: VerifyGrpc, bureau: ContractAddress, opts: GrpcVerifyChainOptions = {}) {
    this.#retry = { ...VERIFY_READ_RETRY, ...opts.retry };
    this.#node = new NodeVerifyChain(client, bureau, (label, read) => this.#read(label, read));
  }

  /** Node reads asked again so far. */
  retries(): number {
    return this.#retries;
  }

  #read<T>(label: string, read: () => Promise<T>): Promise<T> {
    const onRetry = this.#retry.onRetry;
    return verifyRead(label, read, {
      ...this.#retry,
      onRetry: (info) => {
        this.#retries++;
        onRetry?.(info);
      },
    });
  }

  genesis(): Promise<string> {
    return this.#node.genesis();
  }

  transaction(hash: string): Promise<TxLookup> {
    return this.#node.transaction(hash);
  }

  instanceBalance(contract: ContractAddress, blockHash: string): Promise<bigint> {
    return this.#node.instanceBalance(contract, blockHash);
  }

  instanceModule(contract: ContractAddress, blockHash: string): Promise<string> {
    return this.#node.instanceModule(contract, blockHash);
  }

  bureauView(entrypoint: string, parameter: Uint8Array, blockHash?: string): Promise<Uint8Array> {
    return this.#node.bureauView(entrypoint, parameter, blockHash);
  }

  registryAgent(tokenId: bigint, blockHash: string): Promise<AgentView | null> {
    return this.#node.registryAgent(tokenId, blockHash);
  }
}
