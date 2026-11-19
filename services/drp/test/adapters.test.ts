import {
  BlockHash,
  ContractAddress,
  SequenceNumber,
  ReturnValue,
  TransactionEventTag,
  TransactionHash,
  TransactionKindString,
  TransactionStatusEnum,
  TransactionSummaryType,
} from '@concordium/web-sdk';
import { encodeBureauEvent, encodeTabOfResult, sha256, toHex, utf8 } from '@opentab/codec';
import { describe, expect, it } from 'vitest';
import { anchorPayload, type DrpGrpcClient, GrpcAnchorSigner, GrpcDrpChain } from '../src/index.js';
import { B58, BUREAU, tabView, txHash } from './fixtures.js';

const BLOCK = toHex(sha256(utf8('block')));
const event = (tabId: bigint) => ({ buffer: encodeBureauEvent({ type: 'DefaultReported', tabId, evidenceHash: sha256(utf8(`e${tabId}`)) }) });

function client(overrides: Record<string, unknown>): DrpGrpcClient {
  return {
    getBlockInfo: async () => ({ blockHeight: 77n, blockSlotTime: new Date(Date.UTC(2026, 10, 19)) }),
    ...overrides,
  } as unknown as DrpGrpcClient;
}

function finalized(summary: unknown) {
  return async () => ({ status: TransactionStatusEnum.Finalized, outcome: { blockHash: BlockHash.fromHexString(BLOCK), summary } });
}

const updateSummary = {
  type: TransactionSummaryType.AccountTransaction,
  transactionType: TransactionKindString.Update,
  sender: { address: B58.ownerA },
  events: [
    { tag: TransactionEventTag.Updated, address: ContractAddress.create(BUREAU.index, BUREAU.subindex), events: [event(7n)] },
    { tag: TransactionEventTag.Updated, address: ContractAddress.create(1n, 0n), events: [{ buffer: Uint8Array.of(0xff) }] },
    { tag: TransactionEventTag.Interrupted, address: ContractAddress.create(BUREAU.index, BUREAU.subindex), events: [event(8n)] },
    { tag: TransactionEventTag.Transferred },
  ],
};

describe('GrpcDrpChain', () => {
  it('reads the bureau views through invokeContract and the codec', async () => {
    const view = tabView(10n);
    const calls: string[] = [];
    const chain = new GrpcDrpChain(
      client({
        invokeContract: async (ctx: { method: { value: string } }) => {
          calls.push(String(ctx.method.value));
          return { tag: 'success', usedEnergy: 1n, returnValue: ReturnValue.fromHexString(toHex(encodeTabOfResult(view))) };
        },
      }),
      { bureau: BUREAU },
    );
    expect(await chain.tabOf(1n)).toEqual(view);
    expect(calls).toEqual(['tab_bureau.tabOf']);
  });

  it('throws when a view is rejected', async () => {
    const chain = new GrpcDrpChain(client({ invokeContract: async () => ({ tag: 'failure', reason: { tag: 'RejectedReceive', rejectReason: -7300 } }) }), { bureau: BUREAU });
    await expect(chain.lineOf(1n)).rejects.toThrow(/lineOf/);
  });

  it('decodes the bureau events of a finalized update, ignoring other contracts', async () => {
    const chain = new GrpcDrpChain(client({ getBlockItemStatus: finalized(updateSummary) }), { bureau: BUREAU });
    const tx = await chain.bureauTx(txHash('x'));
    expect(tx).toMatchObject({ txHash: txHash('x'), blockHash: BLOCK, blockHeight: 77n, at: Date.UTC(2026, 10, 19) });
    expect(tx?.events.map((e) => (e.type === 'DefaultReported' ? e.tabId : null))).toEqual([7n, 8n]);
  });

  it('returns null for unknown, pending or non-update transactions', async () => {
    const notFound = Object.assign(new Error('transaction not found'), { code: 5 });
    expect(await new GrpcDrpChain(client({ getBlockItemStatus: async () => Promise.reject(notFound) }), { bureau: BUREAU }).bureauTx(txHash('x'))).toBeNull();
    expect(await new GrpcDrpChain(client({ getBlockItemStatus: async () => ({ status: TransactionStatusEnum.Committed }) }), { bureau: BUREAU }).bureauTx(txHash('x'))).toBeNull();
    const transfer = { ...updateSummary, transactionType: TransactionKindString.Transfer };
    expect(await new GrpcDrpChain(client({ getBlockItemStatus: finalized(transfer) }), { bureau: BUREAU }).bureauTx(txHash('x'))).toBeNull();
  });

  it('propagates other node errors and unknown summaries', async () => {
    await expect(new GrpcDrpChain(client({ getBlockItemStatus: async () => Promise.reject(new Error('UNAVAILABLE')) }), { bureau: BUREAU }).bureauTx(txHash('x'))).rejects.toThrow('UNAVAILABLE');
    await expect(new GrpcDrpChain(client({ getBlockItemStatus: finalized(null) }), { bureau: BUREAU }).bureauTx(txHash('x'))).rejects.toThrow(/unknown kind/);
  });

  it('reads RegisterData anchors', async () => {
    const data = toHex(anchorPayload('ab'.repeat(32)));
    const summary = { type: TransactionSummaryType.AccountTransaction, transactionType: TransactionKindString.RegisterData, sender: { address: B58.ownerA }, dataRegistered: { data: data.toUpperCase() } };
    const chain = new GrpcDrpChain(client({ getBlockItemStatus: finalized(summary) }), { bureau: BUREAU });
    expect(await chain.registeredData(txHash('a'))).toEqual({ txHash: txHash('a'), sender: B58.ownerA, data });
    expect(await new GrpcDrpChain(client({ getBlockItemStatus: finalized(updateSummary) }), { bureau: BUREAU }).registeredData(txHash('a'))).toBeNull();
  });
});

describe('GrpcAnchorSigner', () => {
  it('sends one RegisterData of exactly the payload from the anchor account and waits for finality', async () => {
    const sent: unknown[] = [];
    const hash = txHash('anchor');
    const fake = {
      getNextAccountNonce: async () => ({ nonce: SequenceNumber.create(5n), allFinal: true }),
      sendTransaction: async (tx: unknown) => {
        sent.push(tx);
        return TransactionHash.fromHexString(hash);
      },
      waitForTransactionFinalization: async () => ({
        blockHash: BlockHash.fromHexString(BLOCK),
        summary: { type: TransactionSummaryType.AccountTransaction, transactionType: TransactionKindString.RegisterData },
      }),
    };
    const signer = { address: B58.ownerA, signAsSender: async () => ({ 0: { 0: '00'.repeat(64) } }) };
    const payload = anchorPayload('cd'.repeat(32));
    const anchor = new GrpcAnchorSigner(fake as never, signer, { now: () => Date.UTC(2026, 10, 19) });
    expect(await anchor.registerData(payload)).toEqual({ txHash: hash });
    expect(sent).toHaveLength(1);
    const json = JSON.stringify(sent[0], (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v));
    expect(json).toContain(toHex(payload));
    expect(json).toContain(B58.ownerA);
  });

  it('fails when the transaction did not register data', async () => {
    const fake = {
      getNextAccountNonce: async () => ({ nonce: SequenceNumber.create(1n), allFinal: true }),
      sendTransaction: async () => TransactionHash.fromHexString(txHash('a')),
      waitForTransactionFinalization: async () => ({ blockHash: BlockHash.fromHexString(BLOCK), summary: { type: TransactionSummaryType.AccountTransaction, transactionType: TransactionKindString.Failed } }),
    };
    const anchor = new GrpcAnchorSigner(fake as never, { address: B58.ownerA, signAsSender: async () => ({ 0: { 0: '00'.repeat(64) } }) });
    await expect(anchor.registerData(anchorPayload('cd'.repeat(32)))).rejects.toThrow(/did not register data/);
  });
});
