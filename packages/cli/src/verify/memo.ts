/**
 * A per-run cache of the node reads that cannot change: a finalized transaction, and a view,
 * balance, instance module or registry agent at a named block. One `verify demo` reads the same ones many times: a
 * bundle's openTab item runs the tab's checks, each settleTab item runs its settlement's, and each
 * tab item runs every settlement of the tab again. Concurrent asks for one read share it.
 *
 * Never cached: a transaction that is not finalized yet, a view at the last finalized block (no
 * block named), and a read that failed (the next ask reads again). Each cache entry is the read's
 * promise, so a run holds at most the bundle's reads.
 */
import { type AgentView, type ContractAddress, toHex } from '@opentab/codec';
import type { TxLookup, VerifyChain } from './chain.js';

export function memoizeChain(chain: VerifyChain): VerifyChain {
  const txs = new Map<string, Promise<TxLookup>>();
  const reads = new Map<string, Promise<unknown>>();
  let genesis: Promise<string> | null = null;

  /** `read()` once per key; a rejection, or an answer `keep` refuses, is dropped from the cache. */
  function once<T>(cache: Map<string, Promise<T>>, key: string, read: () => Promise<T>, keep: (v: T) => boolean = () => true): Promise<T> {
    const hit = cache.get(key);
    if (hit !== undefined) return hit;
    const p = read();
    cache.set(key, p);
    p.then(
      (v) => {
        if (!keep(v) && cache.get(key) === p) cache.delete(key);
      },
      () => {
        if (cache.get(key) === p) cache.delete(key);
      },
    );
    return p;
  }
  const at = <T>(key: string, read: () => Promise<T>): Promise<T> => once(reads as Map<string, Promise<T>>, key, read);
  const contract = (c: ContractAddress): string => `${c.index}.${c.subindex}`;

  const memo: VerifyChain = {
    genesis: () => {
      genesis ??= chain.genesis().catch((e: unknown) => {
        genesis = null;
        throw e;
      });
      return genesis;
    },
    transaction: (hash) => once(txs, hash, () => chain.transaction(hash), (t) => t.status === 'finalized'),
    instanceBalance: (c, blockHash) => at(`balance:${contract(c)}:${blockHash}`, () => chain.instanceBalance(c, blockHash)),
    bureauView: (entrypoint, parameter, blockHash) =>
      blockHash === undefined ? chain.bureauView(entrypoint, parameter) : at(`view:${entrypoint}:${toHex(parameter)}:${blockHash}`, () => chain.bureauView(entrypoint, parameter, blockHash)),
  };
  const instanceModule = chain.instanceModule?.bind(chain);
  if (instanceModule !== undefined) {
    memo.instanceModule = (c: ContractAddress, blockHash: string): Promise<string> => at(`module:${contract(c)}:${blockHash}`, () => instanceModule(c, blockHash));
  }
  const registryAgent = chain.registryAgent?.bind(chain);
  if (registryAgent !== undefined) {
    memo.registryAgent = (tokenId: bigint, blockHash: string): Promise<AgentView | null> => at(`agent:${tokenId}:${blockHash}`, () => registryAgent(tokenId, blockHash));
  }
  const retries = chain.retries?.bind(chain);
  if (retries !== undefined) memo.retries = retries;
  return memo;
}
