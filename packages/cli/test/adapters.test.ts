import {
  AccountAddress,
  BlockHash,
  CcdAmount,
  ContractAddress,
  ContractEvent,
  Energy,
  Parameter,
  ReceiveName,
  RejectReasonTag,
  TransactionEventTag,
  TransactionHash,
  TransactionKindString,
  TransactionStatusEnum,
  TransactionSummaryType,
  type BlockItemSummary,
} from '@concordium/web-sdk';
import { contractAddress, encodeAgentOfResult, TESTNET_GENESIS_HEX, toHex, utf8 } from '@opentab/codec';
import { describe, expect, it } from 'vitest';
import { EVIDENCE_FORMAT, MAX_BUNDLE_BYTES, parseEvidenceBundle, parseReceiptLog } from '../src/bundle.js';
import { HttpIndexer } from '../src/indexer.js';
import { errorReport, ReportBuilder, renderReport, reportJson } from '../src/report.js';
import { GrpcVerifyChain, txRecordOf, type VerifyGrpc } from '../src/verify/grpc.js';
import { account, makeWorld } from './world.js';

const HASH = 'ab'.repeat(32);
const BLOCK = { hash: HASH, blockHash: 'cd'.repeat(32), blockHeight: 9n, parentBlock: 'ef'.repeat(32), blockTime: 5n };
const SENDER = account('sender');

function summary(extra: object): BlockItemSummary {
  return {
    type: TransactionSummaryType.AccountTransaction,
    index: 0n,
    energyCost: Energy.create(1n),
    hash: TransactionHash.fromHexString(HASH),
    cost: 7n,
    sender: AccountAddress.fromBase58(SENDER),
    ...extra,
  } as unknown as BlockItemSummary;
}

describe('txRecordOf', () => {
  it('collects calls with their parameters, interrupted events and transfers', () => {
    const r = txRecordOf(
      summary({
        transactionType: TransactionKindString.Update,
        sponsor: { sponsor: AccountAddress.fromBase58(account('sponsor')), cost: CcdAmount.fromMicroCcd(99n) },
        events: [
          {
            tag: TransactionEventTag.Updated,
            address: ContractAddress.create(13064n, 0n),
            amount: CcdAmount.fromMicroCcd(5n),
            receiveName: ReceiveName.fromString('tab_bureau.settleTab'),
            message: Parameter.fromHexString('0102'),
            events: [ContractEvent.fromHexString('04ff')],
          },
          { tag: TransactionEventTag.Interrupted, address: ContractAddress.create(13064n, 0n), events: [ContractEvent.fromHexString('05')] },
          { tag: TransactionEventTag.Transferred, from: ContractAddress.create(13064n, 0n), to: AccountAddress.fromBase58(SENDER), amount: CcdAmount.fromMicroCcd(5n) },
        ],
      }),
      BLOCK,
    );
    expect(r).toMatchObject({ ok: true, type: 'update', sender: SENDER, sponsor: account('sponsor'), costMicroCcd: 99n });
    expect(r.calls[0]).toMatchObject({ receiveName: 'tab_bureau.settleTab', amount: 5n, contract: { index: 13064n } });
    expect(toHex(r.calls[0]!.parameter)).toBe('0102');
    expect(r.interruptedEvents[0]?.events.map(toHex)).toEqual(['05']);
    expect(r.transfers).toEqual([{ from: contractAddress(13064n, 0n), to: SENDER, amount: 5n }]);
  });

  it('maps rejections, registered data, transfers and other kinds', () => {
    expect(txRecordOf(summary({ transactionType: TransactionKindString.Failed, rejectReason: { tag: RejectReasonTag.RejectedReceive, rejectReason: -7300 } }), BLOCK)).toMatchObject({
      ok: false,
      rejectCode: -7300,
      rejectReason: 'RejectedReceive',
    });
    expect(toHex(txRecordOf(summary({ transactionType: TransactionKindString.RegisterData, dataRegistered: { data: 'a1' } }), BLOCK).registeredData ?? new Uint8Array())).toBe('a1');
    expect(
      txRecordOf(summary({ transactionType: TransactionKindString.Transfer, transfer: { to: AccountAddress.fromBase58(SENDER), amount: CcdAmount.fromMicroCcd(3n) } }), BLOCK).accountTransfer,
    ).toEqual({ to: SENDER, amount: 3n });
    expect(txRecordOf(summary({ transactionType: TransactionKindString.ConfigureDelegation }), BLOCK).type).toBe('configureDelegation');
    expect(txRecordOf({ type: TransactionSummaryType.AccountCreation } as unknown as BlockItemSummary, BLOCK).type).toBe('accountCreation');
  });
});

describe('GrpcVerifyChain', () => {
  it('reads finalized transactions with their block, and maps statuses', async () => {
    const statuses: unknown[] = [
      { status: TransactionStatusEnum.Finalized, outcome: { blockHash: BlockHash.fromHexString(BLOCK.blockHash), summary: summary({ transactionType: TransactionKindString.Update, events: [] }) } },
      { status: TransactionStatusEnum.Committed },
      { status: TransactionStatusEnum.Received },
    ];
    const client = {
      getBlockItemStatus: async () => {
        const s = statuses.shift();
        if (s === undefined) throw Object.assign(new Error('missing'), { code: 'NOT_FOUND' });
        return s;
      },
      getBlockInfo: async () => ({ blockHeight: 9n, blockParent: BlockHash.fromHexString(BLOCK.parentBlock), blockSlotTime: new Date(5) }),
      getConsensusStatus: async () => ({ genesisBlock: BlockHash.fromHexString(TESTNET_GENESIS_HEX) }),
      getInstanceInfo: async () => ({ amount: CcdAmount.fromMicroCcd(0n) }),
      invokeContract: async () => ({ tag: 'success', returnValue: { buffer: Uint8Array.of(0).buffer } }),
    } as unknown as VerifyGrpc;
    const chain = new GrpcVerifyChain(client, contractAddress(13064n, 0n));
    const first = await chain.transaction(HASH);
    expect(first.status).toBe('finalized');
    if (first.status === 'finalized') expect(first.tx).toMatchObject({ blockHeight: 9n, parentBlock: BLOCK.parentBlock, blockTime: 5n });
    expect((await chain.transaction(HASH)).status).toBe('committed');
    expect((await chain.transaction(HASH)).status).toBe('received');
    expect((await chain.transaction(HASH)).status).toBe('absent');
    expect(await chain.genesis()).toBe(TESTNET_GENESIS_HEX);
    expect(await chain.instanceBalance(contractAddress(13064n, 0n), BLOCK.blockHash)).toBe(0n);
  });

  it('fails closed on a failed view', async () => {
    const chain = new GrpcVerifyChain({ invokeContract: async () => ({ tag: 'failure' }) } as unknown as VerifyGrpc, contractAddress(13064n, 0n));
    await expect(chain.bureauView('config', new Uint8Array())).rejects.toThrow(/view failed/);
    await expect(chain.registryAgent(1307n, BLOCK.blockHash)).rejects.toThrow(/agentOf view failed/);
  });

  it('reads CIS-8004 agentOf on the testnet registry at the block asked, strictly parsed', async () => {
    const asked: { contract: string; method: string; block: string | undefined }[] = [];
    const view = { tokenId: 1307n, ownerAccount: new Uint8Array(32).fill(1), agentUri: 'https://a.example/c.json', metadataHash: new Uint8Array(32).fill(2), externalReference: null, agentWallet: new Uint8Array(32).fill(3), status: 'Active' as const, registeredAt: 1n, revokedAt: null, revocationReason: null, onChainMetadata: [] };
    const answer = (v: typeof view | null) => ({ tag: 'success', returnValue: { buffer: encodeAgentOfResult(v) } });
    let next: ReturnType<typeof answer> = answer(view);
    const client = {
      invokeContract: async (ctx: { contract: { index: bigint; subindex: bigint }; method: { value: string } }, block?: { toJSON?: () => string }) => {
        asked.push({ contract: `<${ctx.contract.index},${ctx.contract.subindex}>`, method: String(ctx.method.value), block: block === undefined ? undefined : BlockHash.toHexString(block as never) });
        return next;
      },
    } as unknown as VerifyGrpc;
    const chain = new GrpcVerifyChain(client, contractAddress(13064n, 0n));
    const got = await chain.registryAgent(1307n, BLOCK.blockHash);
    expect(got?.agentUri).toBe('https://a.example/c.json');
    expect(asked).toEqual([{ contract: '<12802,0>', method: 'CIS-8004.agentOf', block: BLOCK.blockHash }]);
    next = answer(null);
    expect(await chain.registryAgent(1307n, BLOCK.blockHash)).toBeNull();
    next = answer({ ...view, tokenId: 1308n });
    await expect(chain.registryAgent(1307n, BLOCK.blockHash)).rejects.toThrow(/does not decode/);
  });
});

describe('GrpcVerifyChain on a flaky node', () => {
  /** What the web-sdk's transport throws for an HTTP 429 and for a stuck connection. */
  const rateLimited = (): Error => Object.assign(new Error('Received HTTP status code 429'), { name: 'RpcError', code: 'UNAVAILABLE' });
  const lbPick = (): Error => Object.assign(new Error('Deadline exceeded after 30.002s,Waiting for LB pick'), { name: 'RpcError', code: 'DEADLINE_EXCEEDED' });
  const finalized = { status: TransactionStatusEnum.Finalized, outcome: { blockHash: BlockHash.fromHexString(BLOCK.blockHash), summary: summary({ transactionType: TransactionKindString.Update, events: [] }) } };

  /** A client whose every method fails with the queued errors first, then answers; counts calls. */
  function flakyClient(failures: Partial<Record<keyof VerifyGrpc, (() => Error)[]>>, answers: Partial<Record<keyof VerifyGrpc, () => unknown>> = {}) {
    const calls: Record<string, number> = {};
    const defaults: Record<keyof VerifyGrpc, () => unknown> = {
      getBlockItemStatus: () => finalized,
      getBlockInfo: () => ({ blockHeight: 9n, blockParent: BlockHash.fromHexString(BLOCK.parentBlock), blockSlotTime: new Date(5) }),
      getConsensusStatus: () => ({ genesisBlock: BlockHash.fromHexString(TESTNET_GENESIS_HEX) }),
      getInstanceInfo: () => ({ amount: CcdAmount.fromMicroCcd(0n) }),
      invokeContract: () => ({ tag: 'success', returnValue: { buffer: Uint8Array.of(7) } }),
    };
    const client = Object.fromEntries(
      (Object.keys(defaults) as (keyof VerifyGrpc)[]).map((m) => [
        m,
        async () => {
          calls[m] = (calls[m] ?? 0) + 1;
          const next = failures[m]?.shift();
          if (next !== undefined) throw next();
          return (answers[m] ?? defaults[m])();
        },
      ]),
    ) as unknown as VerifyGrpc;
    return { client, calls };
  }

  const fast = { sleep: async () => undefined, random: () => 0 };

  it('asks again after HTTP 429 and deadline errors, and counts the retries', async () => {
    const { client, calls } = flakyClient({
      getConsensusStatus: [rateLimited],
      getBlockItemStatus: [rateLimited, lbPick],
      getBlockInfo: [lbPick],
      getInstanceInfo: [rateLimited],
      invokeContract: [rateLimited, rateLimited],
    });
    const retried: string[] = [];
    const chain = new GrpcVerifyChain(client, contractAddress(13064n, 0n), { retry: { ...fast, onRetry: (r) => retried.push(r.label) } });
    expect(await chain.genesis()).toBe(TESTNET_GENESIS_HEX);
    const found = await chain.transaction(HASH);
    expect(found.status).toBe('finalized');
    expect(await chain.instanceBalance(contractAddress(13064n, 0n), BLOCK.blockHash)).toBe(0n);
    expect(Array.from(await chain.bureauView('config', new Uint8Array()))).toEqual([7]);
    expect(calls).toEqual({ getConsensusStatus: 2, getBlockItemStatus: 3, getBlockInfo: 2, getInstanceInfo: 2, invokeContract: 3 });
    expect(chain.retries()).toBe(7);
    expect(retried).toContain(`getBlockItemStatus ${HASH.slice(0, 12)}…`);
    expect(retried).toContain('tab_bureau.config');
  });

  it('never retries a definite answer: NOT_FOUND is an absent transaction, a failed view fails at once', async () => {
    const { client, calls } = flakyClient(
      { getBlockItemStatus: [() => Object.assign(new Error('transaction not found'), { code: 'NOT_FOUND' })] },
      { invokeContract: () => ({ tag: 'failure' }) },
    );
    const chain = new GrpcVerifyChain(client, contractAddress(13064n, 0n), { retry: fast });
    expect((await chain.transaction(HASH)).status).toBe('absent');
    await expect(chain.bureauView('tabOf', new Uint8Array(8))).rejects.toThrow(/view failed/);
    expect(calls).toEqual({ getBlockItemStatus: 1, invokeContract: 1 });
    expect(chain.retries()).toBe(0);
  });

  it('gives up after the attempt limit with a node_unavailable error naming the read and the last error', async () => {
    const { client, calls } = flakyClient({ getBlockItemStatus: Array.from({ length: 30 }, () => rateLimited) });
    const chain = new GrpcVerifyChain(client, contractAddress(13064n, 0n), { retry: fast });
    const err = await chain.transaction(HASH).catch((e: unknown) => e);
    expect(err).toMatchObject({ name: 'CliError', code: 'node_unavailable' });
    expect((err as Error).message).toMatch(/^getBlockItemStatus abababababab…: gave up after 12 attempts in [0-9.]+ s; last error: Received HTTP status code 429 \(UNAVAILABLE\)$/);
    expect(calls.getBlockItemStatus).toBe(12);
  });

  it('stops retrying at the command deadline', async () => {
    let t = 0;
    const { client } = flakyClient({ getConsensusStatus: Array.from({ length: 20 }, () => rateLimited) });
    const chain = new GrpcVerifyChain(client, contractAddress(13064n, 0n), {
      retry: { now: () => t, sleep: async (ms) => void (t += ms), random: () => 1, deadlineAt: 3_000 },
    });
    const err = await chain.genesis().catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'node_unavailable' });
    expect((err as Error).message).toMatch(/^getConsensusStatus: out of time after \d attempts in [0-9.]+ s \(3 s allowed\); last error: Received HTTP status code 429/);
    expect(t).toBeLessThan(3_000);
  });
});

describe('bundle parsing', () => {
  it('accepts the world bundle and receipt log', () => {
    const w = makeWorld();
    expect(parseEvidenceBundle(utf8(JSON.stringify(w.bundle()))).format).toBe(EVIDENCE_FORMAT);
    expect(parseReceiptLog(utf8(JSON.stringify(w.receipts))).calls).toHaveLength(5);
  });

  it.each([
    ['not JSON', '{'],
    ['invalid UTF-8', new Uint8Array([0x7b, 0xff, 0x7d])],
    ['an extra field', (b: Record<string, unknown>) => ({ ...b, secret: 1 })],
    ['another network', (b: Record<string, unknown>) => ({ ...b, network: 'mainnet' })],
    ['an unknown kind', (b: Record<string, unknown>) => ({ ...b, transactions: [{ hash: 'ab'.repeat(32), kind: 'mint' }] })],
    ['an uppercase hash', (b: Record<string, unknown>) => ({ ...b, transactions: [{ hash: 'AB'.repeat(32), kind: 'other' }] })],
  ])('refuses %s', (_name, input) => {
    const w = makeWorld();
    const bytes = typeof input === 'string' ? utf8(input) : input instanceof Uint8Array ? input : utf8(JSON.stringify(input(w.bundle() as unknown as Record<string, unknown>)));
    expect(() => parseEvidenceBundle(bytes)).toThrow(expect.objectContaining({ code: 'bad_bundle' }));
  });

  it('refuses another genesis and oversized input', () => {
    const w = makeWorld();
    expect(() => parseEvidenceBundle(utf8(JSON.stringify({ ...w.bundle(), genesis: '00'.repeat(32) })))).toThrow(expect.objectContaining({ code: 'wrong_network' }));
    expect(() => parseEvidenceBundle(new Uint8Array(MAX_BUNDLE_BYTES + 1))).toThrow(expect.objectContaining({ code: 'bad_bundle' }));
  });
});

describe('HttpIndexer', () => {
  const event = { kind: 'TabOpened', txHash: 'ab'.repeat(32), blockHeight: '5', at: '2026-11-19T00:00:00Z', data: { tabId: '7' } };
  const owner = account('indexer owner');
  const at = '2026-11-19T00:00:00.000Z';
  /** A tab record as GET /v1/bureau/tabs/:id answers (services/indexer/API.md). */
  const tabRecord = {
    view: {
      tabId: '7',
      lineId: '1',
      sellerToken: '201',
      sellerOwner: owner,
      sellerWallet: owner,
      sellerKey: 'cd'.repeat(32),
      limit: '100000000',
      cycleMs: '3600000',
      graceMs: '360000',
      settleWindowMs: '600000',
      maxLanes: 16,
      openedAt: at,
      lanes: [{ seq: '0', chargedCumulative: '0' }],
      settledTotal: '0',
      lastSettledCycle: null,
      lastSettledAt: null,
      lastAcked: false,
      lastOnTime: true,
      reportedTotal: '0',
      status: 'Active',
      closeRequestedAt: null,
      curedAt: null,
      agreementHash: 'ef'.repeat(32),
    },
    events: [event],
  };

  it('reads a tab record through the indexer client and returns its events', async () => {
    const seen: { url: string; redirect: RequestInit['redirect'] }[] = [];
    const indexer = new HttpIndexer('https://indexer.opentab.example/', (async (u: string, init?: RequestInit) => {
      seen.push({ url: u, redirect: init?.redirect });
      return new Response(JSON.stringify(tabRecord), { headers: { 'content-type': 'application/json' } });
    }) as typeof fetch);
    expect(await indexer.events('tabs', 7n)).toEqual([event]);
    expect(seen).toEqual([{ url: 'https://indexer.opentab.example/v1/bureau/tabs/7', redirect: 'error' }]);
  });

  it.each([
    [404, JSON.stringify({ error: 'not_found', message: 'no such tab' }), 'not_found'],
    [500, '{}', 'indexer_error'],
    [200, 'nope', 'indexer_error'],
    [200, JSON.stringify({ ...tabRecord, events: [{ ...event, txHash: 'x' }] }), 'indexer_error'],
    [200, JSON.stringify({ view: {}, events: [event] }), 'indexer_error'],
  ])('maps HTTP %i %s to %s', async (status, body, code) => {
    const indexer = new HttpIndexer('https://indexer.opentab.example', (async () => new Response(body, { status, headers: { 'content-type': 'application/json' } })) as typeof fetch);
    await expect(indexer.events('tabs', 7n)).rejects.toThrow(expect.objectContaining({ code }));
  });

  it('gives up by the time left before the command’s deadline, under its own 15 s', async () => {
    // An indexer that never answers: the request is abandoned when its signal fires.
    const silent = (async (_u: string, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      })) as typeof fetch;
    const indexer = new HttpIndexer('https://indexer.opentab.example', silent);
    const started = Date.now();
    await expect(indexer.events('lines', 3n, { timeoutMs: 50 })).rejects.toThrow(
      expect.objectContaining({ code: 'indexer_error', message: 'https://indexer.opentab.example/v1/bureau/lines/3: timeout (indexer request timed out)' }),
    );
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});

describe('reports', () => {
  it('renders nested reports as text and JSON', () => {
    const child = new ReportBuilder('child');
    child.check('inner', false, 'why');
    const rb = new ReportBuilder('parent');
    rb.check('outer', true);
    rb.fact('amount', 5n);
    rb.fact('none', null);
    rb.child(child.build());
    const r = rb.build();
    expect(r.ok).toBe(false);
    expect(renderReport(r)).toBe('FAIL parent\n  ok   outer\n  ·    amount: 5\n  ·    none: none\n  FAIL child\n    FAIL inner: why');
    expect(JSON.parse(reportJson(r))).toMatchObject({ subject: 'parent', ok: false, children: [{ subject: 'child' }] });
    expect(new ReportBuilder('empty').build().ok).toBe(false);
    expect(errorReport('x', 'boom')).toMatchObject({ ok: false, checks: [{ detail: 'boom' }] });
  });
});
