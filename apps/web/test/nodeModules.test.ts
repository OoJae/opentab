/**
 * The browser's registry reads check both registries' module refs first (api/node.ts,
 * lib/moduleRefs.ts), as the CLI's registry reader does; and the bureau's module, read from the
 * node, is compared with the verifiable build.
 */
import { InitName, ModuleReference } from '@concordium/web-sdk';
import { contractAddress, fromHex } from '@opentab/codec';
import { CIS8, CIS8004 } from '@opentab/registry/browser';
import { TESTNET_BUREAU_HISTORY, type VerifyGrpc } from '@useopentab/cli/browser';
import { describe, expect, it } from 'vitest';
import { createNode, type NodeGrpc, REGISTRY_MODULE_CHECK_TTL_MS } from '../src/api/node.js';
import type { BundleTransaction } from '../src/lib/bundle.js';
import { bureauModuleVerdict, DEPLOYED_BUREAU, RegistryChangedError } from '../src/lib/moduleRefs.js';
import { checkOnNode, memoChain } from '../src/lib/nodeChecks.js';
import { VERIFIABLE_BUILD } from '../src/lib/verifiableBuild.js';
import { BUREAU as BUREAU_13064, bureauUpgrades, CURRENT_BUREAU_MODULE, extendedNode, FLAGGED, REJECTED_OPEN_LINE, rejectedOpenLine, UPGRADE_BLOCK } from './extended.js';
import { FakeNode, OWNER } from './fakes.js';

const BUREAU = contractAddress(13064n, 0n);
const BLOCK = 'ab'.repeat(32);
const OTHER_MODULE = '99'.repeat(32);

/** A gRPC client whose instances run `modules` (by index); agentOf answers a marker error once reached. */
function grpc(modules: Record<string, { ref: string; name: string } | Error>, now: () => number = Date.now) {
  const reads: string[] = [];
  const unused = async (): Promise<never> => {
    throw new Error('not used');
  };
  const client = {
    getBlockItemStatus: unused,
    getBlockInfo: unused,
    getConsensusStatus: unused,
    getNextAccountNonce: unused,
    getInstanceInfo: (async (address: { index: bigint }) => {
      reads.push(`getInstanceInfo ${address.index}`);
      const m = modules[address.index.toString()];
      if (m === undefined) throw new Error('no such instance');
      if (m instanceof Error) throw m;
      return { sourceModule: ModuleReference.fromHexString(m.ref), name: InitName.fromString(m.name) };
    }) as unknown as VerifyGrpc['getInstanceInfo'],
    invokeContract: (async () => {
      reads.push('agentOf');
      throw new Error('agentOf reached');
    }) as unknown as VerifyGrpc['invokeContract'],
  } as NodeGrpc;
  const node = createNode('https://node.opentab.example:20000', BUREAU, { client: async () => client, sleep: async () => undefined, random: () => 0.5, now });
  return { node, reads };
}

const PINNED = {
  '12802': { ref: CIS8004.moduleRef, name: 'init_CIS-8004' },
  '12801': { ref: CIS8.moduleRef, name: 'init_CIS-8' },
  '13064': { ref: VERIFIABLE_BUILD.moduleRef, name: 'init_tab_bureau' },
};

describe('registry reads in the browser', () => {
  it('check both registries’ module refs once, then read', async () => {
    const { node, reads } = grpc(PINNED);
    await expect(node.registry.registryAgent(7n, BLOCK)).rejects.toThrow('agentOf reached');
    await expect(node.chain.registryAgent?.(7n, BLOCK)).rejects.toThrow('agentOf reached');
    expect(reads.filter((r) => r.startsWith('getInstanceInfo')).sort()).toEqual(['getInstanceInfo 12801', 'getInstanceInfo 12802']);
    expect(reads.filter((r) => r === 'agentOf')).toHaveLength(2);
  });

  it('refuse every registry read when a registry runs another module, and never read agentOf', async () => {
    const { node, reads } = grpc({ ...PINNED, '12802': { ref: OTHER_MODULE, name: 'init_CIS-8004' } });
    const error = await node.registry.registryAgent(7n, BLOCK).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RegistryChangedError);
    expect((error as Error).message).toContain(`cis8004 <12802,0> runs init_CIS-8004 ${OTHER_MODULE}, pinned init_CIS-8004 ${CIS8004.moduleRef}`);
    await expect(node.chain.registryAgent?.(7n, BLOCK)).rejects.toBeInstanceOf(RegistryChangedError);
    expect(reads).not.toContain('agentOf');
  });

  it('refuse a registry instance created from another contract, even with the pinned module', async () => {
    const { node } = grpc({ ...PINNED, '12801': { ref: CIS8.moduleRef, name: 'init_other' } });
    await expect(node.registry.registryAgent(7n, BLOCK)).rejects.toThrow(/cis8 <12801,0> runs init_other/);
  });

  it('check again once a passed check is older than the CLI reader’s 60 s, and catch an upgrade made since', async () => {
    let t = 1_000_000;
    const modules: Record<string, { ref: string; name: string } | Error> = { ...PINNED };
    const { node, reads } = grpc(modules, () => t);
    await expect(node.registry.registryAgent(7n, BLOCK)).rejects.toThrow('agentOf reached');
    t += REGISTRY_MODULE_CHECK_TTL_MS - 1;
    await expect(node.registry.registryAgent(7n, BLOCK)).rejects.toThrow('agentOf reached');
    expect(reads.filter((r) => r === 'getInstanceInfo 12802')).toHaveLength(1);
    // The registry is upgraded; the next read after the lifetime sees it.
    modules['12802'] = { ref: OTHER_MODULE, name: 'init_CIS-8004' };
    t += 1;
    await expect(node.registry.registryAgent(7n, BLOCK)).rejects.toBeInstanceOf(RegistryChangedError);
    expect(reads.filter((r) => r === 'getInstanceInfo 12802')).toHaveLength(2);
    expect(reads.filter((r) => r === 'agentOf')).toHaveLength(2);
  });

  it('check again after a check that could not be read', async () => {
    const modules: Record<string, { ref: string; name: string } | Error> = { ...PINNED, '12801': new Error('the node did not answer') };
    const { node, reads } = grpc(modules);
    await expect(node.registry.registryAgent(7n, BLOCK)).rejects.toThrow('the node did not answer');
    modules['12801'] = PINNED['12801'];
    await expect(node.registry.registryAgent(7n, BLOCK)).rejects.toThrow('agentOf reached');
    expect(reads.filter((r) => r === 'getInstanceInfo 12801')).toHaveLength(2);
  });
});

describe('the bureau module, read from the node', () => {
  it('reads an instance’s module and init name', async () => {
    const { node } = grpc(PINNED);
    expect(await node.registry.instanceModule(DEPLOYED_BUREAU)).toEqual({ moduleRef: VERIFIABLE_BUILD.moduleRef, name: 'init_tab_bureau' });
  });

  it('pins the bureau of docs/deployments/testnet.json and compares its module with the verifiable build', () => {
    expect(DEPLOYED_BUREAU).toEqual(contractAddress(13064n, 0n));
    expect(bureauModuleVerdict({ moduleRef: VERIFIABLE_BUILD.moduleRef, name: 'init_tab_bureau' }, VERIFIABLE_BUILD.moduleRef)).toEqual({
      kind: 'ok',
      text: '✓ Read from the node in this browser: tab_bureau <13064,0> runs the verifiable build.',
    });
    expect(bureauModuleVerdict({ moduleRef: OTHER_MODULE, name: 'init_tab_bureau' }, VERIFIABLE_BUILD.moduleRef).text).toBe(
      `✗ Read from the node in this browser: tab_bureau <13064,0> runs module ${OTHER_MODULE}, not the verifiable build ${VERIFIABLE_BUILD.moduleRef}.`,
    );
    expect(bureauModuleVerdict({ moduleRef: VERIFIABLE_BUILD.moduleRef, name: 'init_CIS-8004' }, VERIFIABLE_BUILD.moduleRef).kind).toBe('bad');
  });
});

/**
 * The module the bureau ran in each bureau transaction's block (`verify demo`'s verifyBureauModule):
 * the page's node reads it (chain.instanceModule) and checks it against the CLI's
 * TESTNET_BUREAU_HISTORY for the deployed testnet bureau: the module the record lists for that
 * block, each upgrade placed at its transaction's block.
 */
describe('the bureau module in each transaction’s block', () => {
  const ITEM: BundleTransaction = { hash: REJECTED_OPEN_LINE, kind: 'openLine', label: 'openLine refused while flagged', expectEvents: [], expect: { sender: OWNER, rejectCode: FLAGGED } };
  const PINNED_CHECK = 'the bureau ran a pinned module in this block';

  function chainRunning(ref: string): { chain: FakeNode; reads: string[] } {
    const chain = extendedNode(new FakeNode());
    const reads: string[] = [];
    chain.instanceModule = async (contract, blockHash) => {
      reads.push(`module <${contract.index},${contract.subindex}>@${blockHash}`);
      return ref;
    };
    return { chain, reads };
  }

  it('the node’s chain port reads it, in lowercase hex', async () => {
    const { node } = grpc(PINNED);
    expect(await node.chain.instanceModule?.(DEPLOYED_BUREAU, BLOCK)).toBe(VERIFIABLE_BUILD.moduleRef);
  });

  it('passes a transaction the bureau ran with the module the record lists for its block', async () => {
    const { chain, reads } = chainRunning(CURRENT_BUREAU_MODULE);
    const r = await checkOnNode({ chain: memoChain(chain), bureau: BUREAU_13064 }, ITEM);
    if (r.status !== 'checked') throw new Error(r.reason);
    expect(r.verdict.kind).toBe('ok');
    expect(r.report.checks.find((c) => c.name === PINNED_CHECK)?.ok).toBe(true);
    // The module is read at the block before the transaction's and at its own (an upgrade in that
    // block would show as two different modules).
    expect([...reads].sort()).toEqual([`module <13064,0>@${rejectedOpenLine().parentBlock}`, `module <13064,0>@${rejectedOpenLine().blockHash}`].sort());
  });

  it('fails a transaction the bureau ran with a module that is not pinned', async () => {
    const { chain } = chainRunning(OTHER_MODULE);
    const r = await checkOnNode({ chain: memoChain(chain), bureau: BUREAU_13064 }, ITEM);
    if (r.status !== 'checked') throw new Error(r.reason);
    expect(r.verdict.kind).toBe('bad');
    expect(r.report.checks.find((c) => c.name === PINNED_CHECK)).toMatchObject({ ok: false });
    expect(r.verdict.text).toContain(OTHER_MODULE);
  });

  it('fails a module the bureau ran at another time than this block', async () => {
    // Every block here is after the last recorded upgrade (from block UPGRADE_BLOCK): the module the
    // bureau ran before it is not the one for this block.
    expect(UPGRADE_BLOCK).toBeLessThan(200);
    const earlier = TESTNET_BUREAU_HISTORY.runs.at(-2)?.ref ?? '';
    const { chain } = chainRunning(earlier);
    const r = await checkOnNode({ chain: memoChain(chain), bureau: BUREAU_13064 }, ITEM);
    if (r.status !== 'checked') throw new Error(r.reason);
    expect(r.report.checks.find((c) => c.name === PINNED_CHECK)).toMatchObject({ ok: false });
  });

  it('fails the check when a recorded upgrade transaction upgraded to another module', async () => {
    const { chain } = chainRunning(CURRENT_BUREAU_MODULE);
    const [first] = bureauUpgrades();
    if (first === undefined) throw new Error('the record lists no upgrade');
    const call = first.calls[0]!;
    chain.setTx({ ...first, calls: [{ ...call, parameter: Uint8Array.from([...fromHex(OTHER_MODULE, 32), 0]) }] });
    const r = await checkOnNode({ chain: memoChain(chain), bureau: BUREAU_13064 }, ITEM);
    if (r.status !== 'checked') throw new Error(r.reason);
    expect(r.report.checks.find((c) => c.name === PINNED_CHECK)).toMatchObject({ ok: false });
    expect(r.report.checks.find((c) => c.name === PINNED_CHECK)?.detail).toContain(`to ${OTHER_MODULE} instead`);
  });

  it('pins no module for another bureau than the deployed one, unless the context names them', async () => {
    const { chain, reads } = chainRunning(OTHER_MODULE);
    const other = contractAddress(99n, 0n);
    // Another bureau: the transaction's own checks fail on the bureau, but no module is read.
    await checkOnNode({ chain: memoChain(chain), bureau: other }, ITEM);
    expect(reads).toEqual([]);
    const r = await checkOnNode({ chain: memoChain(chain), bureau: BUREAU_13064, bureauModules: [{ ref: OTHER_MODULE, note: 'a test pin' }] }, ITEM);
    if (r.status !== 'checked') throw new Error(r.reason);
    expect(r.report.checks.find((c) => c.name === PINNED_CHECK)?.ok).toBe(true);
  });
});
