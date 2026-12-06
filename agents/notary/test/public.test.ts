import { createHash } from 'node:crypto';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { encodeAgentCard, loadCardSet, parseAgentCard, silentLogger } from '@opentab/agent-kit';
import {
  base64urlEncode,
  cardKid,
  cardProtected,
  cardSigningInput,
  ed25519KeyId,
  ed25519PublicKey,
  ed25519Sign,
  TESTNET_CAIP2,
  TESTNET_CIS8,
  toHex,
  withCardSignature,
} from '@opentab/codec';
import { CCD_TAB_EXTENSION_URI, HANDSHAKE_PATH } from '@opentab/handshake';
import { externalKeyId, MAX_SIGNER_READS, RateLimitedError, serializeExternalKeyId } from '@opentab/registry';
import { describe, expect, it } from 'vitest';
import { addressKey, clientKey, createNotaryPublic, type HostedBadgeCheck, ipv6Key, type NotaryPublicOptions, notaryCard, proxyModeOf, RULE_IDS, TtlCache } from '../src/index.js';
import { AGENT_URI, agentView, FakeChain, FakeHost, goodCardBytes, goodCardJson, legacyCardJson, sha, utf8 } from './fixtures.js';

const BASE = 'https://notary.opentab.example';
const card = notaryCard({ publicBaseUrl: BASE, bureau: { index: 13064n, subindex: 0n } });

function app(over: Partial<NotaryPublicOptions> = {}) {
  const chain = new FakeChain();
  const host = new FakeHost();
  return { chain, host, app: createNotaryPublic({ log: silentLogger, card, publicBaseUrl: BASE, chain, fetchCard: host.fetch, hosted: null, repair: null, ...over }) };
}

function post(a: ReturnType<typeof app>['app'], path: string, body: unknown) {
  return a.request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
}

function a2a(a: ReturnType<typeof app>['app'], skillId: string, parts: unknown[]) {
  return a.request('/a2a/v1', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'A2A-Version': '1.0' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'SendMessage', params: { message: { messageId: 'm1', role: 'ROLE_USER', parts }, metadata: { skillId } } }),
  });
}

describe('Notary public app: free routes', () => {
  it('serves the catalog, the rules, health and the card', async () => {
    const { app: a } = app();
    expect(await (await a.request('/v1/catalog')).json()).toMatchObject({ name: 'Notary', baseUrl: BASE });
    const rules = (await (await a.request('/v1/rules')).json()) as { rules: { id: string }[] };
    expect(rules.rules.map((r) => r.id)).toEqual(RULE_IDS);
    expect((await a.request('/healthz')).status).toBe(200);
    expect((await a.request(`/cards/${sha(card)}.json`)).status).toBe(200);
  });

  it('lints by token, by card and as a draft, answering pass/fail and rule ids only', async () => {
    const { app: a } = app();
    const byToken = (await (await post(a, '/v1/lint', { token: '5' })).json()) as Record<string, unknown>;
    expect(byToken).toEqual({ pass: true, mode: 'token', failed: [], warnings: [], signature: 'unsigned' });
    const legacy = await (await post(a, '/v1/lint', { card: legacyCardJson() })).json();
    // Its `signatures` entry names no key (no kid): Notary cannot check it, and does not fail the card for it.
    expect(legacy).toMatchObject({ pass: false, mode: 'card', signature: 'unverifiable', failed: expect.arrayContaining(['a2a.schema', 'url.https', 'badge.embedding']) });
    expect((legacy as { failed: string[] }).failed).not.toContain('card.signature');
    const draft = await (await post(a, '/v1/lint', { token: '5', card: new TextDecoder().decode(goodCardBytes()) })).json();
    expect(draft).toMatchObject({ pass: true, mode: 'draft' });
  });

  it('reads CIS-8 for the key that signed a card, and answers 503 when it cannot', async () => {
    const seed = createHash('sha256').update('opentab test-only seed: notary public signer').digest();
    const keyId = ed25519KeyId(ed25519PublicKey(seed));
    const base = goodCardJson();
    const prot = cardProtected(cardKid({ chain: TESTNET_CAIP2, cis8: TESTNET_CIS8, keyId }));
    const bytes = utf8(JSON.stringify(withCardSignature(base, { protected: prot, signature: base64urlEncode(ed25519Sign(cardSigningInput(prot, base), seed)) })));
    // The key binding changes between lints of the same pinned card: answers are not kept here (a
    // kept answer is keyed by the registry record and would not see the CIS-8 change for 60 s).
    const { app: a, chain, host } = app({ freeCacheTtlMs: 0 });
    host.files.set(AGENT_URI, bytes);
    chain.agent = agentView({ metadataHash: sha(bytes) });
    const key = externalKeyId(keyId.namespace, keyId.keyType, keyId.publicKey);
    expect(await (await post(a, '/v1/lint', { token: '5' })).json()).toMatchObject({ pass: false, signature: 'invalid', failed: ['card.signature'] });
    chain.keys.set(toHex(serializeExternalKeyId(key)), { owner: agentView().ownerAccount, externalKey: key, proofScheme: 'solana-ed25519', metadata: [], status: 'Active', lastUpdated: 0n });
    expect(await (await post(a, '/v1/lint', { token: '5' })).json()).toEqual({ pass: true, mode: 'token', failed: [], warnings: [], signature: 'signed' });
    // A token id typed as a JSON number is the same request.
    expect(await (await post(a, '/v1/lint', { token: 5 })).json()).toEqual({ pass: true, mode: 'token', failed: [], warnings: [], signature: 'signed' });
    chain.ownerOfKey = async () => {
      throw new Error('UNAVAILABLE');
    };
    const down = await post(a, '/v1/lint', { token: '5' });
    expect(down.status).toBe(503);
    expect(await down.json()).toMatchObject({ error: 'chain_unavailable' });
  });

  it('reads CIS-8 for a few signing keys at most, and none when no owner is known', async () => {
    const signedBy16 = (base: Record<string, unknown>): Record<string, unknown> => {
      let card = base;
      for (let i = 0; i < 16; i++) {
        const seed = createHash('sha256').update(`opentab test-only seed: notary throwaway ${i}`).digest();
        const prot = cardProtected(cardKid({ chain: TESTNET_CAIP2, cis8: TESTNET_CIS8, keyId: ed25519KeyId(ed25519PublicKey(seed)) }));
        card = withCardSignature(card, { protected: prot, signature: base64urlEncode(ed25519Sign(cardSigningInput(prot, card), seed)) });
      }
      return card;
    };
    const bytes = utf8(JSON.stringify(signedBy16(goodCardJson())));
    const { app: a, chain, host } = app();
    host.files.set(AGENT_URI, bytes);
    chain.agent = agentView({ metadataHash: sha(bytes) });
    let reads = 0;
    chain.ownerOfKey = async () => {
      reads++;
      return null;
    };
    expect(await (await post(a, '/v1/lint', { token: '5' })).json()).toMatchObject({ pass: false, signature: 'invalid', failed: ['card.signature'] });
    expect(reads).toBe(MAX_SIGNER_READS);
    // An inline card without a badge names no owner: nothing to check its signers against, nothing read.
    reads = 0;
    const noBadge = signedBy16(goodCardJson({ capabilities: { streaming: false } }));
    expect(await (await post(a, '/v1/lint', { card: noBadge })).json()).toMatchObject({ signature: 'unchecked' });
    expect(reads).toBe(0);
  });

  it('validates lint requests', async () => {
    const { app: a } = app();
    for (const body of [{}, { token: 'abc' }, { card: 5 }, { token: '5', extra: 1 }, { card: 'x' }, { token: -1 }, { token: 1.5 }, { token: 2 ** 53 }, { token: '05' }])
      expect((await post(a, '/v1/lint', body)).status, JSON.stringify(body)).toBe(400);
    expect((await a.request('/v1/lint', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{}' })).status).toBe(415);
    expect((await a.request('/v1/lint', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{' })).status).toBe(400);
    expect((await post(a, '/v1/lint', { card: 'x'.repeat(300_000) })).status).toBe(413);
  });

  it('answers 503 when the chain is down and 429 when free checks are busy', async () => {
    const down = app();
    down.chain.down = true;
    expect(await (await post(down.app, '/v1/lint', { token: '5' })).json()).toMatchObject({ error: 'chain_unavailable' });
    const busy = app({ freeConcurrency: 1 });
    let release!: () => void;
    busy.chain.agentOf = async () => {
      await new Promise<void>((r) => (release = r));
      return agentView();
    };
    const first = post(busy.app, '/v1/lint', { token: '5' });
    await new Promise((r) => setTimeout(r, 10));
    expect((await post(busy.app, '/v1/lint', { token: '5' })).status).toBe(429);
    release();
    expect((await first).status).toBe(200);
  });

  it('rechecks a token with the local lint and the hosted check-badge', async () => {
    const hosted: HostedBadgeCheck = async () => ({ badgeValid: true, issues: [] });
    const { app: a } = app({ hosted });
    expect(await (await a.request('/v1/recheck/5', { method: 'POST' })).json()).toMatchObject({ token: '5', lint: { pass: true }, hosted: { badgeValid: true }, hostedError: null });
    const limited = app({
      hosted: async () => {
        throw new RateLimitedError(5_000);
      },
    });
    expect(await (await limited.app.request('/v1/recheck/5', { method: 'POST' })).json()).toMatchObject({ hosted: null, hostedError: 'rate limited; try again later' });
    const none = app();
    expect(await (await none.app.request('/v1/recheck/5', { method: 'POST' })).json()).toMatchObject({ hosted: null, hostedError: 'not configured' });
    expect((await none.app.request('/v1/recheck/x', { method: 'POST' })).status).toBe(400);
  });

  it('reports a badge that went from failing to passing after the owner pinned the repair', async () => {
    const { app: a, chain, host } = app();
    const legacy = utf8(JSON.stringify(legacyCardJson()));
    host.files.set(AGENT_URI, legacy);
    chain.agent = agentView({ metadataHash: sha(legacy) });
    expect(await (await a.request('/v1/recheck/5', { method: 'POST' })).json()).toMatchObject({ lint: { pass: false } });
    host.files.set(AGENT_URI, goodCardBytes());
    chain.agent = agentView();
    expect(await (await a.request('/v1/recheck/5', { method: 'POST' })).json()).toMatchObject({ lint: { pass: true } });
  });
});

describe('Notary public app: free checks per client, cached', () => {
  const from = (a: ReturnType<typeof app>['app'], ip: string, path: string, body?: unknown) =>
    a.request(path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-real-ip': ip }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

  it("gives each client its own slots: one client's stalled lints do not turn others away", async () => {
    const { app: a, chain } = app({ proxyMode: 'railway' });
    const held: (() => void)[] = [];
    let calls = 0;
    chain.agentOf = async () => {
      calls++;
      if (calls <= 2) await new Promise<void>((r) => held.push(r));
      return agentView();
    };
    const first = from(a, '198.51.100.1', '/v1/lint', { token: '5' });
    const second = from(a, '198.51.100.1', '/v1/lint', { token: '5' });
    while (held.length < 2) await new Promise((r) => setTimeout(r, 1));
    // The stalled client is at its two slots; another client is served at once.
    expect((await from(a, '198.51.100.1', '/v1/lint', { token: '5' })).status).toBe(429);
    expect((await from(a, '198.51.100.1', '/v1/recheck/5')).status).toBe(429);
    expect((await from(a, '203.0.113.9', '/v1/lint', { token: '5' })).status).toBe(200);
    for (const r of held) r();
    expect([(await first).status, (await second).status]).toEqual([200, 200]);
  });

  it('reads X-Real-IP only when a proxy is trusted: off Railway a client cannot pick its own slots', async () => {
    const { app: a, chain } = app();
    const held: (() => void)[] = [];
    chain.agentOf = async () => {
      await new Promise<void>((r) => held.push(r));
      return agentView();
    };
    // Without a trusted proxy every request here comes from the same socket, whatever X-Real-IP says.
    const runs = [from(a, '198.51.100.1', '/v1/lint', { token: '5' }), from(a, '198.51.100.2', '/v1/lint', { token: '6' })];
    while (held.length < 2) await new Promise((r) => setTimeout(r, 1));
    expect((await from(a, '198.51.100.3', '/v1/lint', { token: '7' })).status).toBe(429);
    for (const r of held) r();
    expect((await Promise.all(runs)).map((r) => r.status)).toEqual([200, 200]);
  });

  it("reads the client as the Bureau does: X-Real-IP, else X-Forwarded-For, behind Railway's edge; the last hop behind a proxy", () => {
    const ctx = (headers: Record<string, string>, remoteAddress = '10.0.0.9') =>
      ({ req: { header: (n: string) => headers[n.toLowerCase()] }, env: { incoming: { socket: { remoteAddress } } } }) as unknown as Parameters<typeof clientKey>[0];
    expect(clientKey(ctx({ 'x-real-ip': '198.51.100.7', 'x-forwarded-for': '203.0.113.1' }), 'railway')).toBe('198.51.100.7');
    expect(clientKey(ctx({ 'x-forwarded-for': '203.0.113.1, 10.0.0.2' }), 'railway')).toBe('203.0.113.1');
    expect(clientKey(ctx({}), 'railway')).toBe('private:10.0.0.9');
    expect(clientKey(ctx({ 'x-real-ip': '198.51.100.7', 'x-forwarded-for': '203.0.113.1, 198.51.100.8' }), 'last-hop')).toBe('198.51.100.8');
    expect(clientKey(ctx({ 'x-real-ip': '198.51.100.7' }), 'off')).toBe('10.0.0.9');
    expect(clientKey(ctx({ 'x-real-ip': '2001:db8:1:2::1' }), 'railway')).toBe('2001:db8:1:2::/64');
    expect(proxyModeOf(undefined, {})).toBe('off');
    expect(proxyModeOf(undefined, { RAILWAY_PRIVATE_DOMAIN: 'notary.railway.internal' })).toBe('railway');
  });

  it('keys IPv6 clients on their /64, and IPv4 clients on their address', () => {
    expect(ipv6Key('2001:db8:1:2::1')).toBe('2001:db8:1:2::/64');
    expect(ipv6Key('2001:0db8:0001:0002:ffff:ffff:ffff:ffff')).toBe('2001:db8:1:2::/64');
    expect(ipv6Key('::ffff:198.51.100.7')).toBe('198.51.100.7');
    expect(ipv6Key('198.51.100.7')).toBeNull();
    expect(ipv6Key('1:2:3')).toBeNull();
    expect(addressKey(' 198.51.100.7 ')).toBe('198.51.100.7');
    expect(addressKey('[2001:db8:1:2::9]')).toBe('2001:db8:1:2::/64');
    expect(addressKey('x'.repeat(100))).toHaveLength(64);
  });

  it('keeps a lint by the registry record and the card for a while, and a new pin is a new lint', async () => {
    let now = 0;
    const { app: a, chain, host } = app({ now: () => now });
    expect(await (await post(a, '/v1/lint', { token: '5' })).json()).toMatchObject({ pass: true });
    expect(await (await post(a, '/v1/lint', { token: '5' })).json()).toMatchObject({ pass: true });
    expect(host.fetched).toHaveLength(1);
    // The owner pins another card: another registry record, so the card is fetched again.
    const legacy = utf8(JSON.stringify(legacyCardJson()));
    host.files.set(AGENT_URI, legacy);
    chain.agent = agentView({ metadataHash: sha(legacy) });
    expect(await (await post(a, '/v1/lint', { token: '5' })).json()).toMatchObject({ pass: false });
    expect(host.fetched).toHaveLength(2);
    // An inline card is part of the key.
    await post(a, '/v1/lint', { token: '5', card: goodCardJson() });
    await post(a, '/v1/lint', { token: '5', card: goodCardJson({ description: 'Another draft.' }) });
    expect(host.fetched).toHaveLength(2);
    now += 60_000;
    await post(a, '/v1/lint', { token: '5' });
    expect(host.fetched).toHaveLength(3);
  });

  it('shares one computation between identical lints in flight', async () => {
    const real = new FakeHost().fetch;
    let release!: () => void;
    let fetches = 0;
    const stalled = new Promise<void>((r) => (release = r));
    const counted: typeof real = async (uri) => {
      fetches++;
      await stalled;
      return real(uri);
    };
    const shared = app({ fetchCard: counted, proxyMode: 'railway' });
    const runs = ['198.51.100.1', '198.51.100.2', '198.51.100.3'].map((ip) => from(shared.app, ip, '/v1/lint', { token: '5' }));
    while (fetches === 0) await new Promise((r) => setTimeout(r, 1));
    await new Promise((r) => setTimeout(r, 5));
    release();
    expect((await Promise.all(runs)).map((r) => r.status)).toEqual([200, 200, 200]);
    expect(fetches).toBe(1);
  });

  it('keeps a recheck by the registry record, so the hosted check-badge is asked once', async () => {
    let asked = 0;
    const hosted: HostedBadgeCheck = async () => {
      asked++;
      return { badgeValid: true, issues: [] };
    };
    const { app: a, chain } = app({ hosted });
    await a.request('/v1/recheck/5', { method: 'POST' });
    await a.request('/v1/recheck/5', { method: 'POST' });
    expect(asked).toBe(1);
    chain.agent = agentView({ metadataHash: 'ef'.repeat(32) });
    await a.request('/v1/recheck/5', { method: 'POST' });
    expect(asked).toBe(2);
  });

  it('does not keep a failed check', async () => {
    const { app: a, chain } = app();
    chain.down = true;
    expect((await post(a, '/v1/lint', { token: '5' })).status).toBe(503);
    chain.down = false;
    expect((await post(a, '/v1/lint', { token: '5' })).status).toBe(200);
    const cache = new TtlCache<string>({ ttlMs: 1_000, size: 2 });
    await expect(cache.get('k', async () => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
    expect(await cache.get('k', async () => null)).toBeNull();
    expect(cache.size).toBe(0);
    expect(await cache.get('k', async () => 'v')).toBe('v');
    expect(await cache.get('k', async () => 'w')).toBe('v');
  });
});

describe('Notary A2A skills', () => {
  it('admits A2A lints apart from HTTP lints: stalled A2A lints of one caller turn neither HTTP clients nor other A2A callers away', async () => {
    const { app: a, chain } = app({ proxyMode: 'railway' });
    const held: (() => void)[] = [];
    let calls = 0;
    chain.agentOf = async () => {
      calls++;
      if (calls <= 2) await new Promise<void>((r) => held.push(r));
      return agentView();
    };
    const lint = (token: string, ip: string) =>
      a.request('/a2a/v1', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'A2A-Version': '1.0', 'x-real-ip': ip },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'SendMessage', params: { message: { messageId: 'm1', role: 'ROLE_USER', parts: [{ data: { token } }] }, metadata: { skillId: 'lint' } } }),
      });
    const stalled = [lint('5', '198.51.100.1'), lint('6', '198.51.100.1')];
    while (held.length < 2) await new Promise((r) => setTimeout(r, 1));
    const other = (await (await lint('7', '203.0.113.9')).json()) as { result?: { message: { parts: { data?: { mode: string } }[] } }; error?: unknown };
    expect(other.error).toBeUndefined();
    expect(other.result?.message.parts.find((p) => p.data !== undefined)?.data?.mode).toBe('token');
    expect((await post(a, '/v1/lint', { token: '8' })).status).toBe(200);
    for (const r of held) r();
    expect((await Promise.all(stalled)).map((r) => r.status)).toEqual([200, 200]);
  });

  it('lets A2A lints take at most FREE_CONCURRENCY slots, and none of the HTTP routes\'', async () => {
    const { app: a, chain } = app({ freeConcurrency: 1 });
    let release!: () => void;
    let calls = 0;
    chain.agentOf = async () => {
      calls++;
      if (calls === 1) await new Promise<void>((r) => (release = r));
      return agentView();
    };
    const first = a2a(a, 'lint', [{ data: { token: '5' } }]);
    while (calls === 0) await new Promise((r) => setTimeout(r, 1));
    const busy = (await (await a2a(a, 'lint', [{ data: { token: '6' } }])).json()) as { error?: { message: string } };
    expect(busy.error?.message).toContain('busy');
    expect((await post(a, '/v1/lint', { token: '7' })).status).toBe(200);
    release();
    expect((await first).status).toBe(200);
  });

  it('lints a card sent as a data part or as text, and a token', async () => {
    const { app: a } = app();
    const asData = (await (await a2a(a, 'lint', [{ data: { card: goodCardJson() } }])).json()) as { result: { message: { parts: { data?: { pass: boolean } }[] } } };
    expect(asData.result.message.parts.find((p) => p.data !== undefined)?.data?.pass).toBe(true);
    const asText = (await (await a2a(a, 'lint', [{ text: JSON.stringify(legacyCardJson()) }])).json()) as { result: { message: { parts: { text?: string }[] } } };
    expect(asText.result.message.parts[0]?.text).toContain('fails');
    const byToken = (await (await a2a(a, 'lint', [{ data: { token: '5' } }])).json()) as { result: { message: { parts: { data?: { mode: string } }[] } } };
    expect(byToken.result.message.parts.find((p) => p.data !== undefined)?.data?.mode).toBe('token');
  });

  it('refuses unusable lint input with INVALID_PARAMS', async () => {
    const { app: a } = app();
    const res = (await (await a2a(a, 'lint', [{ data: { nonsense: true } }])).json()) as { error?: { code: number } };
    expect(res.error?.code).toBe(-32602);
  });

  it('answers repair with how to buy it', async () => {
    const { app: a } = app();
    const res = (await (await a2a(a, 'repair', [{ text: 'repair agent 5' }])).json()) as { result: { message: { parts: { text?: string; data?: { paid: boolean } }[] } } };
    expect(res.result.message.parts[0]?.text).toContain('/v1/repair');
    expect(res.result.message.parts.find((p) => p.data !== undefined)?.data?.paid).toBe(true);
  });

  it("also serves A2A at the card's own interface path", async () => {
    const parsed = parseAgentCard(card);
    if (!parsed.ok) throw new Error('card');
    const onboarded = encodeAgentCard({ ...parsed.card, supportedInterfaces: [{ url: `${BASE}/a2a`, protocolBinding: 'JSONRPC', protocolVersion: '1.0' }] });
    const { app: a } = app({ card: onboarded });
    const res = await a.request('/a2a', { method: 'POST', headers: { 'content-type': 'application/json', 'A2A-Version': '1.0' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'SendMessage', params: { message: { messageId: 'm', role: 'ROLE_USER', parts: [{ text: 'x' }] }, metadata: { skillId: 'repair' } } }) });
    expect(res.status).toBe(200);
  });
});

describe('Notary edge to tab-gate', () => {
  it('forwards only the tab-paid bulk lint and the tab routes', async () => {
    const seen: string[] = [];
    const { app: a } = app({
      gate: {
        url: 'http://tab-gate-notary.internal:8403',
        fetch: async (input, init) => {
          const req = new Request(input, init);
          seen.push(`${req.method} ${new URL(req.url).pathname}`);
          return new Response('{}', { status: 402, headers: { 'PAYMENT-REQUIRED': 'eA==' } });
        },
      },
    });
    const bulk = await post(a, '/v1/lint/bulk', { token: '5' });
    expect(bulk.status).toBe(402);
    expect(bulk.headers.get('PAYMENT-REQUIRED')).toBe('eA==');
    expect((await a.request('/.well-known/ccd-tab/terms')).status).toBe(402);
    expect((await a.request('/metrics')).status).toBe(404);
    expect((await a.request('/v1/lint/bulk')).status).toBe(404);
    // Free and exact routes are served here, never forwarded.
    expect((await post(a, '/v1/lint', { token: '5' })).status).toBe(200);
    expect((await a.request('/v1/repair', { method: 'POST', body: '{}' })).status).toBe(503);
    expect(seen).toEqual(['POST /v1/lint/bulk', 'GET /.well-known/ccd-tab/terms']);
  });

  it('relays the handshake\'s A2A binding to tab-gate and carries its refusal with the HTTP status', async () => {
    const seen: string[] = [];
    const { app: a } = app({
      gate: {
        url: 'http://tab-gate-notary.internal:8403',
        fetch: async (input, init) => {
          const req = new Request(input, init);
          seen.push(`${req.method} ${new URL(req.url).pathname}`);
          return new Response('{"error":"rate_limited","message":"too many requests from this source"}', {
            status: 429,
            headers: { 'content-type': 'application/json', 'retry-after': '3' },
          });
        },
      },
    });
    const res = await a.request('/a2a/v1', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'A2A-Version': '1.0', 'A2A-Extensions': CCD_TAB_EXTENSION_URI },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'SendMessage',
        params: { message: { messageId: 'm', role: 'ROLE_USER', parts: [{ data: { hello: {}, sig: '' } }], metadata: { [CCD_TAB_EXTENSION_URI]: { handshake: 'hello' } } } },
      }),
    });
    const body = (await res.json()) as { result: { message: { parts: { data: unknown }[]; metadata: Record<string, unknown> } } };
    expect(body.result.message.metadata[CCD_TAB_EXTENSION_URI]).toEqual({ handshake: 'error', status: 429, retryAfterSec: 3 });
    expect(body.result.message.parts[0]?.data).toEqual({ error: 'rate_limited', message: 'too many requests from this source' });
    expect(seen).toEqual([`POST ${HANDSHAKE_PATH}`]);
  });
});

describe('loadCardSet', () => {
  it('serves onboarding cards checked against their names', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'notary-cards-'));
    const name = createHash('sha256').update(card).digest('hex');
    await writeFile(join(dir, `${name}.json`), card);
    expect((await loadCardSet(dir, name)).current).toEqual(card);
    await writeFile(join(dir, `${'1'.repeat(64)}.json`), card);
    await expect(loadCardSet(dir, name)).rejects.toThrow('does not hash');
  });
});
