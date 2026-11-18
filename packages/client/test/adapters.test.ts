import { Energy, ReturnValue } from '@concordium/web-sdk';
import { encodeTabOfResult, toHex } from '@opentab/codec';
import { describe, expect, it } from 'vitest';
import { ClientError, GrpcClientChain, HttpFacilitator } from '../src/index.js';
import { BUREAU, SPONSOR, tabView } from './helpers.js';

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
