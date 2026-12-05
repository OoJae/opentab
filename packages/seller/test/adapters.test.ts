import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  BlockHash,
  ContractAddress,
  ContractEvent,
  Energy,
  Parameter,
  ReceiveName,
  RejectReasonTag,
  ReturnValue,
  TransactionEventTag,
  TransactionKindString,
  TransactionSummaryType,
  type BlockItemSummary,
  type ContractContext,
  type InvokeContractResult,
  type Upward,
} from '@concordium/web-sdk';
import {
  contractAddress,
  encodeBureauEvent,
  encodeCis8004Event,
  encodeCis8Event,
  TESTNET_CIS8,
  TESTNET_CIS8004,
} from '@opentab/codec';
import { describe, expect, it, vi } from 'vitest';
import {
  BureauReadError,
  type ChainEvent,
  eventsFromSummary,
  FinalizedBlockWatcher,
  GrpcBureauReader,
  HttpRelayClient,
  RelayError,
  type WatcherGrpcClient,
} from '../src/index.js';
import { BUYER_KEY, BUYER_OWNER } from './helpers.js';

const VECTORS = JSON.parse(
  readFileSync(join(import.meta.dirname, '..', '..', '..', 'spec', 'vectors', 'contract-types.json'), 'utf8'),
) as { name: string; bytes: string }[];
const vector = (name: string) => VECTORS.find((v) => v.name === name)!.bytes;

const BUREAU = contractAddress(13042n, 0n);

class FakeInvoker {
  readonly calls: { method: string; parameter: string; contract: string }[] = [];
  answer: (method: string) => InvokeContractResult | Error = () => new Error('unset');
  async invokeContract(ctx: ContractContext): Promise<InvokeContractResult> {
    const method = ReceiveName.toString(ctx.method);
    this.calls.push({ method, parameter: ctx.parameter ? Parameter.toHexString(ctx.parameter) : '', contract: ContractAddress.toString(ctx.contract) });
    const a = this.answer(method);
    if (a instanceof Error) throw a;
    return a;
  }
}

function success(hex: string): InvokeContractResult {
  return { tag: 'success', usedEnergy: Energy.create(10n), events: [], returnValue: ReturnValue.fromHexString(hex) };
}

describe('GrpcBureauReader', () => {
  it('reads and decodes the views with codec-encoded parameters', async () => {
    const inv = new FakeInvoker();
    inv.answer = (m) =>
      success(
        m === 'tab_bureau.tabOf'
          ? vector('Option<Tab>/Some (tabOf)')
          : m === 'tab_bureau.lineOf'
            ? vector('Option<Line>/Some (lineOf)')
            : m === 'tab_bureau.sellerOf'
              ? vector('Option<Seller>/Some (sellerOf)')
              : vector('SpendDecision/NoGo OwnerDefaulted'),
      );
    const r = new GrpcBureauReader(inv, BUREAU);
    const tab = await r.tabOf(5n);
    expect(tab).toMatchObject({ sellerToken: 1254n, maxLanes: 4, limit: 150_000_000n, status: 'Active' });
    expect((await r.lineOf(5n))?.status).toBe('Active');
    expect((await r.sellerOf(5n))?.wallet).toHaveLength(32);
    expect(await r.checkSpend(0n, 120_750_000n)).toEqual({ go: false, code: 4, reason: 'OwnerDefaulted' });
    expect(inv.calls.map((c) => [c.method, c.parameter])).toEqual([
      ['tab_bureau.tabOf', vector('u64/tab_id 5 (lineOf, tabOf, sellerOf, closeTab, closeLine)')],
      ['tab_bureau.lineOf', '0500000000000000'],
      ['tab_bureau.sellerOf', '0500000000000000'],
      ['tab_bureau.check_spend', vector('CheckSpendParams/1')],
    ]);
    expect(inv.calls[0]!.contract).toBe('<13042, 0>');
  });

  it('decodes None as null', async () => {
    const inv = new FakeInvoker();
    inv.answer = () => success(vector('Option<Tab>/None (tabOf)'));
    expect(await new GrpcBureauReader(inv, BUREAU).tabOf(1n)).toBeNull();
  });

  it('turns rejections, node failures and unparsable results into BureauReadError', async () => {
    const inv = new FakeInvoker();
    const r = new GrpcBureauReader(inv, BUREAU);
    inv.answer = () => ({
      tag: 'failure',
      usedEnergy: Energy.create(1n),
      reason: {
        tag: RejectReasonTag.RejectedReceive,
        rejectReason: -7300,
        contractAddress: ContractAddress.create(13042n),
        receiveName: ReceiveName.fromString('tab_bureau.tabOf'),
        parameter: Parameter.empty(),
      },
    });
    await expect(r.tabOf(1n)).rejects.toMatchObject({ name: 'BureauReadError', rejectCode: -7300 });
    inv.answer = () => new Error('UNAVAILABLE');
    await expect(r.tabOf(1n)).rejects.toBeInstanceOf(BureauReadError);
    inv.answer = () => success(vector('Option<Tab>/Some (tabOf)') + '00');
    await expect(r.tabOf(1n)).rejects.toThrow(/unparsable result/);
    inv.answer = () => ({ tag: 'success', usedEnergy: Energy.create(1n), events: [] });
    await expect(r.tabOf(1n)).rejects.toThrow(/no return value/);
    inv.answer = () => ({ tag: 'failure', usedEnergy: Energy.create(1n), reason: null });
    await expect(r.tabOf(1n)).rejects.toThrow(/unknown reason/);
  });
});

const CONTRACTS = { bureau: BUREAU, cis8: TESTNET_CIS8, cis8004: TESTNET_CIS8004 };

function updateSummary(traces: unknown[]): BlockItemSummary {
  return {
    type: TransactionSummaryType.AccountTransaction,
    transactionType: TransactionKindString.Update,
    events: traces,
  } as unknown as BlockItemSummary;
}

function updated(address: { index: bigint; subindex: bigint }, events: Uint8Array[]) {
  return {
    tag: TransactionEventTag.Updated,
    address: ContractAddress.create(address.index, address.subindex),
    events: events.map((e) => ContractEvent.fromBuffer(e.slice().buffer)),
  };
}

describe('eventsFromSummary', () => {
  const tabSettled = encodeBureauEvent({ type: 'TabSettled', tabId: 3n, cycle: 1, onTime: true, acked: false });
  const revokedKey = encodeCis8Event({ type: 'ExternalKeyRevoked', owner: BUYER_OWNER, externalKey: BUYER_KEY });
  const transfer = encodeCis8004Event({
    type: 'Transfer',
    tokenId: 9n,
    amount: 1n,
    from: { kind: 'account', address: BUYER_OWNER },
    to: { kind: 'account', address: new Uint8Array(32) },
  });

  it('decodes the events of the bureau and both registries, in order, and ignores other contracts', () => {
    const out = eventsFromSummary(
      updateSummary([
        updated(BUREAU, [tabSettled]),
        updated(contractAddress(1n, 0n), [tabSettled]),
        { ...updated(TESTNET_CIS8, [revokedKey]), tag: TransactionEventTag.Interrupted },
        updated(TESTNET_CIS8004, [transfer]),
        { tag: TransactionEventTag.Transferred },
      ]),
      CONTRACTS,
    );
    expect(out.map((e) => (e.source === 'resync' ? 'resync' : `${e.source}:${e.event.type}`))).toEqual([
      'bureau:TabSettled',
      'cis8:ExternalKeyRevoked',
      'cis8004:Transfer',
    ]);
  });

  it('signals a resync for unknown items, undecodable events and upgrades of watched contracts', () => {
    expect(eventsFromSummary(null as Upward<BlockItemSummary>, CONTRACTS)).toEqual([{ source: 'resync', reason: 'a block item of an unknown kind' }]);
    const bad = eventsFromSummary(updateSummary([updated(BUREAU, [Uint8Array.of(200)])]), CONTRACTS);
    expect(bad[0]).toMatchObject({ source: 'resync' });
    const upgraded = eventsFromSummary(updateSummary([{ tag: TransactionEventTag.Upgraded, address: ContractAddress.create(12801n, 0n) }]), CONTRACTS);
    expect(upgraded).toEqual([{ source: 'resync', reason: 'cis8 was upgraded' }]);
    expect(eventsFromSummary(updateSummary([null]), CONTRACTS)[0]).toMatchObject({ source: 'resync' });
    expect(eventsFromSummary({ type: TransactionSummaryType.AccountCreation } as unknown as BlockItemSummary, CONTRACTS)).toEqual([]);
  });
});

describe('FinalizedBlockWatcher', () => {
  it('streams decoded events of finalized blocks, resyncing on start and after a stream error', async () => {
    const tabClosed = encodeBureauEvent({ type: 'TabClosed', tabId: 4n });
    let streams = 0;
    const errors: unknown[] = [];
    const client: WatcherGrpcClient = {
      async *getFinalizedBlocks() {
        streams++;
        yield { hash: BlockHash.fromHexString('11'.repeat(32)), height: 1n };
        if (streams === 1) throw new Error('stream reset');
        await new Promise(() => {});
      },
      async *getBlockTransactionEvents() {
        yield updateSummary([updated(BUREAU, [tabClosed])]);
      },
    } as unknown as WatcherGrpcClient;
    const seen: ChainEvent[] = [];
    const watcher = new FinalizedBlockWatcher(client, CONTRACTS, { retryDelayMs: 1, onError: (e) => errors.push(e) });
    const stop = watcher.subscribe((e) => seen.push(e));
    await new Promise((r) => setTimeout(r, 30));
    stop();
    expect(seen.map((e) => (e.source === 'resync' ? 'resync' : e.event.type))).toEqual(['resync', 'TabClosed', 'resync', 'TabClosed']);
    expect(errors).toHaveLength(1);
  });

  it('reads each block under a signal of its own, linked to the stream only while that block is read', async () => {
    // Like the gRPC transport, the fake adds an abort listener to every call's signal and never
    // removes it. With one shared signal that kept every read reachable (the tab-gate heap leak).
    const reads: AbortSignal[] = [];
    const BLOCKS = 200;
    const client: WatcherGrpcClient = {
      async *getFinalizedBlocks() {
        for (let i = 0; i < BLOCKS; i++) yield { hash: BlockHash.fromHexString(i.toString(16).padStart(64, '0')), height: BigInt(i) };
        await new Promise(() => {});
      },
      async *getBlockTransactionEvents(_hash: unknown, signal: AbortSignal) {
        signal.addEventListener('abort', () => {});
        reads.push(signal);
        if (reads.length === BLOCKS) await new Promise(() => {}); // the last block is still being read
        yield updateSummary([]);
      },
    } as unknown as WatcherGrpcClient;
    const stop = new FinalizedBlockWatcher(client, CONTRACTS).subscribe(() => {});
    for (let i = 0; i < 100 && reads.length < BLOCKS; i++) await new Promise((r) => setTimeout(r, 5));
    expect(reads).toHaveLength(BLOCKS);
    expect(new Set(reads).size).toBe(BLOCKS);
    stop();
    // Finished blocks were unlinked from the stream, so stopping does not reach them; the block in
    // flight is cancelled.
    expect(reads.slice(0, BLOCKS - 1).some((s) => s.aborted)).toBe(false);
    expect(reads[BLOCKS - 1]!.aborted).toBe(true);
  });

  it('counts streams, errors and blocks, and keeps going when its error callback throws', async () => {
    let streams = 0;
    const client: WatcherGrpcClient = {
      async *getFinalizedBlocks() {
        streams++;
        yield { hash: BlockHash.fromHexString('11'.repeat(32)), height: 41n + BigInt(streams) };
        if (streams <= 2) throw new Error('UNAVAILABLE: 429');
        await new Promise(() => {});
      },
      async *getBlockTransactionEvents() {
        yield updateSummary([]);
      },
    } as unknown as WatcherGrpcClient;
    const watcher = new FinalizedBlockWatcher(client, CONTRACTS, {
      retryDelayMs: 1,
      now: () => 1_000,
      onError: () => {
        throw new Error('the log failed');
      },
    });
    expect(watcher.stats).toEqual({ streams: 0, errors: 0, blocks: 0, lastBlockHeight: null, lastBlockAtMs: null });
    const stop = watcher.subscribe(() => {});
    // Waited for, not timed: under a parallel test run the 1 ms retries can take longer than any fixed pause.
    try {
      await vi.waitFor(() => expect(watcher.stats).toEqual({ streams: 3, errors: 2, blocks: 3, lastBlockHeight: 44n, lastBlockAtMs: 1_000 }), { timeout: 5_000, interval: 5 });
    } finally {
      stop();
    }
  });
});

describe('HttpRelayClient', () => {
  function relayWith(respond: (url: string, init: RequestInit) => Response | Promise<Response>) {
    const requests: { url: string; body: unknown }[] = [];
    const client = new HttpRelayClient({
      baseUrl: 'https://facilitator.test/api',
      fetch: (async (url: URL | string, init?: RequestInit) => {
        requests.push({ url: url.toString(), body: JSON.parse(String(init?.body)) });
        return respond(url.toString(), init ?? {});
      }) as typeof fetch,
    });
    return { client, requests };
  }

  it('POSTs { entrypoint, parameter: hex } to /relay and returns { txHash, blockHash }', async () => {
    const { client, requests } = relayWith(() => Response.json({ txHash: 'ab'.repeat(32), blockHash: 'cd'.repeat(32) }));
    expect(await client.relay('reportDefault', Uint8Array.of(1, 2, 255))).toEqual({ txHash: 'ab'.repeat(32), blockHash: 'cd'.repeat(32) });
    expect(requests).toEqual([{ url: 'https://facilitator.test/api/relay', body: { entrypoint: 'reportDefault', parameter: '0102ff' } }]);
  });

  it('raises the facilitator error code and refuses malformed or oversized answers', async () => {
    await expect(
      relayWith(() => Response.json({ error: 'dry_run_failed', message: 'TooEarly' }, { status: 422 })).client.relay('reportDefault', new Uint8Array()),
    ).rejects.toMatchObject({ name: 'RelayError', status: 422, code: 'dry_run_failed' });
    await expect(relayWith(() => new Response('oops', { status: 500 })).client.relay('reportDefault', new Uint8Array())).rejects.toMatchObject({
      code: 'http_error',
    });
    await expect(relayWith(() => Response.json({ txHash: 'xyz' })).client.relay('reportDefault', new Uint8Array())).rejects.toMatchObject({
      code: 'bad_response',
    });
    await expect(relayWith(() => new Response('x'.repeat(70_000))).client.relay('reportDefault', new Uint8Array())).rejects.toMatchObject({
      code: 'bad_response',
    });
    await expect(
      relayWith(() => {
        throw new TypeError('fetch failed');
      }).client.relay('pruneExpired', new Uint8Array()),
    ).rejects.toBeInstanceOf(RelayError);
    expect(() => new HttpRelayClient({ baseUrl: 'file:///etc' })).toThrow();
  });

  it('surfaces the bureau error name and reject code of a refused dry run or a rejected transaction', async () => {
    const dryRun = { error: 'dry_run_failed', message: 'dry run rejected: TooEarly', rejectCode: -7326, reason: 'RejectedReceive', bureauError: 'TooEarly' };
    await expect(relayWith(() => Response.json(dryRun, { status: 422 })).client.relay('reportDefault', new Uint8Array())).rejects.toMatchObject({
      name: 'RelayError',
      status: 422,
      code: 'dry_run_failed',
      bureauError: 'TooEarly',
      rejectCode: -7326,
    });
    const rejected = { error: 'transaction_rejected', message: 'rejected: NoDebt', txHash: 'ab'.repeat(32), blockHash: 'cd'.repeat(32), rejectCode: -7327, bureauError: 'NoDebt' };
    await expect(relayWith(() => Response.json(rejected, { status: 422 })).client.relay('reportDefault', new Uint8Array())).rejects.toMatchObject({
      code: 'transaction_rejected',
      bureauError: 'NoDebt',
      rejectCode: -7327,
    });
    // Absent, null or malformed fields are not trusted.
    for (const extra of [{}, { bureauError: null, rejectCode: null }, { bureauError: 'No Debt!', rejectCode: 1.5 }, { bureauError: 'x'.repeat(41), rejectCode: '-7327' }]) {
      await expect(
        relayWith(() => Response.json({ error: 'dry_run_failed', message: 'm', ...extra }, { status: 422 })).client.relay('reportDefault', new Uint8Array()),
      ).rejects.toMatchObject({ code: 'dry_run_failed', bureauError: null, rejectCode: null });
    }
    await expect(relayWith(() => new Response('oops', { status: 500 })).client.relay('reportDefault', new Uint8Array())).rejects.toMatchObject({
      bureauError: null,
      rejectCode: null,
    });
  });
});
