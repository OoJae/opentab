/**
 * AAuth at the gate (`aauth.ts`): a buyer agent presents an AAuth agent token, signed per request by
 * keyd; the gate verifies it against a fake provider's JWKS, compares it with the tab's buyer and
 * names the agent to the upstream. A request is never refused for its AAuth, and without
 * `AAUTH_ISSUERS` nothing changes.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { AAuthAgent, aauthFetch, AAuthVerifier } from '@opentab/aauth';
import {
  accountAddressToBase58,
  agentCaip19,
  base64urlDecode,
  base64urlEncode,
  ed25519PublicKey,
  ed25519Sign,
  encodeVoucherV1,
  jcs,
  requestHash,
  TESTNET_CAIP2,
  TESTNET_CIS8004,
  toHex,
  utf8,
  type VoucherV1,
  VoucherV1Codec,
  zeroHash,
} from '@opentab/codec';
import { createLocalSigners, type LocalSigners } from '@opentab/keyd';
import { MCP_PAYMENT_META_KEY, type PaidTool, type ToolResult } from '@opentab/mcp/wire';
import { afterEach, describe, expect, it } from 'vitest';
import { loadEnv } from '../src/index.js';
import { BUREAU, BUYER_SEED, type Fixture, fixture, GENESIS, line, NETWORK, PRICES, PUBLIC, T0, TAB_ID, testSeed, voucherHeader } from './helpers.js';

const ISSUER = 'https://aauth.test';
const PROVIDER_SEED = testSeed('aauth provider');
const HOST = new URL(PUBLIC).host;

/** What the fake provider says a key's badge and owner are (by key hex). */
type Badges = Map<string, { badge: bigint; owner: Uint8Array }>;

/** A fake AAuth provider: metadata, JWKS, and an enrolment that issues a token to any key it knows. */
function provider(badges: Badges, now: () => number): typeof fetch {
  const json = (v: unknown) => new Response(JSON.stringify(v), { headers: { 'content-type': 'application/json' } });
  const b64 = (v: unknown) => base64urlEncode(utf8(JSON.stringify(v)));
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    if (url.pathname === '/.well-known/aauth-agent.json') return json({ issuer: ISSUER, jwks_uri: `${ISSUER}/.well-known/aauth/jwks.json` });
    if (url.pathname === '/.well-known/aauth/jwks.json') return json({ keys: [{ kty: 'OKP', crv: 'Ed25519', kid: 'k1', x: base64urlEncode(ed25519PublicKey(PROVIDER_SEED)) }] });
    const x = /x="([A-Za-z0-9_-]+)"/.exec(req.headers.get('signature-key') ?? '')?.[1];
    const known = x === undefined ? undefined : badges.get(toHex(base64urlDecode(x)));
    if (known === undefined) return new Response(JSON.stringify({ error: 'not_eligible', reason: 'no_badge' }), { status: 403 });
    const iat = Math.floor(now() / 1000);
    const input2 = `${b64({ alg: 'Ed25519', typ: 'aa-agent+jwt', kid: 'k1' })}.${b64({
      iss: ISSUER,
      dwk: 'aauth-agent.json',
      sub: `aauth:badge-${known.badge}@aauth.test`,
      jti: `t-${known.badge}-${iat}`,
      iat,
      exp: iat + 3600,
      cnf: { jwk: { kty: 'OKP', crv: 'Ed25519', alg: 'Ed25519', x } },
      concordium: { network: TESTNET_CAIP2, owner: accountAddressToBase58(known.owner), badge: agentCaip19(TESTNET_CAIP2, TESTNET_CIS8004, known.badge), cis8: { namespace: 'ccdtab:session-v1', key_type: 'ed25519' } },
    })}`;
    const token = `${input2}.${base64urlEncode(ed25519Sign(utf8(input2), PROVIDER_SEED))}`;
    return json({ agent_token: token, token_type: 'aa-agent+jwt', expires_in: 3600 });
  }) as typeof fetch;
}

let f: Fixture | undefined;
let buyer: LocalSigners | undefined;
let client: Client | undefined;
afterEach(async () => {
  await client?.close();
  await f?.close();
  await buyer?.keyring.close();
  f = undefined;
  buyer = undefined;
  client = undefined;
});

interface World {
  readonly f: Fixture;
  readonly logs: { msg: string; fields: Record<string, unknown> }[];
  /** A fetch to the gate that signs with the agent of `seed`, presenting its token. */
  readonly agentFetch: (seed?: Uint8Array) => Promise<typeof fetch>;
}

/** The gate with AAuth on (or off), the fake provider, and keyd-backed buyer agents. */
async function world(o: { on?: boolean; badges?: Badges; mcp?: readonly PaidTool[] } = {}): Promise<World> {
  const badges: Badges = o.badges ?? new Map([[toHex(ed25519PublicKey(BUYER_SEED)), { badge: line().buyerToken, owner: line().owner }]]);
  const providerFetch = provider(badges, () => f!.clock.ms);
  const logs: World['logs'] = [];
  f = await fixture(
    { ...(o.on === false ? {} : { aauth: { issuers: [ISSUER] } }), ...(o.mcp === undefined ? {} : { mcp: { tools: o.mcp } }) },
    o.on === false
      ? {}
      : {
          aauthVerifier: new AAuthVerifier({ issuers: [ISSUER], fetch: providerFetch, now: () => f!.clock.ms }),
          aauthLog: (_level, msg, fields) => logs.push({ msg, fields }),
        },
  );
  const gateFetch = (async (input: string | URL | Request, init?: RequestInit) => f!.gate.app.fetch(new Request(input, init))) as typeof fetch;
  return {
    f,
    logs,
    agentFetch: async (seed = BUYER_SEED) => {
      buyer = await createLocalSigners({ bureau: BUREAU, buyerSeed: seed, now: () => f!.clock.ms, aauthAuthorities: ['aauth.test', HOST] });
      const agent = new AAuthAgent({ provider: ISSUER, signer: buyer.buyer, fetch: providerFetch, now: () => f!.clock.ms });
      return aauthFetch({ agent, fetch: gateFetch, origins: [PUBLIC], now: () => f!.clock.ms });
    },
  };
}

const quote = () => ({ 'PAYMENT-SIGNATURE': voucherHeader('GET', '/v1/quote').header });

describe('AAuth at tab-gate', () => {
  it('verifies the agent of a paid call and names it to the upstream as the tab’s buyer', async () => {
    const w = await world();
    const res = await (await w.agentFetch())(`${PUBLIC}/v1/quote`, { headers: { ...quote(), 'x-aauth-agent': 'aauth:forged@evil.example' } });
    expect(res.status).toBe(200);
    const h = w.f.upstream.calls[0]!.headers;
    expect(h.get('x-aauth-agent')).toBe('aauth:badge-5@aauth.test');
    expect(h.get('x-aauth-issuer')).toBe(ISSUER);
    expect(h.get('x-aauth-badge')).toBe('5');
    expect(h.get('x-aauth-tab-buyer')).toBe('match');
    expect(w.f.gate.metrics.get('tabgate_aauth_requests_total', { result: 'match' })).toBe(1n);
    expect(w.logs).toEqual([{ msg: 'AAuth agent', fields: expect.objectContaining({ agent: 'aauth:badge-5@aauth.test', badge: '5', result: 'match', tabId: TAB_ID.toString() }) }]);
    // A second call with the same token: counted, not logged again.
    await (await w.agentFetch())(`${PUBLIC}/v1/quote`, { headers: { 'PAYMENT-SIGNATURE': voucherHeader('GET', '/v1/quote', { lane: 1 }).header } });
    expect(w.f.gate.metrics.get('tabgate_aauth_requests_total', { result: 'match' })).toBe(2n);
  });

  it('says key_only when the badge or owner is not the line’s, and mismatch for another agent’s key', async () => {
    const other = testSeed('another agent');
    const w = await world({
      badges: new Map([
        [toHex(ed25519PublicKey(BUYER_SEED)), { badge: 9n, owner: line().owner }],
        [toHex(ed25519PublicKey(other)), { badge: 5n, owner: line().owner }],
      ]),
    });
    await (await w.agentFetch())(`${PUBLIC}/v1/quote`, { headers: quote() });
    expect(w.f.upstream.calls[0]!.headers.get('x-aauth-tab-buyer')).toBe('key_only');
    await buyer?.keyring.close();
    // The voucher is the buyer's; the AAuth signature another agent's.
    await (await w.agentFetch(other))(`${PUBLIC}/v1/quote`, { headers: { 'PAYMENT-SIGNATURE': voucherHeader('GET', '/v1/quote', { lane: 1 }).header } });
    expect(w.f.upstream.calls[1]!.headers.get('x-aauth-tab-buyer')).toBe('mismatch');
    expect(w.f.upstream.calls[1]!.headers.get('x-aauth-agent')).toBe('aauth:badge-5@aauth.test');
    expect(w.f.gate.metrics.get('tabgate_aauth_requests_total', { result: 'key_only' })).toBe(1n);
    expect(w.f.gate.metrics.get('tabgate_aauth_requests_total', { result: 'mismatch' })).toBe(1n);
  });

  it('serves a request whose AAuth does not verify as if it had none, and drops forged identity headers', async () => {
    const w = await world();
    await w.agentFetch(); // the buyer's keyring
    // Capture the AAuth headers of a request for another path, then send them with this one.
    let stolen: Headers | undefined;
    const capture = aauthFetch({
      agent: new AAuthAgent({ provider: ISSUER, signer: buyer!.buyer, fetch: provider(new Map([[toHex(ed25519PublicKey(BUYER_SEED)), { badge: 5n, owner: line().owner }]]), () => f!.clock.ms), now: () => f!.clock.ms }),
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        stolen = new Request(input, init).headers;
        return new Response('x');
      }) as typeof fetch,
    });
    await capture(`${PUBLIC}/v1/other`);
    const headers = new Headers(quote());
    for (const k of ['signature', 'signature-input', 'signature-key']) headers.set(k, stolen!.get(k)!);
    headers.set('x-aauth-agent', 'aauth:forged@evil.example');
    const res = await w.f.gate.app.request(`${PUBLIC}/v1/quote`, { headers });
    expect(res.status).toBe(200);
    const h = w.f.upstream.calls[0]!.headers;
    expect([...h.keys()].filter((k) => k.startsWith('x-aauth-'))).toEqual([]);
    expect(w.f.gate.metrics.get('tabgate_aauth_invalid_total', { code: 'bad_signature' })).toBe(1n);
    expect(w.logs.map((l) => l.msg)).toEqual(['AAuth signature not verified; request served without it']);
  });

  it('counts a verified agent on an unpaid request without naming a tab', async () => {
    const w = await world();
    const res = await (await w.agentFetch())(`${PUBLIC}/v1/quote`);
    expect(res.status).toBe(402);
    expect(w.f.gate.metrics.get('tabgate_aauth_requests_total', { result: 'verified' })).toBe(1n);
  });

  it('changes nothing when off: AAuth and x-aauth headers pass through as any header', async () => {
    const w = await world({ on: false });
    const headers = { ...quote(), 'signature-key': 'sig=jwt;jwt="a.b.c"', 'x-aauth-agent': 'whatever' };
    const res = await w.f.gate.app.request(`${PUBLIC}/v1/quote`, { headers });
    expect(res.status).toBe(200);
    const h = w.f.upstream.calls[0]!.headers;
    expect(h.get('x-aauth-agent')).toBe('whatever');
    expect(h.get('signature-key')).toBe('sig=jwt;jwt="a.b.c"');
    expect(w.f.gate.metrics.render()).not.toContain('tabgate_aauth');
  });

  it('names the agent on a paid MCP tool call', async () => {
    const QUOTE: PaidTool = { name: 'quote', description: 'A quote.', inputSchema: { type: 'object', properties: { i: { type: 'string' } }, required: ['i'] }, route: { method: 'GET', path: '/v1/quote', query: ['i'] } };
    const w = await world({ mcp: [QUOTE] });
    client = new Client({ name: 'buyer', version: '0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${PUBLIC}/mcp`), { fetch: await w.agentFetch() }));
    const v: VoucherV1 = {
      genesis: GENESIS,
      bureau: BUREAU,
      tabId: TAB_ID,
      lane: 0,
      seq: 1n,
      ackedCumulative: 0n,
      maxPrice: 1_000n,
      requestHash: requestHash('POST', '/mcp/tools/quote', jcs({ i: '3' })),
      prevReceiptHash: zeroHash(),
      issuedAt: BigInt(T0),
    };
    const payment = { x402Version: 2, scheme: 'batch-settlement', network: NETWORK, payload: { tabId: TAB_ID.toString(), lane: 0, voucher: toHex(encodeVoucherV1(v)), sig: toHex(VoucherV1Codec.sign(v, BUYER_SEED)) } };
    const out = (await client.callTool({ name: 'quote', arguments: { i: '3' }, _meta: { [MCP_PAYMENT_META_KEY]: payment } })) as ToolResult;
    expect(out.isError).toBeUndefined();
    const h = w.f.upstream.calls[0]!.headers;
    expect(h.get('x-aauth-agent')).toBe('aauth:badge-5@aauth.test');
    expect(h.get('x-aauth-tab-buyer')).toBe('match');
    expect(w.f.gate.metrics.get('tabgate_aauth_requests_total', { result: 'match' })).toBe(1n);
  });
});

describe('AAUTH_ISSUERS', () => {
  const BASE = { PUBLIC_URL: 'https://api.seller.example/x', UPSTREAM_URL: 'http://upstream:8080', SELLER_TOKEN: '77', BUREAU: '<5150,0>', PRICES, FACILITATOR_URL: 'https://fac.example' };

  it('is off by default, and reads issuers and the signed authority', () => {
    expect(loadEnv(BASE).aauth).toBeNull();
    expect(loadEnv({ ...BASE, AAUTH_ISSUERS: 'https://aauth-testnet.agentcards.site' }).aauth).toEqual({ issuers: ['https://aauth-testnet.agentcards.site'], authority: 'api.seller.example' });
    expect(loadEnv({ ...BASE, AAUTH_ISSUERS: ' https://a.example , https://b.example', AAUTH_AUTHORITY: 'meter.useopentab.com' }).aauth).toEqual({
      issuers: ['https://a.example', 'https://b.example'],
      authority: 'meter.useopentab.com',
    });
    for (const bad of [{ AAUTH_ISSUERS: 'http://a.example' }, { AAUTH_ISSUERS: 'https://a.example/' }, { AAUTH_ISSUERS: ',' }, { AAUTH_AUTHORITY: 'x.example' }, { AAUTH_ISSUERS: 'https://a.example', AAUTH_AUTHORITY: 'X.example' }]) {
      expect(() => loadEnv({ ...BASE, ...bad }), JSON.stringify(bad)).toThrow();
    }
  });
});
