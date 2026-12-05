/**
 * The verify page's per-page cache of node reads (lib/nodeChecks.ts `memoChain`), with the rules of
 * the CLI's `memoizeChain` (packages/cli/src/verify/memo.ts): a finalized transaction and a read at a
 * named block are read once; a transaction that is not finalized yet, a view at the last finalized
 * block and a read that failed are read again.
 */
import { contractAddress } from '@opentab/codec';
import type { TxLookup, VerifyChain } from '@useopentab/cli/browser';
import { describe, expect, it } from 'vitest';
import { memoChain } from '../src/lib/nodeChecks.js';

const HASH = 'ab'.repeat(32);
const BLOCK = 'cd'.repeat(32);

/** A chain that counts its reads; `answers` scripts each read in turn (an Error is thrown). */
function counting(answers: { tx?: (TxLookup | Error)[]; view?: (Uint8Array | Error)[]; genesis?: (string | Error)[] } = {}) {
  const reads: string[] = [];
  const next = <T>(list: (T | Error)[] | undefined, fallback: T): T => {
    const v = list === undefined || list.length === 0 ? fallback : (list.length === 1 ? list[0] : list.shift()) as T | Error;
    if (v instanceof Error) throw v;
    return v;
  };
  const chain: VerifyChain = {
    genesis: async () => {
      reads.push('genesis');
      return next(answers.genesis, 'g');
    },
    transaction: async (hash) => {
      reads.push(`tx ${hash}`);
      return next<TxLookup>(answers.tx, { status: 'absent' });
    },
    instanceBalance: async () => {
      reads.push('balance');
      return 1n;
    },
    bureauView: async (entrypoint, _p, blockHash) => {
      reads.push(`view ${entrypoint}@${blockHash ?? 'last'}`);
      return next(answers.view, new Uint8Array([1]));
    },
    registryAgent: async (tokenId, blockHash) => {
      reads.push(`agent ${tokenId}@${blockHash}`);
      return null;
    },
    instanceModule: async (c, blockHash) => {
      reads.push(`module ${c.index}@${blockHash}`);
      return 'ef'.repeat(32);
    },
    retries: () => 3,
  };
  return { chain, reads };
}

describe('memoChain', () => {
  it('reads a view at a named block, a balance, an instance module and a registry agent once', async () => {
    const { chain, reads } = counting();
    const memo = memoChain(chain);
    for (let i = 0; i < 3; i++) {
      await memo.bureauView('lineOf', new Uint8Array([7]), BLOCK);
      await memo.instanceBalance(contractAddress(1n, 0n), BLOCK);
      await memo.registryAgent?.(5n, BLOCK);
      // Passed on, as the CLI's memoizeChain does: verify demo's bureau module check reads it per block.
      expect(await memo.instanceModule?.(contractAddress(13064n, 0n), BLOCK)).toBe('ef'.repeat(32));
    }
    expect(reads).toEqual([`view lineOf@${BLOCK}`, 'balance', `agent 5@${BLOCK}`, `module 13064@${BLOCK}`]);
    expect(memo.retries?.()).toBe(3);
  });

  it('passes on only the optional reads the chain has', () => {
    const { chain } = counting();
    const { instanceModule: _m, registryAgent: _a, retries: _r, ...bare } = chain;
    const memo = memoChain(bare);
    expect(memo.instanceModule).toBeUndefined();
    expect(memo.registryAgent).toBeUndefined();
    expect(memo.retries).toBeUndefined();
  });

  it('reads a view at the last finalized block every time', async () => {
    const { chain, reads } = counting();
    const memo = memoChain(chain);
    await memo.bureauView('config', new Uint8Array());
    await memo.bureauView('config', new Uint8Array());
    expect(reads).toEqual(['view config@last', 'view config@last']);
  });

  it('reads a transaction again until it is finalized, then never again', async () => {
    const finalized = { status: 'finalized', tx: { hash: HASH } } as unknown as TxLookup;
    const { chain, reads } = counting({ tx: [{ status: 'committed' }, finalized] });
    const memo = memoChain(chain);
    expect((await memo.transaction(HASH)).status).toBe('committed');
    expect((await memo.transaction(HASH)).status).toBe('finalized');
    expect((await memo.transaction(HASH)).status).toBe('finalized');
    expect(reads).toEqual([`tx ${HASH}`, `tx ${HASH}`]);
  });

  it('reads again after a failed read, instead of keeping the failure for the whole page', async () => {
    const { chain, reads } = counting({ view: [new Error('UNAVAILABLE'), new Uint8Array([2])], genesis: [new Error('down'), 'g'] });
    const memo = memoChain(chain);
    await expect(memo.bureauView('tabOf', new Uint8Array([1]), BLOCK)).rejects.toThrow('UNAVAILABLE');
    expect(await memo.bureauView('tabOf', new Uint8Array([1]), BLOCK)).toEqual(new Uint8Array([2]));
    await expect(memo.genesis()).rejects.toThrow('down');
    expect(await memo.genesis()).toBe('g');
    expect(await memo.genesis()).toBe('g');
    expect(reads.filter((r) => r.startsWith('view'))).toHaveLength(2);
    expect(reads.filter((r) => r === 'genesis')).toHaveLength(2);
  });

  it('shares one read between concurrent asks', async () => {
    const { chain, reads } = counting();
    const memo = memoChain(chain);
    await Promise.all([memo.bureauView('lineOf', new Uint8Array([7]), BLOCK), memo.bureauView('lineOf', new Uint8Array([7]), BLOCK)]);
    expect(reads).toEqual([`view lineOf@${BLOCK}`]);
  });
});
