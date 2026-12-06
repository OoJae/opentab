import { createHash } from 'node:crypto';
import { ed25519PublicKey, toHex } from '@opentab/codec';
import { describe, expect, it } from 'vitest';
import { createApp, type HttpOptions, MAX_BODY_BYTES, SECURITY_HEADERS } from '../src/app.js';
import { anchorsLeftToday } from '../src/flows/common.js';
import { Readiness } from '../src/readiness.js';
import { ANCHOR, ATTESTOR_SEED, CI_SEED, makeEnv, makePresentation, makeTerms, termsHex, type TestEnv } from './helpers.js';

const OPTS: HttpOptions = {
  corsOrigins: ['https://opentab.example'],
  proxyMode: 'railway',
  createPerClientPerHour: 3,
  callsPerClientPerHour: 50,
  readiness: null,
  metricsTokenSha256: null,
  commit: null,
};

function setup(opts: Partial<HttpOptions> = {}, envOpts: Parameters<typeof makeEnv>[0] = {}): { env: TestEnv; app: ReturnType<typeof createApp> } {
  const env = makeEnv(envOpts);
  return { env, app: createApp(env.deps, { ...OPTS, ...opts }) };
}

/** The node server's request environment, as seen by a handler: the TCP peer. */
const peer = (remoteAddress: string) => ({ incoming: { socket: { remoteAddress } } });

function post(app: ReturnType<typeof createApp>, path: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> {
  return Promise.resolve(
    app.request(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.7', ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }),
  );
}

const CREATE = '/verifiable-presentations/create-verification-request';
const VERIFY = '/verifiable-presentations/verify';
const ATTEST = '/consent/attest';
const createBody = { terms: termsHex(), credentialType: 'individual', tier: 1, connectionId: 'wc-topic-1' };

describe('HTTP API', () => {
  it('runs create, verify and attest end to end', async () => {
    const { env, app } = setup();
    const created = await post(app, CREATE, createBody);
    expect(created.status).toBe(200);
    const c = (await created.json()) as { verificationRequest: { transactionRef: string; context: { given: unknown[] } } };
    const vr = c.verificationRequest;
    const presentation = makePresentation(vr as never, env.cvs.vraBlocks.get(vr.transactionRef)!);
    const verified = await post(app, VERIFY, { presentation, verificationRequest: vr });
    expect(verified.status).toBe(200);
    const v = (await verified.json()) as { auditRecordId: string; anchorTransactionHash: string; result: string };
    expect(v.result).toBe('verified');
    const attested = await post(app, ATTEST, {
      terms: createBody.terms,
      presentation,
      vraTx: vr.transactionRef,
      vaaTx: v.anchorTransactionHash,
      auditRecordId: v.auditRecordId,
    });
    expect(attested.status).toBe(200);
    const a = (await attested.json()) as { tier: number; signature: string; attestorKey: string };
    expect(a.tier).toBe(1);
    expect(a.signature).toMatch(/^[0-9a-f]{128}$/);
    expect(a.attestorKey).toBe(toHex(ed25519PublicKey(ATTESTOR_SEED)));
  });

  it('returns { error, message } with the refusal status', async () => {
    const { app } = setup();
    const res = await post(app, CREATE, { ...createBody, tier: 2 });
    expect(res.status).toBe(422);
    expect(await res.json()).toEqual({ error: 'tier_not_supported', message: expect.any(String) });
  });

  it('rejects non-JSON content types, invalid JSON and unknown fields', async () => {
    const { app } = setup();
    expect((await post(app, CREATE, createBody, { 'content-type': 'text/plain' })).status).toBe(415);
    const bad = await post(app, CREATE, '{"terms":');
    expect([bad.status, ((await bad.json()) as { error: string }).error]).toEqual([400, 'invalid_json']);
    const extra = await post(app, CREATE, { ...createBody, publicInfo: { a: 1 } });
    expect(extra.status).toBe(400);
    expect(((await extra.json()) as { error: string; message: string }).message).toContain('(root)');
    const attest = await post(app, ATTEST, { terms: createBody.terms, presentation: {}, vraTx: 'x', vaaTx: 'y', auditRecordId: 'z' });
    expect(((await attest.json()) as { message: string }).message).toMatch(/vraTx.*vaaTx.*auditRecordId/);
  });

  it('caps body size (413) before parsing', async () => {
    const { app, env } = setup();
    const res = await post(app, ATTEST, { pad: 'x'.repeat(MAX_BODY_BYTES) });
    expect(res.status).toBe(413);
    expect(((await res.json()) as { error: string }).error).toBe('payload_too_large');
    expect(env.audit.readAll()).toHaveLength(0);
  });

  it('rate-limits verification requests per client', async () => {
    const { app } = setup();
    const statuses: number[] = [];
    for (let i = 0; i < 4; i++) statuses.push((await post(app, CREATE, { ...createBody, tier: 2 })).status);
    expect(statuses).toEqual([422, 422, 422, 429]);
    // Another client still has its own window.
    expect((await post(app, CREATE, { ...createBody, tier: 2 }, { 'x-forwarded-for': '198.51.100.1' })).status).toBe(422);
  });

  it('on Railway, keys each client on X-Real-IP, which Railway\'s edge sets', async () => {
    const { app } = setup({ createPerClientPerHour: 1 });
    // Railway appends its own hop to X-Forwarded-For; two clients behind the same hop keep their own windows.
    const a = { 'x-real-ip': '203.0.113.10', 'x-forwarded-for': '203.0.113.10, 100.64.0.2' };
    const b = { 'x-real-ip': '198.51.100.20', 'x-forwarded-for': '198.51.100.20, 100.64.0.2' };
    expect((await post(app, CREATE, { ...createBody, tier: 2 }, a)).status).toBe(422);
    expect((await post(app, CREATE, { ...createBody, tier: 2 }, b)).status).toBe(422);
    expect((await post(app, CREATE, { ...createBody, tier: 2 }, a)).status).toBe(429);
    expect((await post(app, CREATE, { ...createBody, tier: 2 }, b)).status).toBe(429);
    // A client cannot buy a new window with a forged X-Forwarded-For while X-Real-IP names it.
    expect((await post(app, CREATE, { ...createBody, tier: 2 }, { ...a, 'x-forwarded-for': '192.0.2.99' })).status).toBe(429);
    // Without X-Real-IP, the leftmost X-Forwarded-For entry is the client.
    expect((await post(app, CREATE, { ...createBody, tier: 2 }, { 'x-forwarded-for': '192.0.2.5, 100.64.0.2' })).status).toBe(422);
    expect((await post(app, CREATE, { ...createBody, tier: 2 }, { 'x-forwarded-for': '192.0.2.5, 100.64.0.3' })).status).toBe(429);
  });

  it('keys an IPv6 client on its /48 for verification requests (they spend anchors) and on its /64 for other calls', async () => {
    const { app } = setup({ createPerClientPerHour: 1, callsPerClientPerHour: 1 });
    expect((await post(app, CREATE, { ...createBody, tier: 2 }, { 'x-real-ip': '2001:db8:1:2::a' })).status).toBe(422);
    expect((await post(app, CREATE, { ...createBody, tier: 2 }, { 'x-real-ip': '2001:db8:1:2:ffff::b' })).status).toBe(429);
    expect((await post(app, CREATE, { ...createBody, tier: 2 }, { 'x-real-ip': '2001:db8:1:3::a' })).status).toBe(429);
    expect((await post(app, CREATE, { ...createBody, tier: 2 }, { 'x-real-ip': '2001:db8:2:3::a' })).status).toBe(422);
    const verify = { presentation: {}, verificationRequest: {} };
    expect((await post(app, VERIFY, verify, { 'x-real-ip': '2001:db8:1:2::a' })).status).not.toBe(429);
    expect((await post(app, VERIFY, verify, { 'x-real-ip': '2001:db8:1:2:ffff::b' })).status).toBe(429);
    expect((await post(app, VERIFY, verify, { 'x-real-ip': '2001:db8:1:3::a' })).status).not.toBe(429);
  });

  it('behind Caddy uses the last X-Forwarded-For entry; with no proxy, the socket peer', async () => {
    const { app } = setup({ proxyMode: 'caddy', createPerClientPerHour: 1 });
    expect((await post(app, CREATE, { ...createBody, tier: 2 }, { 'x-forwarded-for': '1.1.1.1, 203.0.113.9' })).status).toBe(422);
    // A spoofed first entry does not buy a new window.
    expect((await post(app, CREATE, { ...createBody, tier: 2 }, { 'x-forwarded-for': '2.2.2.2, 203.0.113.9' })).status).toBe(429);
    // Caddy does not set X-Real-IP; a client-sent one is ignored in this mode.
    expect((await post(app, CREATE, { ...createBody, tier: 2 }, { 'x-forwarded-for': '203.0.113.9', 'x-real-ip': '8.8.8.8' })).status).toBe(429);
    const untrusted = setup({ proxyMode: 'none', createPerClientPerHour: 1 });
    expect((await post(untrusted.app, CREATE, { ...createBody, tier: 2 }, { 'x-forwarded-for': '1.1.1.1' })).status).toBe(422);
    expect((await post(untrusted.app, CREATE, { ...createBody, tier: 2 }, { 'x-forwarded-for': '9.9.9.9', 'x-real-ip': '9.9.9.9' })).status).toBe(429);
  });

  it('takes a client\'s limit only once the body parsed, so junk spends nothing', async () => {
    const { app } = setup({ createPerClientPerHour: 1, callsPerClientPerHour: 1 });
    for (let i = 0; i < 20; i++) {
      expect((await post(app, CREATE, '{"terms":')).status).toBe(400);
      expect((await post(app, CREATE, { ...createBody, terms: 'zz' })).status).toBe(400);
      expect((await post(app, VERIFY, { junk: 1 })).status).toBe(400);
    }
    expect((await post(app, CREATE, { ...createBody, tier: 2 })).status).toBe(422);
    expect((await post(app, CREATE, { ...createBody, tier: 2 })).status).toBe(429);
    expect((await post(app, VERIFY, { presentation: {}, verificationRequest: {} })).status).not.toBe(429);
    expect((await post(app, VERIFY, { presentation: {}, verificationRequest: {} })).status).toBe(429);
  });

  it('caps verification requests per owner and per terms from one client address', async () => {
    const { app } = setup({ createPerClientPerHour: 100 }, { createPerOwnerPerHour: 3, createPerTermsPerHour: 2 });
    const from = (i: number) => ({ 'x-real-ip': `203.0.113.${i}` });
    const other = { ...createBody, terms: termsHex(makeTerms({ lineLimit: 7_000_000n })) };
    const third = { ...createBody, terms: termsHex(makeTerms({ lineLimit: 8_000_000n })) };
    expect((await post(app, CREATE, createBody, from(1))).status).toBe(200);
    expect((await post(app, CREATE, createBody, from(1))).status).toBe(200);
    // These terms have had their two requests this hour from this address.
    const terms = await post(app, CREATE, createBody, from(1));
    expect([terms.status, ((await terms.json()) as { error: string; message: string }).message]).toEqual([429, expect.stringContaining('line terms')]);
    expect((await post(app, CREATE, other, from(1))).status).toBe(200);
    // The owner has had its three from this address.
    const owner = await post(app, CREATE, third, from(1));
    expect([owner.status, ((await owner.json()) as { error: string; message: string }).message]).toEqual([429, expect.stringContaining('owner account')]);
    // Another address has quotas of its own.
    expect((await post(app, CREATE, third, from(2))).status).toBe(200);
  });

  it("requests from other addresses naming an owner (the terms are unsigned) never use up the owner's own quota", async () => {
    const { app, env } = setup({ createPerClientPerHour: 10 }, { createPerOwnerPerHour: 3, createPerTermsPerHour: 2 });
    // Two attacker addresses send junk terms naming the owner, each with a new line limit, until refused.
    let junk = 0;
    for (const ip of ['198.51.100.1', '198.51.100.2']) {
      for (let i = 0; i < 10; i++) {
        const body = { ...createBody, terms: termsHex(makeTerms({ lineLimit: BigInt(1_000_000 + 1_000 * ++junk) })) };
        await post(app, CREATE, body, { 'x-real-ip': ip });
      }
    }
    // The owner's own request still goes through.
    expect((await post(app, CREATE, createBody, { 'x-real-ip': '203.0.113.50' })).status).toBe(200);
    expect(env.cvs.created.length).toBe(7);
  });

  it('caps verification requests per client per day, an IPv6 client by its /48', async () => {
    const { app } = setup({ createPerClientPerHour: 100, createPerClientPerDay: 2 });
    const body = (n: number) => ({ ...createBody, terms: termsHex(makeTerms({ lineLimit: BigInt(1_000_000 + n) })) });
    expect((await post(app, CREATE, body(1), { 'x-real-ip': '2001:db8:5:1::1' })).status).toBe(200);
    expect((await post(app, CREATE, body(2), { 'x-real-ip': '2001:db8:5:2::1' })).status).toBe(200);
    // Another /64 of the same /48 is the same client.
    expect((await post(app, CREATE, body(3), { 'x-real-ip': '2001:db8:5:3::1' })).status).toBe(429);
    expect((await post(app, CREATE, body(4), { 'x-real-ip': '2001:db8:6:3::1' })).status).toBe(200);
  });

  it('offers T0 only by default: /config lists it, and T1/T2 are refused', async () => {
    const { app, env } = setup({}, { settings: { offeredTiers: [0] } });
    const config = (await (await app.request('/config')).json()) as { tiers: unknown };
    expect(config.tiers).toEqual({ individual: [0], company: [0] });
    const t1 = await post(app, CREATE, createBody);
    expect([t1.status, ((await t1.json()) as { error: string }).error]).toEqual([422, 'tier_not_offered']);
    // A tier the type does not have stays tier_not_supported.
    expect(((await (await post(app, CREATE, { ...createBody, tier: 2 })).json()) as { error: string }).error).toBe('tier_not_supported');
    expect((await post(app, CREATE, { ...createBody, tier: 0 })).status).toBe(200);
    expect(env.cvs.created).toHaveLength(1);
  });

  it('allows CORS only for configured origins', async () => {
    const { app } = setup();
    const ok = await app.request(CREATE, { method: 'OPTIONS', headers: { origin: 'https://opentab.example', 'access-control-request-method': 'POST' } });
    expect(ok.headers.get('access-control-allow-origin')).toBe('https://opentab.example');
    const no = await app.request(CREATE, { method: 'OPTIONS', headers: { origin: 'https://evil.example', 'access-control-request-method': 'POST' } });
    expect(no.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('serves public config, health and 404s', async () => {
    const { app } = setup();
    const config = (await (await app.request('/config')).json()) as Record<string, unknown>;
    expect(config).toEqual({
      network: 'testnet',
      bureau: { index: '13000', subindex: '0' },
      anchorAccount: expect.any(String),
      attestorKey: toHex(ed25519PublicKey(ATTESTOR_SEED)),
      ciAttestorKey: toHex(ed25519PublicKey(CI_SEED)),
      tiers: { individual: [0, 1], company: [0, 2] },
    });
    // No WalletConnect id (MIS-11): the consent page has no mobile path.
    expect(config).not.toHaveProperty('reownProjectId');
    expect(await (await app.request('/healthz')).json()).toEqual({ ok: true, status: 'ok', alarms: [] });
    const missing = await app.request('/nope');
    expect([missing.status, await missing.json()]).toEqual([404, { error: 'not_found', message: 'no such endpoint' }]);
  });

  it('reports readiness on /healthz: 200 degraded, with the alarm named, when a dependency fails', async () => {
    const env = makeEnv();
    const clock = { now: 0 };
    const readiness = new Readiness(
      { cvs: () => env.cvs.health(), keyd: null, anchorBalance: () => env.chain.accountBalance(ANCHOR) },
      { anchorAccount: ANCHOR, lowFloatMicroCcd: 200_000_000n, now: () => clock.now, cacheMs: 0 },
    );
    const app = createApp(env.deps, { ...OPTS, readiness });
    const health = async (): Promise<[number, Record<string, unknown>]> => {
      const res = await app.request('/healthz');
      return [res.status, (await res.json()) as Record<string, unknown>];
    };
    expect(await health()).toEqual([200, expect.objectContaining({ ok: true, status: 'ok', alarms: [], cvs: 'ok', keyd: 'not_used' })]);
    env.cvs.healthy = false;
    expect(await health()).toEqual([200, expect.objectContaining({ status: 'degraded', alarms: ['cvs_unreachable'], cvs: 'unreachable' })]);
    env.cvs.healthy = true;
    env.chain.balances.set(ANCHOR, 150_000_000n);
    const [, low] = await health();
    expect(low).toMatchObject({ status: 'degraded', alarms: ['anchor_low_float'] });
    expect(low['anchor']).toEqual({
      address: ANCHOR,
      balanceMicroCcd: '150000000',
      balanceReadAt: new Date(0).toISOString(),
      lowFloatMicroCcd: '200000000',
      lowFloat: true,
    });
    env.chain.balances.delete(ANCHOR);
    // A failed read reuses the last balance for 5 minutes, then the balance is unknown.
    expect(await health()).toEqual([200, expect.objectContaining({ status: 'degraded', alarms: ['anchor_low_float'] })]);
    clock.now = 300_001;
    expect(await health()).toEqual([200, expect.objectContaining({ status: 'degraded', alarms: ['anchor_balance_unknown'] })]);
  });

  it('reports a used-up daily anchor budget on /healthz, since no line can open until it resets', async () => {
    const env = makeEnv({ anchorsPerDay: 1 });
    const readiness = new Readiness(
      { cvs: () => env.cvs.health(), keyd: null, anchorBalance: () => env.chain.accountBalance(ANCHOR), anchorsLeftToday: () => anchorsLeftToday(env.deps) },
      { anchorAccount: ANCHOR, lowFloatMicroCcd: 200_000_000n, now: env.deps.now, cacheMs: 0 },
    );
    const app = createApp(env.deps, { ...OPTS, readiness });
    expect(await (await app.request('/healthz')).json()).toMatchObject({ status: 'ok', alarms: [] });
    expect((await post(app, CREATE, createBody)).status).toBe(200);
    const refused = await post(app, CREATE, createBody, { 'x-real-ip': '198.51.100.9' });
    expect([refused.status, ((await refused.json()) as { error: string }).error]).toEqual([429, 'anchor_budget_exhausted']);
    expect(await (await app.request('/healthz')).json()).toMatchObject({ status: 'degraded', alarms: ['anchor_budget_exhausted'] });
  });

  it('reports the build commit on /healthz when it is known', async () => {
    const { app } = setup({ commit: '41b8883c0ffee' });
    expect(await (await app.request('/healthz')).json()).toEqual({ ok: true, commit: '41b8883c0ffee', status: 'ok', alarms: [] });
    const env = makeEnv();
    const readiness = new Readiness(
      { cvs: () => env.cvs.health(), keyd: null, anchorBalance: () => env.chain.accountBalance(ANCHOR) },
      { anchorAccount: ANCHOR, lowFloatMicroCcd: 200_000_000n, now: () => 0 },
    );
    const withReadiness = createApp(env.deps, { ...OPTS, readiness, commit: 'abcdef0' });
    expect(await (await withReadiness.request('/healthz')).json()).toMatchObject({ ok: true, commit: 'abcdef0', status: 'ok' });
  });

  it('serves /metrics to a loopback peer or the metrics token only', async () => {
    const token = 'metrics-token-0123456789';
    const { app } = setup({ metricsTokenSha256: createHash('sha256').update(token).digest() });
    await post(app, CREATE, { ...createBody, tier: 2 });
    const metrics = (headers: Record<string, string>, env?: unknown) => app.request('/metrics', { headers }, env as never);
    const outside = await metrics({}, peer('203.0.113.7'));
    expect([outside.status, await outside.json()]).toEqual([404, { error: 'not_found', message: 'no such endpoint' }]);
    expect((await metrics({})).status).toBe(404);
    expect((await metrics({ authorization: 'Bearer wrong' }, peer('203.0.113.7'))).status).toBe(404);
    // A proxy header naming loopback does not count: only the socket's peer does.
    expect((await metrics({ 'x-real-ip': '127.0.0.1', 'x-forwarded-for': '127.0.0.1' }, peer('203.0.113.7'))).status).toBe(404);
    // A reverse proxy on the same host connects from loopback but names its client: not loopback.
    for (const forwarded of [{ 'x-forwarded-for': '203.0.113.50' }, { 'x-real-ip': '203.0.113.50' }, { forwarded: 'for=203.0.113.50' }]) {
      expect((await metrics(forwarded, peer('127.0.0.1'))).status).toBe(404);
      expect((await metrics({ ...forwarded, authorization: `Bearer ${token}` }, peer('127.0.0.1'))).status).toBe(200);
    }
    for (const res of [await metrics({}, peer('127.0.0.1')), await metrics({}, peer('::ffff:127.0.0.1')), await metrics({ authorization: `Bearer ${token}` }, peer('203.0.113.7'))]) {
      expect(res.status).toBe(200);
      expect(await res.text()).toContain('opentab_verifier_');
    }
    const noToken = setup();
    expect((await noToken.app.request('/metrics', { headers: { authorization: `Bearer ${token}` } }, peer('203.0.113.7') as never)).status).toBe(404);
  });

  it('sends HSTS and nosniff on every answer', async () => {
    const { app } = setup();
    const answers = [
      await app.request('/config'),
      await app.request('/healthz'),
      await app.request('/nope'),
      await post(app, CREATE, '{"terms":'),
      await post(app, ATTEST, { pad: 'x'.repeat(MAX_BODY_BYTES) }),
      await app.request(CREATE, { method: 'OPTIONS', headers: { origin: 'https://opentab.example', 'access-control-request-method': 'POST' } }),
    ];
    for (const res of answers) {
      expect(res.headers.get('strict-transport-security')).toBe(SECURITY_HEADERS['strict-transport-security']);
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    }
  });

  it('answers 500 without details for unexpected errors and logs only the error name', async () => {
    const { app, env } = setup();
    env.cvs.createVerificationRequest = async () => {
      throw new TypeError('secret detail');
    };
    const res = await post(app, CREATE, createBody);
    expect([res.status, await res.json()]).toEqual([500, { error: 'internal_error', message: 'internal error' }]);
    expect(env.logger.lines.join('\n')).not.toContain('secret detail');
  });
});
