import { BlockHash, Energy, ReturnValue, TransactionHash, TransactionKindString, TransactionStatusEnum, TransactionSummaryType } from '@concordium/web-sdk';
import { encodeSellerOfResult, encodeTabOfResult, toHex } from '@opentab/codec';
import { describe, expect, it } from 'vitest';
import { ClientError, GrpcClientChain, HttpFacilitator, signSelfPaidUpdate } from '../src/index.js';
import { BUREAU, SPONSOR, tabView, testWallet, trickle } from './helpers.js';

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('HttpFacilitator', () => {
  const supported = {
    kinds: [{ x402Version: 2, scheme: 'exact', network: 'ccd:4221332d34e1694168c2a0c0b3fd0f27', extra: { feePayer: SPONSOR.address, sponsor: SPONSOR.address, relay: SPONSOR.address, bureau: { index: '4242', subindex: '0' } } }],
  };

  it('reads /supported and posts redemptions and submissions', async () => {
    const seen: { url: string; body: unknown }[] = [];
    const f = new HttpFacilitator({
      baseUrl: 'https://fac.example/',
      fetch: async (input, init) => {
        const req = new Request(input, init);
        seen.push({ url: req.url, body: req.method === 'POST' ? await req.json() : null });
        if (req.url.endsWith('/supported')) return json(200, supported);
        if (req.url.endsWith('/redeem')) return json(200, { txHash: 'a'.repeat(64), blockHash: 'b'.repeat(64), amount: '5' });
        return json(200, { txHash: 'a'.repeat(64), blockHash: 'b'.repeat(64) });
      },
    });
    expect(await f.supported()).toEqual({ sponsor: SPONSOR.address, relay: SPONSOR.address, bureau: BUREAU, network: 'ccd:4221332d34e1694168c2a0c0b3fd0f27' });
    expect(await f.redeem(9n, 'beef')).toMatchObject({ amount: 5n });
    expect(await f.submit('cafe')).toMatchObject({ txHash: 'a'.repeat(64) });
    expect(seen.map((s) => s.url)).toEqual(['https://fac.example/supported', 'https://fac.example/redeem', 'https://fac.example/sponsor/submit']);
    expect(seen[1]?.body).toEqual({ tabId: '9', transaction: 'beef' });
  });

  it('turns refusals into ClientErrors with the facilitator code and body', async () => {
    const f = new HttpFacilitator({ baseUrl: 'https://fac.example', fetch: async () => json(409, { error: 'nonce_mismatch', message: 'stale', expectedNonce: '8' }) });
    await expect(f.redeem(1n, 'aa')).rejects.toSatisfy(
      (e: unknown) => e instanceof ClientError && e.code === 'nonce_mismatch' && e.status === 409 && e.details['expectedNonce'] === '8',
    );
  });

  it('refuses malformed, oversized and unreachable answers', async () => {
    const malformed = new HttpFacilitator({ baseUrl: 'https://fac.example', fetch: async () => json(200, { txHash: 'nope' }) });
    await expect(malformed.submit('aa')).rejects.toSatisfy((e: unknown) => (e as ClientError).code === 'malformed_response');
    await expect(malformed.supported()).rejects.toSatisfy((e: unknown) => (e as ClientError).code === 'malformed_response');
    const huge = new HttpFacilitator({ baseUrl: 'https://fac.example', fetch: async () => new Response('x'.repeat(70_000)) });
    await expect(huge.submit('aa')).rejects.toSatisfy((e: unknown) => (e as ClientError).code === 'malformed_response');
    const down = new HttpFacilitator({ baseUrl: 'https://fac.example', fetch: async () => { throw new TypeError('fetch failed'); } });
    await expect(down.submit('aa')).rejects.toSatisfy((e: unknown) => (e as ClientError).code === 'facilitator_unreachable');
    const text = new HttpFacilitator({ baseUrl: 'https://fac.example', fetch: async () => new Response('bad gateway', { status: 502 }) });
    await expect(text.submit('aa')).rejects.toSatisfy((e: unknown) => (e as ClientError).code === 'facilitator_error' && (e as ClientError).status === 502);
  });

  it('bounds the request and the whole answer by timeoutMs, even when bytes keep coming', async () => {
    const slow = new HttpFacilitator({ baseUrl: 'https://fac.example', timeoutMs: 100, fetch: async () => new Response(trickle(10), { status: 200 }) });
    await expect(slow.redeem(1n, 'aa')).rejects.toSatisfy((e: unknown) => (e as ClientError).code === 'facilitator_unreachable');
  });
});

describe('GrpcClientChain', () => {
  it('decodes views and reports dry-run energy', async () => {
    const view = tabView();
    const invokers: unknown[] = [];
    const chain = new GrpcClientChain(
      {
        invokeContract: async (ctx: { invoker?: unknown }) => {
          invokers.push(ctx.invoker);
          return { tag: 'success', usedEnergy: Energy.create(1234n), returnValue: ReturnValue.fromHexString(toHex(encodeTabOfResult(view))) } as never;
        },
        getNextAccountNonce: async () => ({ nonce: { value: 12n }, allFinal: true }) as never,
      } as never,
      { bureau: BUREAU },
    );
    expect(toHex((await chain.tabOf(9n))?.agreementHash ?? new Uint8Array())).toBe(toHex(view.agreementHash));
    expect(await chain.nextNonce(SPONSOR.address)).toBe(12n);
    expect(await chain.dryRun({ invoker: SPONSOR.address, entrypoint: 'settleTab', parameter: new Uint8Array(), amount: 1n })).toBe(1234n);
    // Views run without an invoker; the dry run is invoked by the sender.
    expect(invokers[0]).toBeUndefined();
    expect(invokers[1]).toBeDefined();
  });

  it("reads the seller's current record through sellerOf (COR-14: receipts under a rotated key)", async () => {
    const methods: string[] = [];
    const chain = new GrpcClientChain(
      {
        invokeContract: async (ctx: { method: { toString(): string } }) => {
          methods.push(ctx.method.toString());
          return { tag: 'success', usedEnergy: Energy.create(10n), returnValue: ReturnValue.fromHexString(toHex(encodeSellerOfResult(null))) } as never;
        },
      } as never,
      { bureau: BUREAU },
    );
    expect(await chain.sellerOf(1307n)).toBeNull();
    expect(methods).toEqual(['tab_bureau.sellerOf']);
  });

  it('maps a rejected dry run to dry_run_failed with the bureau error name', async () => {
    const chain = new GrpcClientChain(
      {
        invokeContract: async () => ({ tag: 'failure', usedEnergy: Energy.create(10n), reason: { tag: 'RejectedReceive', rejectReason: -7325 } }) as never,
        getNextAccountNonce: async () => ({}) as never,
      } as never,
      { bureau: BUREAU },
    );
    await expect(chain.dryRun({ invoker: SPONSOR.address, entrypoint: 'settleTab', parameter: new Uint8Array(), amount: 1n })).rejects.toSatisfy(
      (e: unknown) => e instanceof ClientError && e.code === 'dry_run_failed' && e.details['bureauError'] === 'AmountMismatch',
    );
    await expect(chain.tabOf(1n)).rejects.toSatisfy((e: unknown) => (e as ClientError).code === 'chain_unavailable');
  });
});

describe('GrpcClientChain.sendSelfPaid', () => {
  const TX = 'ab'.repeat(32);
  const BLOCK = 'cd'.repeat(32);
  const selfPaid = (): Promise<string> =>
    signSelfPaidUpdate({
      sender: testWallet('buyer wallet'),
      bureau: BUREAU,
      entrypoint: 'settleTab',
      parameter: Uint8Array.of(1),
      amount: 2n,
      executionEnergy: 3_600n,
      nonce: 4n,
      expiry: 1_800_000_000n,
    });
  const finalized = (summary: unknown) => ({ status: TransactionStatusEnum.Finalized, outcome: { blockHash: BlockHash.fromHexString(BLOCK), summary } });

  function node(statuses: unknown[], send: () => Promise<unknown> = async () => TransactionHash.fromHexString(TX)) {
    const sent: unknown[] = [];
    const chain = new GrpcClientChain(
      {
        sendTransaction: async (tx: unknown) => (sent.push(tx), send()),
        getBlockItemStatus: async () => statuses.shift() ?? { status: TransactionStatusEnum.Received },
      } as never,
      { bureau: BUREAU, pollMs: 1, finalizationTimeoutMs: 50 },
    );
    return { chain, sent };
  }

  it('sends the version 0 transaction and returns its hash once it is finalized', async () => {
    const { chain, sent } = node([{ status: TransactionStatusEnum.Committed }, finalized({ type: TransactionSummaryType.AccountTransaction, transactionType: TransactionKindString.Update })]);
    await expect(chain.sendSelfPaid(await selfPaid())).resolves.toEqual({ txHash: TX, blockHash: BLOCK });
    expect(sent).toHaveLength(1);
    expect((sent[0] as { version: number }).version).toBe(0);
  });

  it('reports a rejected transaction with the bureau error, one the node refuses, and one not finalized in time', async () => {
    const rejected = node([
      finalized({
        type: TransactionSummaryType.AccountTransaction,
        transactionType: TransactionKindString.Failed,
        rejectReason: { tag: 'RejectedReceive', rejectReason: -7325 },
      }),
    ]);
    await expect(rejected.chain.sendSelfPaid(await selfPaid())).rejects.toSatisfy(
      (e: unknown) => e instanceof ClientError && e.code === 'self_paid_rejected' && /AmountMismatch/.test(e.message) && e.details['txHash'] === TX,
    );
    const refused = node([], async () => {
      throw new Error('duplicate nonce');
    });
    await expect(refused.chain.sendSelfPaid(await selfPaid())).rejects.toSatisfy((e: unknown) => e instanceof ClientError && e.code === 'self_paid_refused');
    const pending = node([]);
    await expect(pending.chain.sendSelfPaid(await selfPaid())).rejects.toSatisfy(
      (e: unknown) => e instanceof ClientError && e.code === 'self_paid_unconfirmed' && e.details['txHash'] === TX,
    );
  });
});
