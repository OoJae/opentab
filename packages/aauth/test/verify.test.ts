/** Verifying agent tokens and the requests that present them, against a fake provider's JWKS. */
import { aauthSignatureBase, base64urlEncode, ed25519PublicKey, ed25519Sign, sha256, utf8 } from '@opentab/codec';
import { beforeEach, describe, expect, it } from 'vitest';
import { AAuthVerifier, type SignedRequest } from '../src/index.js';
import { AGENT_PUB, AGENT_SEED, Clock, FakeProvider, ISSUER, issueToken, jws, testSeed } from './fake-provider.js';

let clock: Clock;
let provider: FakeProvider;
let verifier: AAuthVerifier;

beforeEach(() => {
  clock = new Clock();
  provider = new FakeProvider({ clock });
  verifier = new AAuthVerifier({ issuers: [ISSUER], fetch: provider.fetch, now: clock.now });
});

const code = (c: string) => expect.objectContaining({ code: c });

/** A request signed with the agent key, presenting `token`, as a seller receives it. */
function signed(
  token: string,
  o: { method?: string; path?: string; query?: string | null; body?: string | null; createdS?: number; seed?: Uint8Array } = {},
): SignedRequest {
  const body = o.body === undefined || o.body === null ? null : utf8(o.body);
  const parts = {
    method: o.method ?? (body === null ? 'GET' : 'POST'),
    authority: 'meter.example.com',
    path: o.path ?? '/v1/quote',
    query: o.query ?? null,
    contentType: body === null ? null : 'application/json',
    contentDigest: body === null ? null : sha256(body),
    created: o.createdS ?? Math.floor(clock.ms / 1000),
    signatureKey: { scheme: 'jwt', token } as const,
  };
  const sig = ed25519Sign(aauthSignatureBase(parts), o.seed ?? AGENT_SEED);
  const headers = new Headers({
    'signature-input': `sig=("@method" "@authority" "@path"${parts.query === null ? '' : ' "@query"'}${body === null ? '' : ' "content-type" "content-digest"'} "signature-key");created=${parts.created}`,
    signature: `sig=:${Buffer.from(sig).toString('base64')}:`,
    'signature-key': `sig=jwt;jwt="${token}"`,
  });
  if (body !== null) {
    headers.set('content-type', 'application/json');
    headers.set('content-digest', `sha-256=:${Buffer.from(sha256(body)).toString('base64')}:`);
  }
  return { method: parts.method, authority: parts.authority, path: parts.path, query: parts.query, headers, body };
}

describe('verifyToken', () => {
  it('accepts a token of a trusted issuer and returns its claims', async () => {
    const c = await verifier.verifyToken(issueToken(clock.ms));
    expect(c.issuer).toBe(ISSUER);
    expect(c.agent).toBe('aauth:badge-1533@aauth.test');
    expect(c.publicKey).toEqual(AGENT_PUB);
    expect(c.expiresAt - c.issuedAt).toBe(3600);
    expect(c.concordium?.badge).toBe('ccd:4221332d34e1694168c2a0c0b3fd0f27/cis-2:JyP9YfLGckndkUdEUNxGb');
    expect(c.concordium?.cis8).toEqual({ namespace: 'ccdtab:session-v1', keyType: 'ed25519' });
  });

  it('refuses a token it should not trust', async () => {
    const cases: [string, string][] = [
      [issueToken(clock.ms, { header: { typ: 'JWT' } }), 'unsupported_token'],
      [issueToken(clock.ms, { header: { alg: 'EdDSA' } }), 'unsupported_token'],
      [issueToken(clock.ms, { header: { kid: undefined } }), 'unsupported_token'],
      [issueToken(clock.ms, { header: { crit: ['x'] } }), 'unsupported_token'],
      [issueToken(clock.ms, { claims: { iss: 'https://other.test' } }), 'unknown_issuer'],
      [issueToken(clock.ms, { claims: { dwk: 'aauth-person.json' } }), 'bad_claims'],
      [issueToken(clock.ms, { header: { kid: 'k2' } }), 'unknown_key'],
      [issueToken(clock.ms, { seed: testSeed('not the provider') }), 'bad_token_signature'],
      [issueToken(clock.ms, { iatS: Math.floor(clock.ms / 1000) - 3600 }), 'token_expired'],
      [issueToken(clock.ms, { iatS: Math.floor(clock.ms / 1000) + 120 }), 'token_not_yet_valid'],
      [issueToken(clock.ms, { claims: { sub: 'badge-1533' } }), 'bad_claims'],
      [issueToken(clock.ms, { claims: { sub: 'aauth:Badge-1@aauth.test' } }), 'bad_claims'],
      [issueToken(clock.ms, { claims: { cnf: { jwk: { kty: 'OKP', crv: 'Ed25519', x: base64urlEncode(AGENT_PUB) } } } }), 'bad_claims'],
      [issueToken(clock.ms, { claims: { cnf: { jwk: { kty: 'OKP', crv: 'Ed25519', alg: 'Ed25519', x: base64urlEncode(AGENT_PUB), d: 'x' } } } }), 'bad_claims'],
      [issueToken(clock.ms, { claims: { exp: 'later' } }), 'bad_claims'],
      ['not.a.token', 'malformed_token'],
    ];
    for (const [token, c] of cases) await expect(verifier.verifyToken(token), c).rejects.toEqual(code(c));
  });

  it('caches a verified token until it expires', async () => {
    const t = issueToken(clock.ms);
    await verifier.verifyToken(t);
    await verifier.verifyToken(t);
    expect(provider.jwksFetches).toBe(1);
    clock.advance(3600_000);
    await expect(verifier.verifyToken(t)).rejects.toEqual(code('token_expired'));
  });

  it('picks up a rotated key, at most once a minute', async () => {
    const seed2 = testSeed('aauth provider key 2');
    const t2 = issueToken(clock.ms, { header: { kid: 'k2' }, seed: seed2 });
    await verifier.verifyToken(issueToken(clock.ms));
    await expect(verifier.verifyToken(t2)).rejects.toEqual(code('unknown_key'));
    provider.jwks = { keys: [...(provider.jwks['keys'] as unknown[]), { kty: 'OKP', crv: 'Ed25519', kid: 'k2', x: base64urlEncode(ed25519PublicKey(seed2)) }] };
    await expect(verifier.verifyToken(t2)).rejects.toEqual(code('unknown_key'));
    clock.advance(61_000);
    await expect(verifier.verifyToken(t2)).resolves.toMatchObject({ issuer: ISSUER });
  });

  it('says the provider is unavailable when its keys cannot be read', async () => {
    provider.mode = 'down';
    await expect(verifier.verifyToken(issueToken(clock.ms))).rejects.toEqual(code('provider_unavailable'));
    provider.mode = 'ok';
    // Within 10 s a failed fetch is not tried again.
    await expect(verifier.verifyToken(issueToken(clock.ms))).rejects.toEqual(code('provider_unavailable'));
    clock.advance(10_000);
    await expect(verifier.verifyToken(issueToken(clock.ms))).resolves.toMatchObject({ issuer: ISSUER });
  });

  it('refuses metadata that names another issuer', async () => {
    const f = provider.fetch;
    const v = new AAuthVerifier({
      issuers: [ISSUER],
      now: clock.now,
      fetch: (async (input: string | URL | Request, init?: RequestInit) =>
        String(input).endsWith('aauth-agent.json') ? Response.json({ issuer: 'https://evil.test', jwks_uri: `${ISSUER}/.well-known/aauth/jwks.json` }) : f(input, init)) as typeof fetch,
    });
    await expect(v.verifyToken(issueToken(clock.ms))).rejects.toEqual(code('provider_unavailable'));
  });

  it('only accepts https issuers, unless loopback http is allowed for tests', () => {
    expect(() => new AAuthVerifier({ issuers: ['http://aauth.test'] })).toThrow();
    expect(() => new AAuthVerifier({ issuers: ['https://aauth.test/'] })).toThrow();
    expect(() => new AAuthVerifier({ issuers: [] })).toThrow();
    expect(() => new AAuthVerifier({ issuers: ['http://127.0.0.1:8787'], allowHttpLoopback: true })).not.toThrow();
  });
});

describe('verifyRequest', () => {
  it('accepts a GET and a POST signed under the token key', async () => {
    const t = issueToken(clock.ms);
    const get = await verifier.verifyRequest(signed(t, { query: 'a=1' }));
    expect(get.covered).toEqual(['@method', '@authority', '@path', '@query', 'signature-key']);
    expect(get.token.agent).toBe('aauth:badge-1533@aauth.test');
    const post = await verifier.verifyRequest(signed(t, { body: '{"x":1}' }));
    expect(post.covered).toContain('content-digest');
  });

  it('accepts the whoami coverage, the minimum AAuth asks for', async () => {
    const t = issueToken(clock.ms);
    const req = signed(t);
    expect(req.headers.get('signature-input')).toBe(`sig=("@method" "@authority" "@path" "signature-key");created=${Math.floor(clock.ms / 1000)}`);
    await expect(verifier.verifyRequest(req)).resolves.toMatchObject({ created: Math.floor(clock.ms / 1000) });
  });

  it('refuses a request that is not what was signed', async () => {
    const t = issueToken(clock.ms);
    const base = signed(t, { body: '{"x":1}' });
    const cases: [SignedRequest, string][] = [
      [{ ...base, path: '/v1/other' }, 'bad_signature'],
      [{ ...base, method: 'PUT' }, 'bad_signature'],
      [{ ...base, authority: 'notary.example.com' }, 'bad_signature'],
      [{ ...base, body: utf8('{"x":2}') }, 'digest_mismatch'],
      [signed(t, { seed: testSeed('another agent') }), 'bad_signature'],
      [signed(t, { createdS: Math.floor(clock.ms / 1000) - 61 }), 'stale_signature'],
      [signed(t, { createdS: Math.floor(clock.ms / 1000) + 61 }), 'stale_signature'],
    ];
    for (const [req, c] of cases) await expect(verifier.verifyRequest(req), c).rejects.toEqual(code(c));
  });

  it('refuses headers that are missing, malformed or not AAuth', async () => {
    const t = issueToken(clock.ms);
    const ok = signed(t, { body: '{"x":1}' });
    const withHeaders = (edit: (h: Headers) => void): SignedRequest => {
      const headers = new Headers(ok.headers);
      edit(headers);
      return { ...ok, headers };
    };
    const created = Math.floor(clock.ms / 1000);
    const cases: [SignedRequest, string][] = [
      [withHeaders((h) => h.delete('signature')), 'missing_signature'],
      [withHeaders((h) => h.set('signature-key', `sig=hwk;kty="OKP";crv="Ed25519";x="${base64urlEncode(AGENT_PUB)}"`)), 'unsupported_scheme'],
      [withHeaders((h) => h.set('signature-key', `sig=jwt;jwt="${t}", other=jwt;jwt="${t}"`)), 'malformed_signature'],
      [withHeaders((h) => h.set('signature-key', 'sig=jwt')), 'malformed_signature'],
      [withHeaders((h) => h.set('signature-input', h.get('signature-input')!.replace('sig=', 'other='))), 'malformed_signature'],
      [withHeaders((h) => h.set('signature', 'sig=:AAAA:')), 'malformed_signature'],
      [withHeaders((h) => h.set('signature-input', `sig=("@method" "@authority" "@path" "content-type" "signature-key");created=${created}`)), 'missing_components'],
      [withHeaders((h) => h.set('signature-input', `sig=("@method" "@path" "content-type" "content-digest" "signature-key");created=${created}`)), 'missing_components'],
      [withHeaders((h) => h.set('signature-input', `sig=("@method" "@authority" "@path" "@target-uri" "signature-key");created=${created}`)), 'unsupported_component'],
      [withHeaders((h) => h.set('signature-input', `sig=("@method" "@authority" "@path";req "signature-key");created=${created}`)), 'unsupported_component'],
      [withHeaders((h) => h.set('signature-input', `sig=("@method" "@method" "@authority" "@path" "signature-key");created=${created}`)), 'malformed_signature'],
      [withHeaders((h) => h.set('signature-input', 'sig=("@method" "@authority" "@path" "content-type" "content-digest" "signature-key")')), 'malformed_signature'],
      [withHeaders((h) => h.set('signature-input', `sig=("@method" "@authority" "@path" "content-type" "content-digest" "signature-key");created=${created};expires=${created - 1}`)), 'stale_signature'],
      [withHeaders((h) => h.delete('content-digest')), 'digest_mismatch'],
      [withHeaders((h) => h.set('signature-input', `sig=("@method" "@authority" "@path" "x-missing" "content-digest" "signature-key");created=${created}`)), 'missing_components'],
      [withHeaders((h) => h.set('signature-input', '(((')), 'malformed_signature'],
    ];
    for (const [req, c] of cases) await expect(verifier.verifyRequest(req), c).rejects.toEqual(code(c));
  });

  it('refuses a request whose token does not verify', async () => {
    const forged = jws({ alg: 'Ed25519', typ: 'aa-agent+jwt', kid: 'k1' }, { iss: ISSUER, dwk: 'aauth-agent.json' }, AGENT_SEED);
    await expect(verifier.verifyRequest(signed(forged))).rejects.toEqual(code('bad_token_signature'));
  });

  it('can leave content-digest optional for a body', async () => {
    const v = new AAuthVerifier({ issuers: [ISSUER], fetch: provider.fetch, now: clock.now, requireContentDigest: false });
    const t = issueToken(clock.ms);
    const req = signed(t);
    await expect(v.verifyRequest({ ...req, method: 'GET', body: utf8('x') })).resolves.toBeDefined();
    await expect(verifier.verifyRequest({ ...req, body: utf8('x') })).rejects.toEqual(code('missing_components'));
  });
});
