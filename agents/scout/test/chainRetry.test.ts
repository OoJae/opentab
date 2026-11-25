import { RpcError } from '@concordium/web-sdk';
import { describe, expect, it } from 'vitest';
import { retryingChainReader } from '../src/chainRetry.js';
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
