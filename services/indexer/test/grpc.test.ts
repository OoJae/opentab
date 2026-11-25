import {
  AccountAddress,
  BlockHash,
  type BlockItemSummary,
  CcdAmount,
  ContractAddress,
  ContractEvent,
  Energy,
  ModuleReference,
  Parameter,
  ReceiveName,
  RejectReasonTag,
  TransactionEventTag,
  TransactionHash,
  TransactionKindString,
  TransactionStatusEnum,
  TransactionSummaryType,
} from '@concordium/web-sdk';
import { describe, expect, it } from 'vitest';
import { GrpcChain, type IndexerGrpcClient, normalizeSummary } from '../src/chain/grpc.js';
import { ChainCompatError, InvokeRejectedError } from '../src/chain/types.js';
import { O2, SPONSOR, W_METER } from './helpers/builders.js';

const HASH = 'ab'.repeat(32);
const base = {
  type: TransactionSummaryType.AccountTransaction,
  index: 3n,
  energyCost: Energy.create(500n),
  hash: TransactionHash.fromHexString(HASH),
  cost: 0n,
  sender: AccountAddress.fromBase58(O2),
  sponsor: { sponsor: AccountAddress.fromBase58(SPONSOR), cost: CcdAmount.fromMicroCcd(1_234n) },
};
const bureau = ContractAddress.create(13064n, 0n);
const summary = (s: object): BlockItemSummary => ({ ...base, ...s }) as unknown as BlockItemSummary;

describe('normalizeSummary', () => {
  it('reduces a sponsored contract update with every trace kind', () => {
    const tx = normalizeSummary(
      summary({
        transactionType: TransactionKindString.Update,
        events: [
          { tag: TransactionEventTag.Interrupted, address: bureau, events: [ContractEvent.fromHexString('0801')] },
          { tag: TransactionEventTag.Resumed, address: bureau, success: true },
          { tag: TransactionEventTag.Transferred, from: bureau, to: AccountAddress.fromBase58(W_METER), amount: CcdAmount.fromMicroCcd(5n) },
          { tag: TransactionEventTag.Upgraded, address: bureau, from: 'AA'.repeat(32), to: 'bb'.repeat(32) },
          {
            tag: TransactionEventTag.Updated,
            address: bureau,
            instigator: { type: 'AddressAccount', address: AccountAddress.fromBase58(O2) },
            amount: CcdAmount.fromMicroCcd(5n),
            contractVersion: 1,
            message: Parameter.fromHexString('0102'),
            receiveName: ReceiveName.fromString('tab_bureau.settleTab'),
            events: [ContractEvent.fromHexString('0802')],
          },
          {
            tag: TransactionEventTag.Updated,
            address: ContractAddress.create(12802n, 0n),
            instigator: { type: 'AddressContract', address: bureau },
            amount: CcdAmount.zero(),
            contractVersion: 1,
            message: Parameter.empty(),
            receiveName: ReceiveName.fromString('CIS-8004.agentOf'),
            events: [],
          },
        ],
      }),
    );
    expect(tx).toMatchObject({ hash: HASH, index: 3, kind: 'update', sender: O2, sponsor: SPONSOR, costMicroCcd: 0n, sponsorCostMicroCcd: 1_234n });
    expect(tx?.traces).toEqual([
      { tag: 'interrupted', contract: { index: 13064n, subindex: 0n }, events: ['0801'] },
      { tag: 'resumed', contract: { index: 13064n, subindex: 0n }, success: true },
      { tag: 'transferred', from: { index: 13064n, subindex: 0n }, to: W_METER, amount: 5n },
      { tag: 'upgraded', contract: { index: 13064n, subindex: 0n }, from: 'aa'.repeat(32), to: 'bb'.repeat(32) },
      { tag: 'updated', contract: { index: 13064n, subindex: 0n }, receiveName: 'tab_bureau.settleTab', amount: 5n, parameter: '0102', instigator: O2, events: ['0802'] },
      { tag: 'updated', contract: { index: 12802n, subindex: 0n }, receiveName: 'CIS-8004.agentOf', amount: 0n, parameter: '', instigator: '<13064,0>', events: [] },
    ]);
  });

  it('reduces transfers, data registrations, inits and rejections', () => {
    const unsponsored = { sponsor: undefined, cost: 99n };
    expect(
      normalizeSummary(summary({ ...unsponsored, transactionType: TransactionKindString.Transfer, transfer: { tag: TransactionEventTag.Transferred, amount: CcdAmount.fromMicroCcd(7n), to: AccountAddress.fromBase58(W_METER) } })),
    ).toMatchObject({ kind: 'transfer', sponsor: null, costMicroCcd: 99n, sponsorCostMicroCcd: 0n, transfer: { to: W_METER, amount: 7n, asset: 'CCD' } });
    expect(normalizeSummary(summary({ transactionType: TransactionKindString.RegisterData, dataRegistered: { tag: TransactionEventTag.DataRegistered, data: '4f54' } }))).toMatchObject({
      kind: 'registerData',
      data: '4f54',
    });
    expect(
      normalizeSummary(
        summary({
          transactionType: TransactionKindString.InitContract,
          contractInitialized: { tag: TransactionEventTag.ContractInitialized, address: bureau, amount: CcdAmount.zero(), initName: { value: 'init_tab_bureau' }, events: ['AB01'], contractVersion: 1, ref: 'cc'.repeat(32) },
        }),
      ),
    ).toMatchObject({ kind: 'initContract', init: { contract: { index: 13064n, subindex: 0n }, initName: 'init_tab_bureau', events: ['ab01'], moduleRef: 'cc'.repeat(32) } });
    expect(
      normalizeSummary(
        summary({
          transactionType: TransactionKindString.Failed,
          rejectReason: { tag: RejectReasonTag.RejectedReceive, contractAddress: bureau, receiveName: ReceiveName.fromString('tab_bureau.openTab'), rejectReason: -7316, parameter: Parameter.empty() },
        }),
      ),
    ).toMatchObject({ kind: 'failed', rejected: { contract: { index: 13064n, subindex: 0n }, receiveName: 'tab_bureau.openTab', code: -7316, reason: 'RejectedReceive' } });
    expect(normalizeSummary(summary({ transactionType: TransactionKindString.Failed, rejectReason: { tag: RejectReasonTag.OutOfEnergy } }))).toMatchObject({
      rejected: { contract: null, code: null, reason: 'OutOfEnergy' },
    });
    expect(normalizeSummary(summary({ transactionType: TransactionKindString.ConfigureDelegation, events: [] }))?.kind).toBe('other');
  });

  it('returns null for non-account items and fails closed on unknown ones', () => {
    expect(normalizeSummary({ ...base, type: TransactionSummaryType.AccountCreation } as unknown as BlockItemSummary)).toBeNull();
    expect(() => normalizeSummary(null)).toThrow(ChainCompatError);
    expect(() => normalizeSummary(summary({ transactionType: TransactionKindString.Update, events: [null] }))).toThrow(ChainCompatError);
  });
});

function fakeClient(over: Partial<IndexerGrpcClient>): IndexerGrpcClient {
  return over as IndexerGrpcClient;
}

describe('GrpcChain', () => {
  const block = BlockHash.fromHexString('cd'.repeat(32));

  it('reads blocks, rates and views', async () => {
    const chain = new GrpcChain(
      fakeClient({
        getConsensusStatus: async () => ({ lastFinalizedBlockHeight: 42n }) as never,
        getBlocksAtHeight: async () => [block],
        getBlockInfo: async () => ({ finalized: true, blockHeight: 41n, blockSlotTime: new Date(1_000) }) as never,
        getBlockTransactionEvents: async function* () {
          yield summary({ transactionType: TransactionKindString.RegisterData, dataRegistered: { tag: TransactionEventTag.DataRegistered, data: '00' } });
          yield { ...base, type: TransactionSummaryType.UpdateTransaction } as unknown as BlockItemSummary;
        } as never,
        getBlockChainParameters: async () => ({ microGTUPerEuro: { numerator: 10n, denominator: 3n } }) as never,
        invokeContract: async () => ({ tag: 'success', usedEnergy: Energy.create(1n), returnValue: { buffer: Uint8Array.of(1, 2) } }) as never,
      }),
    );
    expect(await chain.lastFinalizedHeight()).toBe(42n);
    expect(await chain.blockAt(41n)).toBe('cd'.repeat(32));
    expect(await chain.blockInfo('cd'.repeat(32))).toEqual({ hash: 'cd'.repeat(32), height: 41n, at: 1_000 });
    expect((await chain.blockItems('cd'.repeat(32))).map((t) => t.kind)).toEqual(['registerData']);
    expect(await chain.rates('cd'.repeat(32))).toEqual({ microCcdPerEuro: { numerator: 10n, denominator: 3n } });
  });

  it('cancels the block stream when the stop signal fires', async () => {
    const stop = new AbortController();
    const seen: (AbortSignal | undefined)[] = [];
    const chain = new GrpcChain(
      fakeClient({
        // Like the node's server stream: yields one item, then waits until the call is cancelled.
        getBlockTransactionEvents: ((_hash: unknown, signal?: AbortSignal) => {
          seen.push(signal);
          return (async function* () {
            yield summary({ transactionType: TransactionKindString.RegisterData, dataRegistered: { tag: TransactionEventTag.DataRegistered, data: '00' } });
            await new Promise<void>((_resolve, reject) => {
              if (signal === undefined) return;
              signal.addEventListener('abort', () => reject(Object.assign(new Error('The operation was cancelled'), { code: 'CANCELLED' })), { once: true });
            });
          })();
        }) as never,
      }),
      { signal: stop.signal },
    );
    const items = chain.blockItems('cd'.repeat(32)).catch((e: unknown) => e);
    await new Promise((r) => setTimeout(r, 10));
    stop.abort();
    const out = await Promise.race([items, new Promise((r) => setTimeout(() => r('still streaming'), 1_000))]);
    expect(out).toMatchObject({ code: 'CANCELLED' });
    // The stream got a signal of its own (test/memory.test.ts), aborted by the stop.
    expect(seen).toHaveLength(1);
    expect(seen[0]).not.toBe(stop.signal);
    expect(seen[0]?.aborted).toBe(true);
  });

  it('rejects ambiguous heights, unfinalized blocks and failed views', async () => {
    const chain = new GrpcChain(
      fakeClient({
        getBlocksAtHeight: async () => [block, block],
        getBlockInfo: async () => ({ finalized: false }) as never,
        invokeContract: async () => ({ tag: 'failure', usedEnergy: Energy.create(1n), reason: { tag: RejectReasonTag.RejectedReceive, rejectReason: -7333 } }) as never,
      }),
    );
    await expect(chain.blockAt(1n)).rejects.toThrow(/one finalized block/);
    await expect(chain.blockInfo('cd'.repeat(32))).rejects.toThrow(/not finalized/);
    const e = await chain.invoke({ index: 1n, subindex: 0n }, 'tab_bureau.tabOf', new Uint8Array(8), 'cd'.repeat(32)).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(InvokeRejectedError);
    expect((e as InvokeRejectedError).code).toBe(-7333);
  });

  it('maps unknown transactions and instances to null/false', async () => {
    const notFound = Object.assign(new Error('not found'), { code: 'NOT_FOUND' });
    const chain = new GrpcChain(
      fakeClient({
        getBlockItemStatus: async (h) =>
          TransactionHash.toHexString(h) === HASH ? ({ status: TransactionStatusEnum.Finalized, outcome: { blockHash: block } } as never) : Promise.reject(notFound),
        getInstanceInfo: async (c) => (c.index === 1n ? ({} as never) : Promise.reject(notFound)),
      }),
    );
    expect(await chain.finalizedTxBlock(HASH)).toBe('cd'.repeat(32));
    expect(await chain.finalizedTxBlock('ef'.repeat(32))).toBeNull();
    expect(await chain.instanceExists({ index: 1n, subindex: 0n }, 'cd'.repeat(32))).toBe(true);
    expect(await chain.instanceExists({ index: 2n, subindex: 0n }, 'cd'.repeat(32))).toBe(false);
    const pending = new GrpcChain(fakeClient({ getBlockItemStatus: async () => ({ status: TransactionStatusEnum.Committed }) as never }));
    expect(await pending.finalizedTxBlock(HASH)).toBeNull();
    const broken = new GrpcChain(fakeClient({ getInstanceInfo: async () => Promise.reject(new Error('UNAVAILABLE')) }));
    await expect(broken.instanceExists({ index: 1n, subindex: 0n }, 'cd'.repeat(32))).rejects.toThrow('UNAVAILABLE');
  });

  it("reads an instance's module at a block, and null for a missing instance", async () => {
    const notFound = Object.assign(new Error('not found'), { code: 'NOT_FOUND' });
    const asked: string[] = [];
    const chain = new GrpcChain(
      fakeClient({
        getInstanceInfo: async (c, b) => {
          asked.push(`${c.index}@${b === undefined ? 'last' : BlockHash.toHexString(b)}`);
          return c.index === 13064n ? ({ sourceModule: ModuleReference.fromHexString('0E'.repeat(32)) } as never) : Promise.reject(notFound);
        },
      }),
    );
    expect(await chain.instanceModule({ index: 13064n, subindex: 0n }, 'cd'.repeat(32))).toBe('0e'.repeat(32));
    expect(await chain.instanceModule({ index: 2n, subindex: 0n }, 'cd'.repeat(32))).toBeNull();
    expect(asked).toEqual([`13064@${'cd'.repeat(32)}`, `2@${'cd'.repeat(32)}`]);
    const broken = new GrpcChain(fakeClient({ getInstanceInfo: async () => Promise.reject(new Error('UNAVAILABLE')) }));
    await expect(broken.instanceModule({ index: 13064n, subindex: 0n }, 'cd'.repeat(32))).rejects.toThrow('UNAVAILABLE');
  });
});
