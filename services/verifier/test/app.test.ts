import { ed25519PublicKey, toHex } from '@opentab/codec';
import { describe, expect, it } from 'vitest';
import { createApp, type HttpOptions, MAX_BODY_BYTES } from '../src/app.js';
import { ATTESTOR_SEED, CI_SEED, makeEnv, makePresentation, termsHex, type TestEnv } from './helpers.js';

const OPTS: HttpOptions = {
  corsOrigins: ['https://opentab.example'],
  trustProxy: true,
  createPerClientPerHour: 3,
  callsPerClientPerHour: 50,
  reownProjectId: '0123456789abcdef0123456789abcdef',
};

function setup(opts: Partial<HttpOptions> = {}): { env: TestEnv; app: ReturnType<typeof createApp> } {
  const env = makeEnv();
  return { env, app: createApp(env.deps, { ...OPTS, ...opts }) };
}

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

  it('uses the last X-Forwarded-For entry only behind a trusted proxy', async () => {
    const { app } = setup({ createPerClientPerHour: 1 });
    expect((await post(app, CREATE, { ...createBody, tier: 2 }, { 'x-forwarded-for': '1.1.1.1, 203.0.113.9' })).status).toBe(422);
    // A spoofed first entry does not buy a new window.
    expect((await post(app, CREATE, { ...createBody, tier: 2 }, { 'x-forwarded-for': '2.2.2.2, 203.0.113.9' })).status).toBe(429);
    const untrusted = setup({ trustProxy: false, createPerClientPerHour: 1 });
    expect((await post(untrusted.app, CREATE, { ...createBody, tier: 2 }, { 'x-forwarded-for': '1.1.1.1' })).status).toBe(422);
    expect((await post(untrusted.app, CREATE, { ...createBody, tier: 2 }, { 'x-forwarded-for': '9.9.9.9' })).status).toBe(429);
  });

  it('allows CORS only for configured origins', async () => {
    const { app } = setup();
    const ok = await app.request(CREATE, { method: 'OPTIONS', headers: { origin: 'https://opentab.example', 'access-control-request-method': 'POST' } });
    expect(ok.headers.get('access-control-allow-origin')).toBe('https://opentab.example');
    const no = await app.request(CREATE, { method: 'OPTIONS', headers: { origin: 'https://evil.example', 'access-control-request-method': 'POST' } });
    expect(no.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('serves public config, health, metrics and 404s', async () => {
    const { app } = setup();
    const config = (await (await app.request('/config')).json()) as Record<string, unknown>;
    expect(config).toEqual({
      network: 'testnet',
      bureau: { index: '13000', subindex: '0' },
      anchorAccount: expect.any(String),
      attestorKey: toHex(ed25519PublicKey(ATTESTOR_SEED)),
      ciAttestorKey: toHex(ed25519PublicKey(CI_SEED)),
      reownProjectId: OPTS.reownProjectId,
      tiers: { individual: [0, 1], company: [0, 2] },
    });
    expect(await (await app.request('/healthz')).json()).toEqual({ ok: true });
    await post(app, CREATE, { ...createBody, tier: 2 });
    expect(await (await app.request('/metrics')).text()).toContain('opentab_verifier_');
    const missing = await app.request('/nope');
    expect([missing.status, await missing.json()]).toEqual([404, { error: 'not_found', message: 'no such endpoint' }]);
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
