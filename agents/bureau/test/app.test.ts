import { CCD_TAB_EXTENSION_URI, BADGE_EXTENSION_URI, ccdTabParams, EnvError, parseAgentCard } from '@opentab/agent-kit';
import { fakeMessage } from '@opentab/agent-kit/testing';
import { contractAddress, ed25519PublicKey, ed25519Sign, jcs, sha256, testnetGenesis, utf8 } from '@opentab/codec';
import { createDrpHandler, type DrpChain, encodeDrpAuthHeader, encodeDrpRequestV1 } from '@opentab/drp';
import type { ProxyMode } from '@opentab/indexer-client';
import { describe, expect, it } from 'vitest';
import { BureauService, type BureauServiceOptions, bureauCard, createBureauApp, loadBureauConfig, SKILL_IDS } from '../src/index.js';
import { fakeClaude, FakeIndexer, memoryLogger, NOW, OWNER, STATE_RECORDS } from './fixtures.js';

const BASE = 'https://bureau.opentab.example';
const BUREAU = contractAddress(13064n, 0n);
const TOKEN = 'operator-token-0123456789abcdef0123456789';
const memo = { summary: 's', relevantFacts: [], requesterClaims: [], questionsForReviewer: [], options: [{ action: 'no_change', considerations: 'c' }] };

function app(opts: { drp?: (req: Request) => Promise<Response>; operatorToken?: string | null; proxyMode?: ProxyMode; service?: Partial<BureauServiceOptions> } = {}) {
  const indexer = new FakeIndexer();
  indexer.records.set(OWNER, STATE_RECORDS.flagged);
  const { claude } = fakeClaude({ 'bureau.review-memo': [fakeMessage.json(memo)] });
  const drpCalls: Request[] = [];
  const service = new BureauService({
    standing: indexer,
    model: claude,
    now: () => NOW,
    drp:
      opts.drp ??
      (async (req) => {
        drpCalls.push(req);
        return Response.json({ pack: 'stub' });
      }),
    ...opts.service,
  });
  const { log, lines } = memoryLogger();
  const a = createBureauApp({
    service,
    card: bureauCard({ publicBaseUrl: BASE, bureau: BUREAU }),
    publicBaseUrl: BASE,
    operatorToken: opts.operatorToken === undefined ? TOKEN : opts.operatorToken,
    log,
    ...(opts.proxyMode === undefined ? {} : { proxyMode: opts.proxyMode }),
  });
  return { app: a, indexer, drpCalls, lines };
}

async function a2a(
  appInstance: ReturnType<typeof app>['app'],
  skillId: string,
  parts: unknown[],
  headers: Record<string, string> = {},
): Promise<{ result?: { message: { parts: Record<string, unknown>[]; metadata?: Record<string, unknown> } }; error?: { code: number } }> {
  const res = await appInstance.request('/a2a/v1', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'a2a-version': '1.0', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'SendMessage', params: { message: { messageId: 'm1', role: 'ROLE_USER', parts }, metadata: { skillId } } }),
  });
  expect(res.status).toBe(200);
  return (await res.json()) as never;
}

describe('HTTP routes', () => {
  it('GET /v1/standing/:key/explain answers the template, uncached, and keeps the key out of the access log', async () => {
    const { app: a, lines } = app();
    const res = await a.request(`/v1/standing/${OWNER}/explain`);
    expect(res.status).toBe(200);
    expect(lines.join('\n')).not.toContain(OWNER);
    expect(lines.join('\n')).toContain('/v1/standing/:key/explain');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toMatchObject({ key: OWNER, state: 'flagged', generatedBy: 'template', draft: null });
    expect((await a.request('/v1/standing/nope/explain')).status).toBe(400);
  });

  it('POST /v1/review forwards valid JSON and refuses the rest', async () => {
    const { app: a, indexer } = app();
    const ok = await a.request('/v1/review', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key: OWNER, reason: 'paid' }) });
    expect(ok.status).toBe(202);
    expect(indexer.reviews).toHaveLength(1);
    const text = await a.request('/v1/review', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: 'x' });
    expect(text.status).toBe(400);
    const broken = await a.request('/v1/review', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{' });
    expect(broken.status).toBe(400);
  });

  it('POST /v1/review/memo is for the operator only', async () => {
    const { app: a } = app();
    const call = (auth?: string) =>
      a.request('/v1/review/memo', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(auth === undefined ? {} : { authorization: auth }) },
        body: JSON.stringify({ key: OWNER, reason: 'paid' }),
      });
    expect((await call()).status).toBe(401);
    expect((await call('Bearer wrong-token')).status).toBe(401);
    expect((await call(`Basic ${TOKEN}`)).status).toBe(401);
    const ok = await call(`Bearer ${TOKEN}`);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ memo: { label: expect.stringContaining('NON-BINDING') } });
  });

  it('the memo route does not exist without an operator token', async () => {
    const { app: a } = app({ operatorToken: null });
    const res = await a.request('/v1/review/memo', { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` }, body: '{}' });
    expect(res.status).toBe(404);
  });

  it('POST /v1/drp/packs goes to the DRP-1 handler unchanged', async () => {
    const { app: a, drpCalls } = app();
    const res = await a.request('/v1/drp/packs', { method: 'POST', headers: { 'content-type': 'application/json', 'ccd-tab-drp': 'x' }, body: '{"a":1}' });
    expect(res.status).toBe(200);
    expect(drpCalls[0]?.headers.get('ccd-tab-drp')).toBe('x');
    expect(await drpCalls[0]?.text()).toBe('{"a":1}');
  });

  it('serves its card and health', async () => {
    const { app: a } = app();
    expect((await a.request('/healthz')).status).toBe(200);
    // agent-kit answers the current card itself (200, no redirect: some A2A card resolvers refuse one).
    const card = await a.request('/.well-known/agent-card.json');
    expect(card.status).toBe(200);
    expect(new Uint8Array(await card.arrayBuffer())).toEqual(bureauCard({ publicBaseUrl: BASE, bureau: BUREAU }));
    expect(card.headers.get('content-location')).toMatch(new RegExp(`^${BASE}/cards/[0-9a-f]{64}\\.json$`));
  });
});

describe('A2A skills', () => {
  it('explain-standing takes the key as text', async () => {
    const { app: a } = app();
    const r = await a2a(a, SKILL_IDS.explain, [{ text: OWNER }]);
    const parts = r.result?.message.parts ?? [];
    expect(String(parts[0]?.['text'])).toMatch(/^Payment standing of owner account/);
    expect(parts[1]?.['data']).toMatchObject({ state: 'flagged' });
  });

  it('explain-standing reports a refusal as data, and an empty request as invalid params', async () => {
    const { app: a } = app();
    const r = await a2a(a, SKILL_IDS.explain, [{ data: { key: 'bad' } }]);
    expect(r.result?.message.parts[0]?.['data']).toMatchObject({ error: 'invalid_key', status: 400 });
    expect(r.result?.message.metadata).toEqual({ outcome: 'refused' });
    expect((await a2a(a, SKILL_IDS.explain, [{ text: '   ' }])).error?.code).toBe(-32602);
  });

  it('review-request forwards data and answers the review id', async () => {
    const { app: a, indexer } = app();
    const r = await a2a(a, SKILL_IDS.review, [{ data: { key: OWNER, reason: 'paid' } }]);
    expect(r.result?.message.parts[0]?.['data']).toMatchObject({ reviewId: expect.any(String), status: 202 });
    expect(indexer.reviews).toHaveLength(1);
    expect((await a2a(a, SKILL_IDS.review, [{ text: 'hi' }])).error).toBeDefined();
  });

  it('drp-build signs over the RFC 8785 bytes of the case and reaches the claimant check', async () => {
    const seed = sha256(utf8('opentab test-only seed: bureau drp seller'));
    const chain: DrpChain = {
      sellerOf: async () => ({ sessionKey: { namespace: 'ccdtab:session-v1', keyType: 'ed25519', publicKey: ed25519PublicKey(seed) } }) as never,
      tabOf: async () => Promise.reject(new Error('chain down')),
      lineOf: async () => null,
      agentOf: async () => null,
      accountEvidence: async () => Promise.reject(new Error('no')),
      bureauTx: async () => null,
    };
    const { app: a } = app({ drp: createDrpHandler({ chain, bureau: BUREAU, now: () => NOW }) });
    const caseFile = { format: 'DRP-1/case', claimantSellerToken: '12', defaults: [{ tabId: '1', reportTx: 'ab'.repeat(32) }] };
    const request = encodeDrpRequestV1({ genesis: testnetGenesis(), bureau: BUREAU, sellerToken: 12n, bodyHash: sha256(jcs(caseFile)), nonce: new Uint8Array(16).fill(1), issuedAt: BigInt(NOW) });
    const auth = encodeDrpAuthHeader(request, ed25519Sign(request, seed));
    const r = await a2a(a, SKILL_IDS.drp, [{ data: { case: caseFile, auth } }]);
    // Authenticated (not 401); the chain read that follows fails.
    expect(r.result?.message.parts[0]?.['data']).toMatchObject({ error: 'chain_unavailable', status: 503 });

    const forged = await a2a(a, SKILL_IDS.drp, [{ data: { case: { ...caseFile, claimantSellerToken: '13' }, auth } }]);
    expect(forged.result?.message.parts[0]?.['data']).toMatchObject({ error: 'unauthorized', status: 401 });
    expect((await a2a(a, SKILL_IDS.drp, [{ data: { case: caseFile } }])).error?.code).toBe(-32602);
  });
});

describe('clients', () => {
  const review = (a: ReturnType<typeof app>['app'], ip: string): Promise<Response> =>
    Promise.resolve(a.request('/v1/review', { method: 'POST', headers: { 'content-type': 'application/json', 'x-real-ip': ip }, body: JSON.stringify({ key: OWNER, reason: 'paid' }) }));

  it('behind Railway, keys HTTP callers on X-Real-IP and passes the address on to the indexer', async () => {
    const { app: a, indexer } = app({ proxyMode: 'railway', service: { reviewsPerClientPerHour: 1 } });
    expect((await a.request(`/v1/standing/${OWNER}/explain`, { headers: { 'x-real-ip': '203.0.113.7', 'x-forwarded-for': '6.6.6.6' } })).status).toBe(200);
    expect((await review(a, '203.0.113.7')).status).toBe(202);
    expect((await review(a, '203.0.113.7')).status).toBe(429);
    expect((await review(a, '198.51.100.1')).status).toBe(202);
    expect(indexer.forwarded).toEqual(['203.0.113.7', '203.0.113.7', '198.51.100.1']);
  });

  it('applies the same per-client limits to A2A calls', async () => {
    const { app: a, indexer } = app({ proxyMode: 'railway', service: { reviewsPerClientPerHour: 1 } });
    const ask = (ip: string) => a2a(a, SKILL_IDS.review, [{ data: { key: OWNER, reason: 'paid' } }], { 'x-real-ip': ip });
    expect((await ask('203.0.113.7')).result?.message.parts[0]?.['data']).toMatchObject({ status: 202 });
    expect((await ask('203.0.113.7')).result?.message.parts[0]?.['data']).toMatchObject({ error: 'too_many_requests', status: 429 });
    expect((await ask('2001:db8:1:2::9')).result?.message.parts[0]?.['data']).toMatchObject({ status: 202 });
    expect(indexer.forwarded).toEqual(['203.0.113.7', '2001:db8:1:2:0:0:0:9']);
  });

  it('without a proxy mode ignores the headers a client sends', async () => {
    const { app: a, indexer } = app({ service: { reviewsPerClientPerHour: 1 } });
    expect((await review(a, '203.0.113.7')).status).toBe(202);
    // Another X-Real-IP is the same (unknown) client here.
    expect((await review(a, '198.51.100.1')).status).toBe(429);
    expect(indexer.forwarded).toEqual([undefined]);
  });
});

describe('bureauCard', () => {
  it('is a valid A2A v1.0 card whose URLs all come from PUBLIC_BASE_URL', () => {
    const r = parseAgentCard(bureauCard({ publicBaseUrl: BASE, bureau: BUREAU }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.card.name).toBe('Bureau');
    expect(r.card.supportedInterfaces[0]?.url).toBe(`${BASE}/a2a/v1`);
    expect(r.card.skills.map((s) => s.id)).toEqual(['explain-standing', 'review-request', 'drp-build']);
    expect(ccdTabParams(r.card)?.bureau).toEqual({ index: '13064', subindex: '0' });
    expect(r.card.capabilities.extensions?.some((e) => e.uri === BADGE_EXTENSION_URI)).toBe(false);
    expect(r.card.description).toContain('holds no keys');
  });

  it('carries the badge block when the agent is registered', () => {
    const badge = {
      tokenAddress: 'ccd:4221332d34e1694168c2a0c0b3fd0f27/cis-2:x',
      owner: { account: 'ccd:4221332d34e1694168c2a0c0b3fd0f27:x' },
      contracts: { cis8004: 'a', cis8: 'b' },
      verify: 'v',
      verification: { verifyUrl: 'https://agent-registry-mcp.concordium.com/v1/check-badge/x?network=testnet' },
    };
    const r = parseAgentCard(bureauCard({ publicBaseUrl: BASE, bureau: BUREAU, badge }));
    expect(r.ok && r.card.capabilities.extensions?.map((e) => e.uri)).toEqual([BADGE_EXTENSION_URI, CCD_TAB_EXTENSION_URI]);
  });
});

describe('loadBureauConfig', () => {
  const base = { PUBLIC_BASE_URL: `${BASE}/`, INDEXER_URL: 'https://indexer.opentab.example' };

  it('reads defaults', () => {
    const c = loadBureauConfig(base);
    expect(c).toMatchObject({ port: 8080, publicBaseUrl: BASE, bureau: { index: 13064n, subindex: 0n }, anthropicApiKey: null, operatorToken: null, badge: null, patternMinAccounts: 2 });
    expect(c).toMatchObject({ draftsPerHour: 30, draftsPerClientPerHour: 2, reviewsPerHour: 120, reviewsPerClientPerHour: 5, proxyMode: 'off' });
  });

  it('finds clients behind Railway’s edge on Railway, and reads TRUST_PROXY', () => {
    expect(loadBureauConfig({ ...base, RAILWAY_ENVIRONMENT_ID: 'e1' }).proxyMode).toBe('railway');
    expect(loadBureauConfig({ ...base, RAILWAY_ENVIRONMENT_ID: 'e1', TRUST_PROXY: 'false' }).proxyMode).toBe('off');
    expect(loadBureauConfig({ ...base, TRUST_PROXY: 'last-hop' }).proxyMode).toBe('last-hop');
    expect(loadBureauConfig({ ...base, DRAFTS_PER_CLIENT_PER_HOUR: '2', REVIEWS_PER_CLIENT_PER_HOUR: '3' })).toMatchObject({ draftsPerClientPerHour: 2, reviewsPerClientPerHour: 3 });
    expect(() => loadBureauConfig({ ...base, TRUST_PROXY: 'maybe' })).toThrow(/TRUST_PROXY/);
  });

  it('needs the API key only when drafts are on, and never echoes values', () => {
    expect(() => loadBureauConfig({ ...base, LLM_DRAFTS: 'on' })).toThrow(EnvError);
    expect(loadBureauConfig({ ...base, LLM_DRAFTS: 'on', ANTHROPIC_API_KEY: 'sk-ant-test' }).anthropicApiKey).toBe('sk-ant-test');
    expect(loadBureauConfig({ ...base, ANTHROPIC_API_KEY: 'sk-ant-test' }).anthropicApiKey).toBeNull();
    const err = (() => {
      try {
        loadBureauConfig({ ...base, OPERATOR_TOKEN: 'short-secret' });
      } catch (e) {
        return e;
      }
      throw new Error('expected an EnvError');
    })();
    expect((err as EnvError).variables).toEqual(['OPERATOR_TOKEN']);
    expect((err as Error).message).not.toContain('short-secret');
  });

  it('refuses a bad bureau, badge block or pattern threshold', () => {
    expect(() => loadBureauConfig({ ...base, BUREAU: 'x' })).toThrow(/BUREAU/);
    expect(() => loadBureauConfig({ ...base, BADGE_PARAMS: '{"x":1}' })).toThrow(/BADGE_PARAMS/);
    expect(() => loadBureauConfig({ ...base, DRP_PATTERN_MIN_ACCOUNTS: '1' })).toThrow(/DRP_PATTERN_MIN_ACCOUNTS/);
    expect(() => loadBureauConfig({ PUBLIC_BASE_URL: 'http://bureau.opentab.example' })).toThrow(EnvError);
  });
});
