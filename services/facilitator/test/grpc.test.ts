import {
  AccountAddress,
  BlockHash,
  Cbor,
  CcdAmount,
  ContractAddress,
  Energy,
  Parameter,
  RejectReasonTag,
  ReturnValue,
  TokenAmount,
  TokenHolder,
  TokenId,
  TransactionEventTag,
  TransactionHash,
  TransactionKindString,
  TransactionStatusEnum,
  TransactionSummaryType,
  type BlockItemSummary,
  type ContractContext,
  type InvokeContractResult,
} from '@concordium/web-sdk';
import { encodeLineOfResult, encodeSellerOfResult, encodeTabOfResult, toHex } from '@opentab/codec';
import { describe, expect, it } from 'vitest';
import { GrpcChain, summarize, type GrpcClient } from '../src/chain/grpc.js';
import { arrayBuffer } from '../src/tx/wire.js';
import { accountInfo } from './helpers/accounts.js';
import { accounts, BUREAU, lineFixture, sellerFixture, tabFixture } from './helpers/harness.js';

const HASH = 'ab'.repeat(32);
const BLOCK = 'cd'.repeat(32);
const addr = (a: { address: string }) => AccountAddress.fromBase58(a.address);

function base(transactionType: TransactionKindString, extra: Record<string, unknown>, sponsored = true): BlockItemSummary {
  return {
    type: TransactionSummaryType.AccountTransaction,
    index: 0n,
    energyCost: Energy.create(2_900n),
    hash: TransactionHash.fromHexString(HASH),
    cost: 77n,
    sender: addr(accounts.buyer),
    ...(sponsored ? { sponsor: { sponsor: addr(accounts.sponsor), cost: CcdAmount.fromMicroCcd(145_000n) } } : {}),
    transactionType,
    ...extra,
  } as unknown as BlockItemSummary;
}

function fakeClient(overrides: Partial<Record<keyof GrpcClient, unknown>> = {}): { client: GrpcClient; calls: ContractContext[] } {
  const calls: ContractContext[] = [];
  const client = {
    sendTransaction: async () => TransactionHash.fromHexString(HASH),
    invokeContract: async (ctx: ContractContext): Promise<InvokeContractResult> => {
      calls.push(ctx);
      const name = ctx.method.value;
      const bytes =
        name === 'tab_bureau.tabOf'
          ? encodeTabOfResult(tabFixture())
          : name === 'tab_bureau.sellerOf'
            ? encodeSellerOfResult(sellerFixture())
            : encodeLineOfResult(lineFixture());
      return { tag: 'success', usedEnergy: Energy.create(500n), events: [], returnValue: ReturnValue.fromBuffer(arrayBuffer(bytes)) };
    },
    waitForTransactionFinalization: async () => ({ blockHash: BlockHash.fromHexString(BLOCK), summary: base(TransactionKindString.Update, { events: [] }) }),
    getAccountInfo: async () => accountInfo(accounts.buyer, 4n, 9n),
    getNextAccountNonce: async () => ({ nonce: { value: 4n }, allFinal: true }),
    getBlockChainParameters: async () => ({ euroPerEnergy: { numerator: 1n, denominator: 2n }, microGTUPerEuro: { numerator: 3n, denominator: 4n } }),
    getTokenInfo: async () => ({
      id: TokenId.fromString('EURR'),
      state: { decimals: 6, totalSupply: TokenAmount.create(1n, 6), moduleRef: null, moduleState: Cbor.encode({ name: 'EURR', paused: true, denyList: true }) },
    }),
    ...overrides,
  } as unknown as GrpcClient;
  return { client, calls };
}

const registry = { getAgentWallet: async (token: bigint | number | string) => (BigInt(token) === 20n ? accounts.seller.address : null) };

describe('GrpcChain', () => {
  it('maps dry runs: success, contract reject and other failures', async () => {
    const { client, calls } = fakeClient();
    const chain = new GrpcChain(client, { bureau: BUREAU, registry });
    const request = { invoker: accounts.buyer.address, contract: BUREAU, receiveName: 'tab_bureau.settleTab', parameter: new Uint8Array([1, 2]), amount: 5n, energy: 9_000n };
    expect(await chain.dryRun(request)).toEqual({ ok: true, usedEnergy: 500n });
    expect(calls[0]).toMatchObject({ amount: CcdAmount.fromMicroCcd(5n), energy: Energy.create(9_000n) });
    expect(calls[0]?.invoker).toEqual(addr(accounts.buyer));
    expect(ContractAddress.equals(calls[0]!.contract, ContractAddress.create(BUREAU.index, BUREAU.subindex))).toBe(true);

    const rejecting = new GrpcChain(
      fakeClient({
        invokeContract: async () => ({ tag: 'failure', usedEnergy: Energy.create(40n), reason: { tag: RejectReasonTag.RejectedReceive, rejectReason: -7311 } }),
      }).client,
      { bureau: BUREAU, registry },
    );
    expect(await rejecting.dryRun(request)).toEqual({ ok: false, usedEnergy: 40n, rejectCode: -7311, reason: 'RejectedReceive' });

    const outOfEnergy = new GrpcChain(
      fakeClient({ invokeContract: async () => ({ tag: 'failure', usedEnergy: Energy.create(9_000n), reason: { tag: RejectReasonTag.OutOfEnergy } }) }).client,
      { bureau: BUREAU, registry },
    );
    expect(await outOfEnergy.dryRun(request)).toEqual({ ok: false, usedEnergy: 9_000n, rejectCode: null, reason: 'OutOfEnergy' });
  });

  it('reads bureau views, the agent wallet, nonces and the chain rates', async () => {
    const { client, calls } = fakeClient();
    const chain = new GrpcChain(client, { bureau: BUREAU, registry });
    expect(await chain.tabOf(1n)).toEqual(tabFixture());
    expect(await chain.lineOf(1n)).toEqual(lineFixture());
    expect(await chain.sellerOf(20n)).toEqual(sellerFixture());
    expect(calls.map((c) => c.method.value)).toEqual(['tab_bureau.tabOf', 'tab_bureau.lineOf', 'tab_bureau.sellerOf']);
    // The token id is a plain little-endian u64.
    expect(toHex(Parameter.toBuffer(calls[2]!.parameter!))).toBe('1400000000000000');
    expect(await chain.getAgentWallet(20n)).toBe(accounts.seller.address);
    expect(await chain.getAgentWallet(21n)).toBeNull();
    expect(await chain.getNextAccountNonce(accounts.buyer.address)).toBe(4n);
    expect(await chain.getBlockChainParameters()).toEqual({
      euroPerEnergy: { numerator: 1n, denominator: 2n },
      microCcdPerEuro: { numerator: 3n, denominator: 4n },
    });
    expect(await chain.sendTransaction({} as never)).toBe(HASH);
  });

  it('fails a view that the contract rejects', async () => {
    const chain = new GrpcChain(
      fakeClient({ invokeContract: async () => ({ tag: 'failure', usedEnergy: Energy.create(1n), reason: { tag: RejectReasonTag.RejectedReceive, rejectReason: -1 } }) }).client,
      { bureau: BUREAU, registry },
    );
    await expect(chain.tabOf(1n)).rejects.toThrow('tab_bureau.tabOf failed');
  });

  it('decodes PLT module state for the preflight', async () => {
    const info = accountInfo(accounts.buyer, 1n, 0n);
    const withTokens = {
      ...info,
      accountTokens: [{ id: TokenId.fromString('EURR'), state: { balance: TokenAmount.create(1_234n, 6), moduleState: Cbor.encode({ denyList: true }) } }],
    };
    const chain = new GrpcChain(fakeClient({ getAccountInfo: async () => withTokens }).client, { bureau: BUREAU, registry });
    expect(await chain.getTokenState('EURR')).toEqual({ decimals: 6, paused: true, hasAllowList: false, hasDenyList: true });
    expect(await chain.getAccountTokenState(accounts.buyer.address, 'EURR')).toEqual({ balance: 1_234n, allowListed: false, denyListed: true });
    expect(await chain.getAccountTokenState(accounts.buyer.address, 'USDR')).toBeNull();
    const unknown = new GrpcChain(fakeClient({ getTokenInfo: async () => Promise.reject(new Error('NOT_FOUND')) }).client, { bureau: BUREAU, registry });
    expect(await unknown.getTokenState('NOPE')).toBeNull();
  });

  it('reads what the node knows of a transaction hash (GetBlockItemStatus)', async () => {
    const status = (getBlockItemStatus: unknown) => new GrpcChain(fakeClient({ getBlockItemStatus }).client, { bureau: BUREAU, registry }).transactionStatus(HASH);
    const notFound = Object.assign(new Error('transaction not found'), { code: 'NOT_FOUND' });
    expect(await status(async () => Promise.reject(notFound))).toBe('unknown');
    expect(await status(async () => undefined)).toBe('unknown');
    expect(await status(async () => ({ status: TransactionStatusEnum.Received }))).toBe('pending');
    expect(await status(async () => ({ status: TransactionStatusEnum.Committed, outcomes: [] }))).toBe('pending');
    expect(await status(async () => ({ status: TransactionStatusEnum.Finalized, outcome: {} }))).toBe('finalized');
    // Anything else is not an answer: the caller must not release a transaction on it.
    const unavailable = Object.assign(new Error('Received HTTP status code 429'), { code: 'UNAVAILABLE' });
    await expect(status(async () => Promise.reject(unavailable))).rejects.toThrow('429');
  });

  it('waits for finalization and summarizes the outcome', async () => {
    const chain = new GrpcChain(fakeClient().client, { bureau: BUREAU, registry });
    expect(await chain.waitForFinalization(HASH, 1_000)).toEqual({
      txHash: HASH,
      blockHash: BLOCK,
      ok: true,
      sender: accounts.buyer.address,
      sponsor: accounts.sponsor.address,
      feeMicroCcd: 145_000n,
      energyUsed: 2_900n,
      rejectCode: null,
      rejectReason: null,
      transfer: null,
    });
  });
});

describe('summarize', () => {
  it('a rejected sponsored update carries the contract reject code', () => {
    const failed = base(TransactionKindString.Failed, { rejectReason: { tag: RejectReasonTag.RejectedReceive, rejectReason: -7325 } });
    expect(summarize(HASH, BLOCK, failed)).toMatchObject({ ok: false, rejectCode: -7325, rejectReason: 'RejectedReceive', feeMicroCcd: 145_000n });
  });

  it('an unsponsored transfer charges the sender and reports the transfer', () => {
    const transfer = base(
      TransactionKindString.Transfer,
      { transfer: { tag: TransactionEventTag.Transferred, amount: CcdAmount.fromMicroCcd(50_000n), to: addr(accounts.seller) } },
      false,
    );
    expect(summarize(HASH, BLOCK, transfer)).toMatchObject({
      ok: true,
      sponsor: null,
      feeMicroCcd: 77n,
      transfer: { to: accounts.seller.address, amount: 50_000n, asset: 'CCD' },
    });
  });

  it('a token update reports the token transfer', () => {
    const update = base(TransactionKindString.TokenUpdate, {
      events: [
        {
          tag: TransactionEventTag.TokenTransfer,
          tokenId: TokenId.fromString('EURR'),
          from: TokenHolder.fromAccountAddress(addr(accounts.buyer)),
          to: TokenHolder.fromAccountAddress(addr(accounts.seller)),
          amount: TokenAmount.create(9n, 6),
        },
      ],
    });
    expect(summarize(HASH, BLOCK, update).transfer).toEqual({ to: accounts.seller.address, amount: 9n, asset: 'EURR' });
  });

  it('refuses a block item that is not an account transaction', () => {
    expect(() => summarize(HASH, BLOCK, { type: TransactionSummaryType.UpdateTransaction } as unknown as BlockItemSummary)).toThrow(
      'not an account transaction',
    );
  });

  it('hex helpers agree', () => {
    expect(toHex(TransactionHash.fromHexString(HASH).buffer)).toBe(HASH);
  });
});
