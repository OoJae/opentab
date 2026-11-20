/**
 * The public testnet node, with retries on transient transport errors for read-only calls. The
 * public node (and the network in front of it) drops connections now and then; a read that fails
 * with `UNAVAILABLE` or a deadline is simply asked again. Sends are never retried here: a
 * transaction is only re-submitted by the code that built it (the facilitator and the client are
 * idempotent on the transaction hash).
 */
import { BlockHash } from '@concordium/web-sdk';
import type { ConcordiumGRPCNodeClient } from '@concordium/web-sdk/nodejs';
import { TESTNET_GENESIS_HEX } from '@opentab/codec';
import { createTestnetGrpcClient } from '@opentab/registry';

/** Read-only unary methods that are safe to call again. */
export const RETRIED_METHODS = [
  'getConsensusStatus',
  'invokeContract',
  'getAccountInfo',
  'getNextAccountNonce',
  'getBlockChainParameters',
  'getBlockItemStatus',
  'waitForTransactionFinalization',
  'getBlockInfo',
  'getInstanceInfo',
  'getCryptographicParameters',
  'getTokenInfo',
  'getModuleSource',
  'getEmbeddedSchema',
] as const;

/** Whether `e` looks like a transport hiccup rather than an answer. */
export function isTransient(e: unknown): boolean {
  const text = `${(e as { code?: unknown })?.code ?? ''} ${e instanceof Error ? e.message : String(e)}`;
  return /UNAVAILABLE|DEADLINE_EXCEEDED|RESOURCE_EXHAUSTED|No connection established|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up|Connection dropped|INTERNAL: Received RST_STREAM/i.test(text);
}

export interface RetryOptions {
  readonly attempts?: number;
  readonly delayMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly onRetry?: (attempt: number, e: unknown) => void;
}

/** Calls `fn` until it succeeds or fails with a non-transient error, at most `attempts` times. */
export async function withRetry<T>(fn: () => Promise<T>, opts: RetryOptions = {}): Promise<T> {
  const attempts = opts.attempts ?? 8;
  const delay = opts.delayMs ?? 1_500;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      if (attempt >= attempts || !isTransient(e)) throw e;
      opts.onRetry?.(attempt, e);
      await sleep(Math.min(delay * attempt, 15_000));
    }
  }
}

/** Wraps the read-only methods of `client` with {@link withRetry}; everything else passes through. */
export function retrying<C extends object>(client: C, opts: RetryOptions = {}): C {
  const wrapped = new Set<string>(RETRIED_METHODS);
  return new Proxy(client, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver) as unknown;
      if (typeof prop !== 'string' || typeof value !== 'function') return value;
      const fn = value as (...args: unknown[]) => unknown;
      if (!wrapped.has(prop)) return fn.bind(target);
      return (...args: unknown[]) => withRetry(() => Promise.resolve(fn.apply(target, args)), opts);
    },
  });
}

/** A TLS client to the public testnet node with retried reads. */
export function testnetNode(opts: RetryOptions & { readonly timeoutMs?: number } = {}): ConcordiumGRPCNodeClient {
  return retrying(createTestnetGrpcClient({ timeoutMs: opts.timeoutMs ?? 30_000 }), opts);
}

/** Fails unless the node's genesis block is the testnet genesis (before any transaction is sent). */
export async function assertTestnetGenesis(client: Pick<ConcordiumGRPCNodeClient, 'getConsensusStatus'>): Promise<string> {
  const genesis = BlockHash.toHexString((await client.getConsensusStatus()).genesisBlock);
  if (genesis !== TESTNET_GENESIS_HEX) throw new Error(`the node is not testnet: genesis ${genesis}, expected ${TESTNET_GENESIS_HEX}`);
  return genesis;
}
