/**
 * The handshake as tab-gate serves it, with the P1 checks wired as `main.ts` wires them: the real
 * card source, badge verifier and credential source of @opentab/handshake over an in-memory chain
 * and cards served over HTTP (handshakeWorld.ts), the rate limits, the client source, and the
 * latency metrics. The buyer is the real initiator with its own card and badge checks.
 */
import { accountAddressToBase58 } from '@opentab/codec';
import type { HandshakeOutcome } from '@opentab/handshake';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_LOCAL_POLICY } from '../src/config.js';
import { DEFAULT_HANDSHAKE, handshakeChecks, handshakeLimits, type HandshakeLimits, type HandshakeChecks } from '../src/index.js';
import { type Fixture, fixture, PUBLIC, SELLER_TOKEN } from './helpers.js';
import {
  A2A_URL,
  a2aFront,
  a2aFrontTransport,
  agentCard,
  appTransport,
  buyer,
  BUYER_OWNER,
  BUYER_TOKEN,
  BUYER_WALLET,
  CCD,
  HANDSHAKE_URL,
  type HandshakeWorld,
  handshakeWorld,
  REQUEST,
  SELLER_OWNER,
  SELLER_WALLET,
  VALID_TO_SOON,
} from './handshakeWorld.js';

let w: HandshakeWorld;
let f: Fixture | undefined;

beforeEach(async () => {
  w = await handshakeWorld();
});

afterEach(async () => {
  await f?.close();
  f = undefined;
  await w.close();
});

/** A gate over the world with `checks` (default: all, fresh caches) and `limits` (default: none). */
async function gate(opts: { readonly checks?: HandshakeChecks; readonly limits?: HandshakeLimits } = {}): Promise<Fixture> {
  await f?.close();
  f = await fixture({ handshake: opts.limits ?? {} }, { handshakeChain: w.chain, handshakeChecks: opts.checks ?? w.adapters() });
  return f;
}

/** The buyer, dialling the gate in process; `checks`: its own P1 checks of the seller. */
function open(g: Fixture, checks: Pick<HandshakeChecks, 'cards' | 'badges'> = {}, transport = appTransport(g.gate.app)): Promise<HandshakeOutcome> {
  return buyer(g.signers.buyer, w.chain, transport, () => g.clock.ms, checks).open(REQUEST);
}

/** The seller's refusal code, as the buyer sees it. */
async function refusal(p: Promise<unknown>): Promise<{ code: string; status: number | undefined; remote: string | null | undefined }> {
  try {
    await p;
  } catch (e) {
    const err = e as { code: string; remote?: { status: number; code: string | null } };
    return { code: err.code, status: err.remote?.status, remote: err.remote?.code };
  }
  throw new Error('the handshake was accepted');
}

const metricsText = async (g: Fixture): Promise<string> => (await g.gate.app.request('/metrics')).text();

describe('a handshake with every check on', () => {
  it('is accepted, and its latency, its checks and its chain reads are on /metrics', async () => {
    const g = await gate({ limits: handshakeLimits(DEFAULT_HANDSHAKE) });
    const buyerChecks = w.adapters();
    const outcome = await open(g, buyerChecks);
    expect(outcome.agreement.sellerToken).toBe(SELLER_TOKEN);
    expect(outcome.agreement.lineId).toBe(2n);
    // The gate fetched the buyer's card (badge) and its own (card); the buyer fetched the seller's twice (card, badge).
    expect(w.server.requests).toBe(4);

    const text = await metricsText(g);
    expect(text).toContain('tabgate_handshakes_total{code="accepted"} 1');
    expect(text).toContain('# TYPE tabgate_handshake_duration_seconds histogram');
    expect(text).toContain('tabgate_handshake_duration_seconds_bucket{outcome="accepted",le="+Inf"} 1');
    expect(text).toContain('tabgate_handshake_duration_seconds_count{outcome="accepted"} 1');
    for (const check of ['badge', 'credentials', 'card']) {
      expect(text).toContain(`tabgate_handshake_check_duration_seconds_count{check="${check}",result="ok"} 1`);
    }
    expect(text).toContain('tabgate_handshake_chain_read_duration_seconds_count{read="lineOf",result="ok"} 1');
    expect(g.gate.metrics.observations('tabgate_handshake_chain_read_duration_seconds', { read: 'agentOf', result: 'ok' })).toBe(2);

    // Warm: every card, badge and credential answer comes from the caches.
    await open(g, buyerChecks);
    expect(w.server.requests).toBe(4);
    expect(g.gate.metrics.observations('tabgate_handshake_duration_seconds', { outcome: 'accepted' })).toBe(2);
  });

  it('runs no P1 check when none is wired', async () => {
    const g = await gate({ checks: {} });
    await open(g);
    expect(w.server.requests).toBe(0);
    expect(await metricsText(g)).not.toContain('tabgate_handshake_check_duration_seconds');
  });
});

describe('the buyer\'s badge', () => {
  it('is refused when it does not verify: another owner in the badge block, or card bytes the chain did not pin', async () => {
    w.setCard(BUYER_TOKEN, agentCard(BUYER_TOKEN, BUYER_OWNER, BUYER_WALLET, 'https://buyer.example/a2a/v1', { badgeOwner: SELLER_OWNER }));
    expect(await refusal(open(await gate()))).toEqual({ code: 'seller_rejected', status: 403, remote: 'badge_invalid' });
    w.setCard(BUYER_TOKEN, agentCard(BUYER_TOKEN, BUYER_OWNER, BUYER_WALLET, 'https://buyer.example/a2a/v1'), { pin: false });
    expect(await refusal(open(await gate()))).toEqual({ code: 'seller_rejected', status: 403, remote: 'badge_invalid' });
    w.setCard(BUYER_TOKEN, agentCard(BUYER_TOKEN, BUYER_OWNER, BUYER_WALLET, 'https://buyer.example/a2a/v1', { badge: false }));
    expect(await refusal(open(await gate()))).toEqual({ code: 'seller_rejected', status: 403, remote: 'badge_invalid' });
  });

  it('is admitted invalid when the seller policy says so (admitBadgeInvalid)', async () => {
    w.setCard(BUYER_TOKEN, agentCard(BUYER_TOKEN, BUYER_OWNER, BUYER_WALLET, 'https://buyer.example/a2a/v1', { badge: false }));
    const seller = w.chain.sellers.get(SELLER_TOKEN)!;
    w.chain.sellers.set(SELLER_TOKEN, { ...seller, policy: { ...seller.policy, admitBadgeInvalid: true } });
    await expect(open(await gate())).resolves.toMatchObject({ url: REQUEST.url });
  });

  it('is refused when no agent has it', async () => {
    w.chain.agents.delete(BUYER_TOKEN);
    expect(await refusal(open(await gate()))).toEqual({ code: 'seller_rejected', status: 403, remote: 'agent_revoked' });
  });

  it('whose card host fails is answered 503 and fetched again on the next handshake, not refused as invalid for the cache TTL', async () => {
    const g = await gate();
    w.server.down.add(BUYER_TOKEN);
    expect(await refusal(open(g))).toEqual({ code: 'seller_rejected', status: 503, remote: 'chain_unavailable' });
    expect(await refusal(open(g))).toEqual({ code: 'seller_rejected', status: 503, remote: 'chain_unavailable' });
    w.server.down.delete(BUYER_TOKEN);
    await expect(open(g)).resolves.toMatchObject({ url: REQUEST.url });
    // The buyer's card three times (no failure cached), the gate's own once.
    expect(w.server.requests).toBe(4);
    expect(g.gate.metrics.observations('tabgate_handshake_check_duration_seconds', { check: 'badge', result: 'error' })).toBe(2);
  });

  it('whose card host fails is admitted when the seller policy admits invalid badges', async () => {
    const seller = w.chain.sellers.get(SELLER_TOKEN)!;
    w.chain.sellers.set(SELLER_TOKEN, { ...seller, policy: { ...seller.policy, admitBadgeInvalid: true } });
    w.server.down.add(BUYER_TOKEN);
    await expect(open(await gate())).resolves.toMatchObject({ url: REQUEST.url });
  });
});

describe('the seller\'s card', () => {
  it('at the gate: its bytes must hash to the pinned metadata_hash, and it must declare aud.url', async () => {
    w.setCard(SELLER_TOKEN, agentCard(SELLER_TOKEN, SELLER_OWNER, SELLER_WALLET, `${PUBLIC}/a2a/v1`, { badge: false }), { pin: false });
    expect(await refusal(open(await gate()))).toEqual({ code: 'seller_rejected', status: 503, remote: 'card_unavailable' });
    w.setCard(SELLER_TOKEN, agentCard(SELLER_TOKEN, SELLER_OWNER, SELLER_WALLET, 'https://clone.example/a2a/v1'));
    expect(await refusal(open(await gate()))).toEqual({ code: 'seller_rejected', status: 403, remote: 'url_not_in_card' });
  });

  it('at the buyer: refused before dialling when its hash, the dialled URL or its badge does not verify', async () => {
    const g = await gate();
    const transport = appTransport(g.gate.app);
    w.setCard(SELLER_TOKEN, agentCard(SELLER_TOKEN, SELLER_OWNER, SELLER_WALLET, `${PUBLIC}/a2a/v1`, { badge: false }), { pin: false });
    expect((await refusal(open(g, w.adapters(), transport))).code).toBe('card_unavailable');
    w.setCard(SELLER_TOKEN, agentCard(SELLER_TOKEN, SELLER_OWNER, SELLER_WALLET, 'https://clone.example/a2a/v1'));
    expect((await refusal(open(g, w.adapters(), transport))).code).toBe('url_not_in_card');
    w.setCard(SELLER_TOKEN, agentCard(SELLER_TOKEN, SELLER_OWNER, SELLER_WALLET, `${PUBLIC}/a2a/v1`, { badgeOwner: BUYER_OWNER }));
    expect((await refusal(open(g, w.adapters(), transport))).code).toBe('seller_badge_invalid');
    expect(transport.posts).toBe(0);
  });

  it('at the buyer: a card host that fails is card_unavailable before dialling, and fetched again on the next try', async () => {
    const g = await gate({ checks: {} });
    const transport = appTransport(g.gate.app);
    const buyerChecks = w.adapters();
    w.server.down.add(SELLER_TOKEN);
    expect((await refusal(open(g, buyerChecks, transport))).code).toBe('card_unavailable');
    expect((await refusal(open(g, buyerChecks, transport))).code).toBe('card_unavailable');
    expect(transport.posts).toBe(0);
    // Same buyer, same caches: nothing of the failure was kept.
    w.server.down.delete(SELLER_TOKEN);
    await expect(open(g, buyerChecks, transport)).resolves.toMatchObject({ url: REQUEST.url });
    expect(transport.posts).toBe(1);
  });
});

describe('the line owner\'s credentials', () => {
  it('must all stay valid through the line\'s valid_until', async () => {
    w.chain.credentials.set(accountAddressToBase58(BUYER_OWNER), ['203012', VALID_TO_SOON]);
    expect(await refusal(open(await gate()))).toEqual({ code: 'seller_rejected', status: 403, remote: 'owner_credential_expired' });
  });
});

describe('rate limits', () => {
  it('per badge: once the line authenticated it, with Retry-After', async () => {
    const g = await gate({ limits: { perBadgeLimit: { capacity: 2, refillPerSecond: 0.1 } } });
    await open(g);
    await open(g);
    expect(await refusal(open(g))).toEqual({ code: 'seller_rejected', status: 429, remote: 'rate_limited' });
    g.clock.ms += 10_000;
    await expect(open(g)).resolves.toBeDefined();
  });

  it('per badge: bounds the fetches of a buyer card host that keeps failing, since failures are not cached', async () => {
    const g = await gate({ limits: { perBadgeLimit: { capacity: 2, refillPerSecond: 0.1 } } });
    w.server.down.add(BUYER_TOKEN);
    expect((await refusal(open(g))).remote).toBe('chain_unavailable');
    expect((await refusal(open(g))).remote).toBe('chain_unavailable');
    const fetched = w.server.requests;
    expect(await refusal(open(g))).toEqual({ code: 'seller_rejected', status: 429, remote: 'rate_limited' });
    expect(w.server.requests).toBe(fetched);
  });

  it('per client, before the body is read: the last X-Forwarded-For entry behind the edge', async () => {
    const g = await gate({ limits: { perSourceLimit: { capacity: 2, refillPerSecond: 0.01 }, trustProxy: true } });
    const post = (xff: string, remoteAddress = '10.0.0.2') =>
      g.gate.app.request(
        '/.well-known/ccd-tab/handshake',
        { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': xff }, body: '{' },
        { incoming: { socket: { remoteAddress } } },
      );
    // A client cannot pick its bucket: the edge appends the address it saw after anything it sent.
    expect((await post('1.1.1.1, 203.0.113.7')).status).toBe(400);
    expect((await post('2.2.2.2, 203.0.113.7')).status).toBe(400);
    const limited = await post('3.3.3.3, 203.0.113.7');
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).not.toBeNull();
    expect(await limited.json()).toMatchObject({ error: 'rate_limited' });
    expect((await post('203.0.113.8')).status).toBe(400);
    // The handshake of another client still goes through.
    await expect(open(g, {}, appTransport(g.gate.app, { headers: { 'x-forwarded-for': '198.51.100.9' } }))).resolves.toBeDefined();
    expect(await metricsText(g)).toContain('tabgate_handshakes_total{code="rate_limited"} 1');
  });

  it('per client behind Railway: X-Real-IP, else the leftmost X-Forwarded-For entry, and an IPv6 client by its /64', async () => {
    const g = await gate({ limits: { perSourceLimit: { capacity: 1, refillPerSecond: 0.01 }, proxy: 'railway' } });
    const post = (headers: Record<string, string>) =>
      g.gate.app.request(
        '/.well-known/ccd-tab/handshake',
        { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: '{' },
        // Behind the agent's edge every request comes from the edge's private address.
        { incoming: { socket: { remoteAddress: '10.0.0.2' } } },
      );
    // Railway's edge sets X-Real-IP to the client and replaces a client's copy; X-Forwarded-For may
    // carry anything in front of the client entry, or be appended to.
    expect((await post({ 'x-real-ip': '203.0.113.7', 'x-forwarded-for': '203.0.113.7, 100.64.0.9' })).status).toBe(400);
    expect((await post({ 'x-real-ip': '203.0.113.7', 'x-forwarded-for': '198.51.100.1' })).status).toBe(429);
    // Without X-Real-IP, the leftmost X-Forwarded-For entry.
    expect((await post({ 'x-forwarded-for': '198.51.100.2, 10.0.0.2' })).status).toBe(400);
    expect((await post({ 'x-forwarded-for': '198.51.100.2' })).status).toBe(429);
    // One /64 is one client, whichever of its addresses it sends from.
    expect((await post({ 'x-real-ip': '2001:db8:1:2::10' })).status).toBe(400);
    expect((await post({ 'x-real-ip': '2001:db8:1:2:ffff::1' })).status).toBe(429);
    expect((await post({ 'x-real-ip': '2001:db8:1:3::10' })).status).toBe(400);
  });

  it('per client: the socket address when the gate does not sit behind a trusted proxy', async () => {
    const g = await gate({ limits: { perSourceLimit: { capacity: 1, refillPerSecond: 0.01 } } });
    const post = (xff: string) =>
      g.gate.app.request(
        '/.well-known/ccd-tab/handshake',
        { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': xff }, body: '{' },
        { incoming: { socket: { remoteAddress: '192.0.2.1' } } },
      );
    expect((await post('203.0.113.7')).status).toBe(400);
    expect((await post('203.0.113.8')).status).toBe(429);
  });
});

describe('the local policy on new tabs (main.ts passes loadEnv\'s, by default DEFAULT_LOCAL_POLICY)', () => {
  /** A gate over the world with the default local policy and no P1 checks. */
  async function policed(): Promise<Fixture> {
    await f?.close();
    f = await fixture({}, { handshakeChain: w.chain, localPolicy: DEFAULT_LOCAL_POLICY });
    return f;
  }
  const openWith = (g: Fixture, limit: bigint) => buyer(g.signers.buyer, w.chain, appTransport(g.gate.app), () => g.clock.ms).open({ ...REQUEST, limit });

  it('refuses a tab under 1 CCD, and opens one of exactly 1 CCD', async () => {
    const g = await policed();
    expect(await refusal(openWith(g, 1n))).toEqual({ code: 'seller_rejected', status: 422, remote: 'limit_out_of_range' });
    expect(await refusal(openWith(g, 999_999n))).toEqual({ code: 'seller_rejected', status: 422, remote: 'limit_out_of_range' });
    await expect(openWith(g, CCD)).resolves.toMatchObject({ agreement: { limit: CCD } });
  });

  it('lets a line owner open 3 new tabs a UTC day with this seller, then answers 429 until 00:00 UTC', async () => {
    const g = await policed();
    for (let i = 0; i < 3; i++) await expect(open(g)).resolves.toBeDefined();
    const err = (await open(g).catch((e: unknown) => e)) as { code: string; remote?: { status: number; code: string | null } };
    expect({ code: err.code, status: err.remote?.status, remote: err.remote?.code }).toEqual({ code: 'seller_rejected', status: 429, remote: 'daily_budget_exhausted' });
    expect(await metricsText(g)).toContain('tabgate_handshakes_total{code="daily_budget_exhausted"} 1');
    // T0 is 12:00 UTC; the next day starts afresh.
    g.clock.ms += 12 * 3_600_000;
    await expect(open(g)).resolves.toBeDefined();
  });
});

describe('the A2A binding, relayed by the agent\'s A2A endpoint', () => {
  /** A gate answering the A2A binding at {@link A2A_URL}, with every check on, and its A2A front. */
  async function a2aGate(limits: HandshakeLimits = {}): Promise<{ g: Fixture; front: ReturnType<typeof a2aFront> }> {
    await f?.close();
    f = await fixture({ handshake: limits, handshakeA2aUrl: A2A_URL }, { handshakeChain: w.chain, handshakeChecks: w.adapters() });
    return { g: f, front: a2aFront(f.gate.app) };
  }
  const openA2a = (g: Fixture, transport: ReturnType<typeof a2aFrontTransport>, checks: Pick<HandshakeChecks, 'cards' | 'badges'> = {}) =>
    buyer(g.signers.buyer, w.chain, transport, () => g.clock.ms, checks).open({ ...REQUEST, url: A2A_URL });

  it('is accepted with every check on both sides, signed for the A2A endpoint, and counted on /metrics', async () => {
    const { g, front } = await a2aGate(handshakeLimits(DEFAULT_HANDSHAKE));
    const outcome = await openA2a(g, a2aFrontTransport(front, { 'x-forwarded-for': '198.51.100.20' }), w.adapters());
    expect(outcome.hello.aud.url).toBe(A2A_URL);
    expect(outcome.agreement.sellerToken).toBe(SELLER_TOKEN);
    expect(await metricsText(g)).toContain('tabgate_handshakes_total{code="accepted"} 1');
    // The same gate still answers the HTTP binding.
    await expect(open(g)).resolves.toBeDefined();
  });

  it('is refused wrong_audience_url by a gate not configured for it', async () => {
    const g = await gate();
    expect(await refusal(openA2a(g, a2aFrontTransport(a2aFront(g.gate.app))))).toEqual({ code: 'seller_rejected', status: 403, remote: 'wrong_audience_url' });
  });

  it('is refused url_not_in_card when the seller\'s card does not declare the A2A endpoint', async () => {
    w.setCard(SELLER_TOKEN, agentCard(SELLER_TOKEN, SELLER_OWNER, SELLER_WALLET, 'https://elsewhere.example/a2a/v1'));
    const { g, front } = await a2aGate();
    expect(await refusal(openA2a(g, a2aFrontTransport(front)))).toEqual({ code: 'seller_rejected', status: 403, remote: 'url_not_in_card' });
    // The buyer's own check refuses before dialling.
    const transport = a2aFrontTransport(front);
    expect((await refusal(openA2a(g, transport, w.adapters()))).code).toBe('url_not_in_card');
    expect(transport.posts).toBe(0);
  });

  it('shares the HTTP binding\'s rate limits: per client by X-Forwarded-For, with retryAfterSec', async () => {
    const { g, front } = await a2aGate({ perSourceLimit: { capacity: 1, refillPerSecond: 0.01 }, trustProxy: true });
    await openA2a(g, a2aFrontTransport(front, { 'x-forwarded-for': '203.0.113.7' }));
    expect(await refusal(openA2a(g, a2aFrontTransport(front, { 'x-forwarded-for': '203.0.113.7' })))).toEqual({ code: 'seller_rejected', status: 429, remote: 'rate_limited' });
    await expect(openA2a(g, a2aFrontTransport(front, { 'x-forwarded-for': '203.0.113.8' }))).resolves.toBeDefined();
    // The answer carries the gate's Retry-After as retryAfterSec.
    const res = await front.request('/a2a/v1', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'a2a-version': '1.0', 'a2a-extensions': 'urn:ccd-tab:v1', 'x-forwarded-for': '203.0.113.7' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'SendMessage', params: { message: { messageId: 'm', role: 'ROLE_USER', parts: [{ data: {} }], metadata: { 'urn:ccd-tab:v1': { handshake: 'hello' } } } } }),
    });
    expect(res.headers.get('a2a-extensions')).toBe('urn:ccd-tab:v1');
    const body = (await res.json()) as { result: { message: { metadata: Record<string, { status: number; retryAfterSec?: number }> } } };
    expect(body.result.message.metadata['urn:ccd-tab:v1']).toMatchObject({ handshake: 'error', status: 429 });
    expect(body.result.message.metadata['urn:ccd-tab:v1']?.retryAfterSec).toBeGreaterThan(0);
  });

  it('answers a replayed hello replayed_nonce, whichever binding carried it first', async () => {
    const { g, front } = await a2aGate();
    const sent: string[] = [];
    const inner = a2aFrontTransport(front);
    const recording = { posts: 0, post: (url: string, body: string, opts: Parameters<typeof inner.post>[2]) => (sent.push(body), inner.post(url, body, opts)) };
    await openA2a(g, recording);
    const replayed = await appTransport(g.gate.app).post(HANDSHAKE_URL, sent[0] ?? '', { timeoutMs: 1000, maxBytes: 16_384 });
    expect(replayed.status).toBe(409);
    expect(JSON.parse(new TextDecoder().decode(replayed.body))).toMatchObject({ error: 'replayed_nonce' });
  });
});

describe('handshake settings', () => {
  it('turn each P1 check on or off', () => {
    const adapters = w.adapters();
    expect(Object.keys(handshakeChecks(DEFAULT_HANDSHAKE, adapters)).sort()).toEqual(['badges', 'cards', 'credentials']);
    expect(handshakeChecks({ ...DEFAULT_HANDSHAKE, badgeCheck: false, cardCheck: false }, adapters)).toEqual({ credentials: adapters.credentials });
    expect(handshakeLimits({ ...DEFAULT_HANDSHAKE, perBadgeLimit: null, perSourceLimit: null, proxy: 'caddy' })).toEqual({ proxy: 'caddy' });
  });
});
