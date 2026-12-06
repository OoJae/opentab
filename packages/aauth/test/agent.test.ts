/** Enrolment at a (fake) provider, token renewal, signed requests, and the fail-open fetch. */
import {
  accountAddressToBase58,
  agentCaip19,
  ed25519KeyId,
  ed25519PublicKey,
  KEY_TYPE_ED25519,
  secp256k1KeyId,
  secp256k1PublicKey,
  sha256,
  TESTNET_CAIP2,
  TESTNET_CIS8004,
  toHex,
  utf8,
} from '@opentab/codec';
import { beforeEach, describe, expect, it } from 'vitest';
import { AAuthAgent, aauthFetch, AAuthVerifier, claimedBadge, tabBinding } from '../src/index.js';
import { AGENT_PUB, AGENT_SEED, Clock, FakeProvider, ISSUER, issueToken, OWNER, seedSigner, testSeed } from './fake-provider.js';

let clock: Clock;
let provider: FakeProvider;

beforeEach(() => {
  clock = new Clock();
  provider = new FakeProvider({ clock });
});

const code = (c: string) => expect.objectContaining({ code: c });

function agent(o: { seed?: Uint8Array; badge?: bigint } = {}) {
  const signer = seedSigner(o.seed ?? AGENT_SEED);
  const a = new AAuthAgent({ provider: ISSUER, signer, fetch: provider.fetch, now: clock.now, hint: { badge: o.badge ?? 1533n } });
  return { a, signer };
}

describe('AAuthAgent', () => {
  it('enrols with a signed POST and a badge hint, and checks the token', async () => {
    const { a, signer } = agent();
    const t = await a.token();
    expect(t.claims.agent).toBe('aauth:badge-1533@aauth.test');
    expect(t.claims.publicKey).toEqual(AGENT_PUB);
    expect(provider.lastBody?.['hint']).toEqual({ badge: 1533 });
    expect(provider.lastBody?.['nonce']).toMatch(/^[0-9a-f]{32}$/);
    expect(signer.calls[0]).toMatchObject({ method: 'POST', authority: 'aauth.test', path: '/.well-known/aauth/enroll', contentType: 'application/json', token: null });
  });

  it('keeps one token until five minutes are left, then enrols again', async () => {
    const { a } = agent();
    const [t1, t1b] = await Promise.all([a.token(), a.token()]);
    expect(t1b).toBe(t1);
    expect(provider.enrolments).toBe(1);
    clock.advance(3_290_000);
    expect(await a.token()).toBe(t1);
    clock.advance(20_000);
    const t2 = await a.token();
    expect(t2).not.toBe(t1);
    expect(provider.enrolments).toBe(2);
  });

  it('reports a refusal with the provider’s reason, and does not ask again for 30 s', async () => {
    const { a } = agent({ seed: testSeed('a key no badge links') });
    await expect(a.token()).rejects.toEqual(expect.objectContaining({ code: 'enrol_refused', status: 403, reason: 'no_badge' }));
    await expect(a.token()).rejects.toEqual(code('enrol_refused'));
    expect(provider.enrolments).toBe(1);
    clock.advance(30_000);
    await expect(a.token()).rejects.toEqual(code('enrol_refused'));
    expect(provider.enrolments).toBe(2);
  });

  it('keeps using a valid token while renewal fails', async () => {
    const { a } = agent();
    const t1 = await a.token();
    clock.advance(3_400_000);
    provider.mode = 'down';
    expect(await a.token()).toBe(t1);
    clock.advance(200_000);
    await expect(a.token()).rejects.toEqual(code('provider_unavailable'));
  });

  it('says the provider is unavailable for a 5xx or no answer', async () => {
    provider.mode = 'html';
    await expect(agent().a.enroll()).rejects.toEqual(expect.objectContaining({ code: 'provider_unavailable', status: 502 }));
    provider.mode = 'down';
    await expect(agent().a.enroll()).rejects.toEqual(code('provider_unavailable'));
  });

  it('refuses a token for another key', async () => {
    provider.issueKey = ed25519PublicKey(testSeed('someone else'));
    await expect(agent().a.enroll()).rejects.toEqual(code('bad_claims'));
  });

  it('says when the signer refuses', async () => {
    const a = new AAuthAgent({
      provider: ISSUER,
      fetch: provider.fetch,
      now: clock.now,
      signer: { publicKey: () => Promise.resolve(AGENT_PUB), signAAuthRequest: () => Promise.reject(Object.assign(new Error('off'), { code: 'method_disabled' })) },
    });
    await expect(a.enroll()).rejects.toEqual(expect.objectContaining({ code: 'signer_refused', message: expect.stringContaining('method_disabled') }));
  });

  it('signs requests a verifier accepts', async () => {
    const { a } = agent();
    const verifier = new AAuthVerifier({ issuers: [ISSUER], fetch: provider.fetch, now: clock.now });
    const body = utf8('{"jsonrpc":"2.0"}');
    const url = new URL('https://meter.example.com/mcp?x=1');
    const headers = new Headers(await a.sign({ method: 'POST', url, contentType: 'application/json', body }));
    headers.set('content-type', 'application/json');
    const v = await verifier.verifyRequest({ method: 'POST', authority: url.host, path: url.pathname, query: 'x=1', headers, body });
    expect(v.token.agent).toBe('aauth:badge-1533@aauth.test');
    expect(v.covered).toEqual(['@method', '@authority', '@path', '@query', 'content-type', 'content-digest', 'signature-key']);
  });

  it('refuses a provider that is not an https server identifier', () => {
    expect(() => new AAuthAgent({ provider: 'http://aauth.test', signer: seedSigner() })).toThrow();
    expect(() => new AAuthAgent({ provider: 'https://aauth.test/', signer: seedSigner() })).toThrow();
  });
});

describe('aauthFetch', () => {
  function capture() {
    const seen: Request[] = [];
    const inner = (async (input: string | URL | Request, init?: RequestInit) => {
      seen.push(new Request(input, init));
      return new Response('ok');
    }) as typeof fetch;
    return { seen, inner };
  }

  it('signs requests to the listed origins only, and they verify', async () => {
    const { a } = agent();
    const { seen, inner } = capture();
    const f = aauthFetch({ agent: a, fetch: inner, origins: ['https://meter.example.com'], now: clock.now });
    await f('https://meter.example.com/v1/quote', { method: 'POST', headers: { 'content-type': 'application/json', signature: 'sig=:AAAA:' }, body: '{"q":1}' });
    await f('https://elsewhere.example.com/x');
    expect(seen[0]!.headers.get('signature-key')).toMatch(/^sig=jwt;jwt="/);
    expect(seen[1]!.headers.get('signature-key')).toBeNull();
    const r = seen[0]!;
    const body = new Uint8Array(await r.arrayBuffer());
    expect(new TextDecoder().decode(body)).toBe('{"q":1}');
    const verifier = new AAuthVerifier({ issuers: [ISSUER], fetch: provider.fetch, now: clock.now });
    const url = new URL(r.url);
    await expect(verifier.verifyRequest({ method: r.method, authority: url.host, path: url.pathname, query: null, headers: r.headers, body })).resolves.toBeDefined();
  });

  it('sends the request unsigned when no token can be had, and says so once a minute', async () => {
    const { a } = agent({ seed: testSeed('a key no badge links') });
    const { seen, inner } = capture();
    const logs: unknown[] = [];
    const f = aauthFetch({ agent: a, fetch: inner, now: clock.now, log: (_l, m, fields) => logs.push({ m, ...fields }) });
    const res = await f('https://meter.example.com/v1/quote', { method: 'POST', headers: { 'signature-key': 'sig=jwt;jwt="x.y.z"' }, body: 'x' });
    expect(await res.text()).toBe('ok');
    await f('https://meter.example.com/v1/quote');
    expect(seen.map((r) => r.headers.get('signature-key'))).toEqual([null, null]);
    expect(logs).toEqual([expect.objectContaining({ m: 'AAuth: request sent without an agent token', code: 'enrol_refused' })]);
    clock.advance(60_000);
    await f('https://meter.example.com/v1/quote');
    expect(logs).toHaveLength(2);
  });
});

describe('tabBinding', () => {
  const registry = { network: TESTNET_CAIP2, cis8004: TESTNET_CIS8004 };
  const line = { buyerToken: 1533n, owner: OWNER, sessionKey: ed25519KeyId(AGENT_PUB) };

  it('reads the badge as the provider writes it', async () => {
    // The provider's published example: badge 1533 on testnet.
    expect(agentCaip19(TESTNET_CAIP2, TESTNET_CIS8004, 1533n)).toBe('ccd:4221332d34e1694168c2a0c0b3fd0f27/cis-2:JyP9YfLGckndkUdEUNxGb');
    const v = new AAuthVerifier({ issuers: [ISSUER], fetch: provider.fetch, now: clock.now });
    const claims = await v.verifyToken(issueToken(clock.ms));
    expect(claimedBadge(claims, registry)).toBe(1533n);
    expect(claimedBadge(claims, { ...registry, network: 'ccd:9dd9ca4d19e9393877d2c44b70f89acb' })).toBeNull();
    expect(claimedBadge(claims, { ...registry, cis8004: { index: 1n, subindex: 0n } })).toBeNull();
  });

  it('is match only for the line’s key, badge and owner', async () => {
    const v = new AAuthVerifier({ issuers: [ISSUER], fetch: provider.fetch, now: clock.now });
    const claims = await v.verifyToken(issueToken(clock.ms));
    expect(tabBinding(claims, line, registry)).toBe('match');
    expect(tabBinding(claims, { ...line, buyerToken: 1534n }, registry)).toBe('key_only');
    expect(tabBinding(claims, { ...line, owner: sha256(utf8('another owner')) }, registry)).toBe('key_only');
    expect(tabBinding({ ...claims, concordium: null }, line, registry)).toBe('key_only');
    expect(tabBinding({ ...claims, concordium: { ...claims.concordium!, owner: 'not an address' } }, line, registry)).toBe('key_only');
    expect(tabBinding(claims, { ...line, sessionKey: ed25519KeyId(ed25519PublicKey(testSeed('other'))) }, registry)).toBe('mismatch');
    expect(tabBinding(claims, { ...line, sessionKey: secp256k1KeyId(secp256k1PublicKey(sha256(utf8('evm')))) }, registry)).toBe('mismatch');
    expect(tabBinding(claims, { ...line, sessionKey: { ...line.sessionKey, namespace: 'aauth:agent' } }, registry)).toBe('mismatch');
    expect(KEY_TYPE_ED25519).toBe(line.sessionKey.keyType);
    expect(accountAddressToBase58(OWNER)).toBe(claims.concordium!.owner);
    expect(toHex(claims.publicKey)).toBe(toHex(AGENT_PUB));
  });
});
