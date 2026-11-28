/** The per-run read cache of `verify demo` (src/verify/memo.ts). */
import { contractAddress } from '@opentab/codec';
import { describe, expect, it } from 'vitest';
import type { TxLookup, VerifyChain } from '../src/verify/chain.js';
import { memoizeChain } from '../src/verify/memo.js';

function counting(over: Partial<VerifyChain> = {}) {
  const n = { tx: 0, view: 0, balance: 0, genesis: 0 };
  const chain: VerifyChain = {
    genesis: async () => (n.genesis++, 'g'),
    transaction: async (hash) => (n.tx++, (hash.startsWith('f') ? { status: 'finalized', tx: { hash } } : { status: 'committed' }) as unknown as TxLookup),
    instanceBalance: async () => (n.balance++, 0n),
    bureauView: async () => (n.view++, Uint8Array.of(1)),
    ...over,
  };
  return { n, chain };
}

describe('memoizeChain', () => {
  it('shares one read of a finalized transaction, also between concurrent asks', async () => {
    const { n, chain } = counting();
    const m = memoizeChain(chain);
    await Promise.all([m.transaction('f1'), m.transaction('f1'), m.transaction('f1')]);
    await m.transaction('f1');
    expect(n.tx).toBe(1);
  });

  it('reads a transaction that is not finalized again', async () => {
    const { n, chain } = counting();
    const m = memoizeChain(chain);
    await m.transaction('c1');
    await m.transaction('c1');
    expect(n.tx).toBe(2);
  });

  it('caches views and balances at a named block, never at the last finalized one', async () => {
    const { n, chain } = counting();
    const m = memoizeChain(chain);
    const p = Uint8Array.of(7);
    await m.bureauView('tabOf', p, 'b1');
    await m.bureauView('tabOf', Uint8Array.of(7), 'b1');
    await m.bureauView('tabOf', p, 'b2');
    await m.bureauView('tabOf', p);
    await m.bureauView('tabOf', p);
    expect(n.view).toBe(4);
    await m.instanceBalance(contractAddress(13064n, 0n), 'b1');
    await m.instanceBalance(contractAddress(13064n, 0n), 'b1');
    expect(n.balance).toBe(1);
  });

  it('does not keep a failed read', async () => {
    let fail = true;
    const { chain } = counting({
      transaction: async () => {
        if (fail) throw new Error('UNAVAILABLE');
        return { status: 'committed' } as TxLookup;
      },
    });
    const m = memoizeChain(chain);
    await expect(m.transaction('f1')).rejects.toThrow('UNAVAILABLE');
    fail = false;
    await expect(m.transaction('f1')).resolves.toEqual({ status: 'committed' });
  });

  it('keeps the optional reads optional and forwards the retry count', async () => {
    const bare = memoizeChain(counting().chain);
    expect(bare.registryAgent).toBeUndefined();
    expect(bare.retries).toBeUndefined();
    let agents = 0;
    const full = memoizeChain(counting({ registryAgent: async () => (agents++, null), retries: () => 5 }).chain);
    await full.registryAgent!(1n, 'b1');
    await full.registryAgent!(1n, 'b1');
    expect(agents).toBe(1);
    expect(full.retries!()).toBe(5);
  });
});
