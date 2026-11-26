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
import { createNotaryPublic, type HostedBadgeCheck, type NotaryPublicOptions, notaryCard, RULE_IDS } from '../src/index.js';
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
    const { app: a, chain, host } = app();
    host.files.set(AGENT_URI, bytes);
    chain.agent = agentView({ metadataHash: sha(bytes) });
    const key = externalKeyId(keyId.namespace, keyId.keyType, keyId.publicKey);
    expect(await (await post(a, '/v1/lint', { token: '5' })).json()).toMatchObject({ pass: false, signature: 'invalid', failed: ['card.signature'] });
    chain.keys.set(toHex(serializeExternalKeyId(key)), { owner: agentView().ownerAccount, externalKey: key, proofScheme: 'solana-ed25519', metadata: [], status: 'Active', lastUpdated: 0n });
    expect(await (await post(a, '/v1/lint', { token: '5' })).json()).toEqual({ pass: true, mode: 'token', failed: [], warnings: [], signature: 'signed' });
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
    for (const body of [{}, { token: 'abc' }, { card: 5 }, { token: '5', extra: 1 }, { card: 'x' }]) expect((await post(a, '/v1/lint', body)).status, JSON.stringify(body)).toBe(400);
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

describe('Notary A2A skills', () => {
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
