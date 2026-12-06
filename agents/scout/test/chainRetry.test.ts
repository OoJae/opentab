import { RpcError } from '@concordium/web-sdk';
import { describe, expect, it } from 'vitest';
import { ClientError, type ClientChain } from '@opentab/client';
import { retryingChainReader, retryingClientChain } from '../src/chainRetry.js';
import type { ChainReader } from '../src/ports.js';

const fast = { sleep: async () => {}, random: () => 0 };

describe('retryingChainReader', () => {
  it('waits out the node rate limiting (429 as UNAVAILABLE) and returns the read', async () => {
    let calls = 0;
    const inner = {
      agentOf: async () => {
        calls++;
        if (calls < 3) throw new RpcError('Received HTTP status code 429', 'UNAVAILABLE');
        return null;
      },
      ownerOfKey: async () => null,
      accountEvidence: async () => {
        throw new Error('unused');
      },
    } as unknown as ChainReader;
    const retries: number[] = [];
    const chain = retryingChainReader(inner, { retry: fast, onRetry: (i) => retries.push(i.attempt) });
    await expect(chain.agentOf(5n)).resolves.toBeNull();
    expect(calls).toBe(3);
    expect(retries).toEqual([1, 2]);
  });

  it('does not retry a permanent error', async () => {
    let calls = 0;
    const inner = {
      agentOf: async () => null,
      ownerOfKey: async () => null,
      accountEvidence: async () => {
        calls++;
        throw new RpcError('no such account', 'NOT_FOUND');
      },
    } as unknown as ChainReader;
    const chain = retryingChainReader(inner, { retry: fast });
    await expect(chain.accountEvidence('3dEYKfpWvasEeGJyfeRPvu28exxzWgn6jiXh98QaEYPZ6CDNBG')).rejects.toThrow();
    expect(calls).toBe(1);
  });
});

describe('retryingClientChain', () => {
  const view = { status: 'Active' } as never;

  it('retries the buyer client\'s views and nonce reads through a rate-limit spell', async () => {
    let tabReads = 0;
    let nonceReads = 0;
    const inner: ClientChain = {
      tabOf: async () => {
        tabReads++;
        if (tabReads < 3) throw new RpcError('Received HTTP status code 429', 'UNAVAILABLE');
        return view;
      },
      lineOf: async () => null,
      nextNonce: async () => {
        nonceReads++;
        if (nonceReads < 2) throw new RpcError('Deadline exceeded', 'DEADLINE_EXCEEDED');
        return 21n;
      },
      dryRun: async () => 100n,
    };
    const chain = retryingClientChain(inner, { retry: fast });
    expect(await chain.tabOf(33n)).toBe(view);
    expect(await chain.nextNonce('3dEYKfpWvasEeGJyfeRPvu28exxzWgn6jiXh98QaEYPZ6CDNBG')).toBe(21n);
    expect([tabReads, nonceReads]).toEqual([3, 2]);
  });

  it('never retries an answer, and passes the self-paid send through once', async () => {
    let dryRuns = 0;
    const sent: string[] = [];
    const inner: ClientChain = {
      tabOf: async () => null,
      lineOf: async () => null,
      nextNonce: async () => 0n,
      dryRun: async () => {
        dryRuns++;
        throw new ClientError('dry_run_failed', 'settleTab would be rejected (OverLimit)');
      },
      sendSelfPaid: async (hex) => {
        sent.push(hex);
        throw new RpcError('Received HTTP status code 429', 'UNAVAILABLE');
      },
    };
    const chain = retryingClientChain(inner, { retry: fast });
    await expect(chain.dryRun({ invoker: 'x', entrypoint: 'settleTab', parameter: new Uint8Array(), amount: 0n })).rejects.toMatchObject({ code: 'dry_run_failed' });
    expect(dryRuns).toBe(1);
    await expect(chain.sendSelfPaid?.('abcd')).rejects.toThrow(/429/);
    expect(sent).toEqual(['abcd']);
    expect(retryingClientChain({ ...inner, sendSelfPaid: undefined } as never).sendSelfPaid).toBeUndefined();
  });
});

describe('retryingChainReader with a settlement gate', () => {
  it('waits for the gate before each evidence read', async () => {
    const order: string[] = [];
    let open!: () => void;
    const gate = new Promise<void>((r) => {
      open = r;
    });
    const inner = { agentOf: async () => (order.push('read'), null), ownerOfKey: async () => null, accountEvidence: async () => null } as unknown as ChainReader;
    const chain = retryingChainReader(inner, { retry: fast, before: () => (order.push('turn'), gate) });
    const read = chain.agentOf(1n);
    await new Promise((r) => setTimeout(r, 5));
    expect(order).toEqual(['turn']);
    open();
    await read;
    expect(order).toEqual(['turn', 'read']);
  });
});
