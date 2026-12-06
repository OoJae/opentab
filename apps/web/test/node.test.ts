/**
 * The page's node: the verify kit's own chain port (opentab/browser `NodeVerifyChain`) over a
 * gRPC-web client, with a short retry for the public node's rate limits and slow spells. Answers
 * are never asked again: an unknown transaction is absent at once.
 */
import { BlockHash, TransactionHash } from '@concordium/web-sdk';
import { contractAddress, TESTNET_GENESIS_HEX } from '@opentab/codec';
import type { VerifyGrpc } from '@useopentab/cli/browser';
import { describe, expect, it } from 'vitest';
import { createNode, createNodeChain, isTransientNodeError, NODE_READ_RETRY, type NodeGrpc, nodeAddress } from '../src/api/node.js';

const BUREAU = contractAddress(13064n, 0n);
const rpcError = (code: string, message = code): Error => Object.assign(new Error(message), { name: 'RpcError', code });

function client(over: Partial<NodeGrpc>): NodeGrpc {
  const unused = async (): Promise<never> => {
    throw new Error('not used');
  };
  return { getBlockItemStatus: unused, getBlockInfo: unused, getInstanceInfo: unused, invokeContract: unused, getConsensusStatus: unused, getNextAccountNonce: unused, ...over } as NodeGrpc;
}

function chain(c: NodeGrpc) {
  const sleeps: number[] = [];
  const node = createNodeChain('https://node.opentab.example:20000', BUREAU, {
    client: async () => c,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    random: () => 0.5,
  });
  return { node, sleeps };
}

describe('createNodeChain', () => {
  it('asks again after a rate limit or a slow spell, then answers', async () => {
    let calls = 0;
    const { node, sleeps } = chain(
      client({
        getConsensusStatus: (async () => {
          calls++;
          if (calls === 1) throw rpcError('RESOURCE_EXHAUSTED', 'Too Many Requests');
          if (calls === 2) throw rpcError('UNAVAILABLE');
          return { genesisBlock: BlockHash.fromHexString(TESTNET_GENESIS_HEX) };
        }) as unknown as VerifyGrpc['getConsensusStatus'],
      }),
    );
    expect(await node.genesis()).toBe(TESTNET_GENESIS_HEX);
    expect(calls).toBe(3);
    expect(sleeps).toHaveLength(2);
    expect(sleeps[1]).toBeGreaterThan(sleeps[0] ?? Infinity);
  });

  it('never asks an answer again: an unknown transaction is absent', async () => {
    let calls = 0;
    const { node, sleeps } = chain(
      client({
        getBlockItemStatus: (async (hash: TransactionHash.Type) => {
          calls++;
          expect(TransactionHash.toHexString(hash)).toBe('ab'.repeat(32));
          throw rpcError('NOT_FOUND', 'transaction not found');
        }) as unknown as VerifyGrpc['getBlockItemStatus'],
      }),
    );
    expect(await node.transaction('ab'.repeat(32))).toEqual({ status: 'absent' });
    expect(calls).toBe(1);
    expect(sleeps).toEqual([]);
  });

  it('gives up after its attempts and names the read and the last error', async () => {
    let calls = 0;
    const { node, sleeps } = chain(
      client({
        getConsensusStatus: (async () => {
          calls++;
          throw rpcError('RESOURCE_EXHAUSTED', 'Too Many Requests');
        }) as unknown as VerifyGrpc['getConsensusStatus'],
      }),
    );
    await expect(node.genesis()).rejects.toThrow(`getConsensusStatus: gave up after ${NODE_READ_RETRY.attempts} attempts; last error: Too Many Requests`);
    expect(calls).toBe(NODE_READ_RETRY.attempts);
    expect(sleeps).toHaveLength(NODE_READ_RETRY.attempts - 1);
    expect(Math.max(...sleeps)).toBeLessThanOrEqual(NODE_READ_RETRY.maxDelayMs);
  });

  it('loads the client again on the next read after a failed load', async () => {
    let loads = 0;
    const ok = client({
      getConsensusStatus: (async () => ({ genesisBlock: BlockHash.fromHexString(TESTNET_GENESIS_HEX) })) as unknown as VerifyGrpc['getConsensusStatus'],
    });
    const node = createNodeChain('https://node.opentab.example:20000', BUREAU, {
      client: async () => {
        loads++;
        if (loads === 1) throw new TypeError('Failed to fetch dynamically imported module');
        return ok;
      },
      sleep: async () => undefined,
      random: () => 0.5,
    });
    await expect(node.genesis()).rejects.toThrow('Failed to fetch dynamically imported module');
    expect(await node.genesis()).toBe(TESTNET_GENESIS_HEX);
    expect(loads).toBe(2);
  });

  it('fails at once on an error that is not transient', async () => {
    let calls = 0;
    const { node } = chain(
      client({
        getConsensusStatus: (async () => {
          calls++;
          throw rpcError('INVALID_ARGUMENT', 'bad request');
        }) as unknown as VerifyGrpc['getConsensusStatus'],
      }),
    );
    await expect(node.genesis()).rejects.toThrow('bad request');
    expect(calls).toBe(1);
  });
});

describe('nextAccountNonce', () => {
  it('reads an account’s next nonce, asking again after a rate limit', async () => {
    const asked: string[] = [];
    let calls = 0;
    const c = client({
      getNextAccountNonce: (async (address: unknown) => {
        asked.push(String(address));
        if (++calls === 1) throw rpcError('RESOURCE_EXHAUSTED');
        return { nonce: { value: 42n }, allFinal: true };
      }) as unknown as NodeGrpc['getNextAccountNonce'],
    });
    const { registry } = createNode('https://node.opentab.example:20000', BUREAU, { client: async () => c, sleep: async () => undefined, random: () => 0.5 });
    const account = '4Mv2yhiDpfZYvUvmUU8VPtXtXFuc1hPA8ErcLew8t34LFWTPgj';
    expect(await registry.nextAccountNonce(account)).toBe(42n);
    expect(calls).toBe(2);
    expect(asked[1]).toBe(account);
  });
});

describe('isTransientNodeError', () => {
  it.each([
    [rpcError('RESOURCE_EXHAUSTED'), true],
    [rpcError('UNAVAILABLE'), true],
    [rpcError('DEADLINE_EXCEEDED'), true],
    [rpcError('INTERNAL', 'Failed to fetch'), true],
    [rpcError('INTERNAL', 'NetworkError when attempting to fetch resource.'), true],
    [rpcError('INTERNAL', 'missing status'), false],
    [rpcError('NOT_FOUND'), false],
    [rpcError('INVALID_ARGUMENT'), false],
    [new Error('plain'), false],
    ['text', false],
  ])('%s → %s', (e, transient) => {
    expect(isTransientNodeError(e)).toBe(transient);
  });
});

describe('nodeAddress', () => {
  it('splits a node URL into the address and port of the gRPC-web client', () => {
    expect(nodeAddress('https://grpc.testnet.concordium.com:20000')).toEqual({ address: 'https://grpc.testnet.concordium.com', port: 20000 });
    expect(nodeAddress('https://node.opentab.example')).toEqual({ address: 'https://node.opentab.example', port: 443 });
    expect(nodeAddress('http://localhost:20001')).toEqual({ address: 'http://localhost', port: 20001 });
  });
});
