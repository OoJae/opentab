import { encodeCloseLineParams, encodePruneExpiredParams, toHex } from '@opentab/codec';
import { beforeEach, describe, expect, it } from 'vitest';
import { createFacilitator } from '../src/facilitator.js';
import { LEDGER_TOTALS_TTL_MS, SECURITY_HEADERS } from '../src/http/app.js';
import { expiredStanding, standingId } from './helpers/fakeChain.js';
import { accounts, CCD, clientTx, closeFor, json, makeHarness, settleParameter, type Harness } from './helpers/harness.js';

describe('operations routes', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await makeHarness();
  });

  async function redeemOnce(): Promise<string> {
    const transaction = await clientTx(h.chain, { parameter: settleParameter(closeFor([[0, 3n, 5n * CCD]])), amount: 5n * CCD });
    const res = await h.post('/redeem', { tabId: '1', transaction });
    expect(res.status).toBe(200);
    return String((await json(res))['txHash']);
  }

  it('GET /healthz reports the database and both floats', async () => {
    const res = await h.get('/healthz');
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body).toMatchObject({
      status: 'ok',
      alarms: [],
      database: 'ok',
      sponsor: { address: accounts.sponsor.address, lowFloat: false },
      relay: { address: accounts.relay.address, lowFloat: false },
    });
  });

  it('raises the low-float alarm on /healthz and /metrics', async () => {
    h.chain.setBalance(accounts.sponsor.address, 5n * CCD);
    const body = await json(await h.get('/healthz'));
    expect(body).toMatchObject({ status: 'degraded', alarms: ['sponsor_low_float'] });
    const metrics = await (await h.get('/metrics')).text();
    expect(metrics).toContain('facilitator_low_float{account="sponsor"} 1');
    expect(metrics).toContain('facilitator_low_float{account="relay"} 0');
  });

  it('answers 503 when the chain is unreachable', async () => {
    h.chain.chainDown = true;
    const res = await h.get('/healthz');
    expect(res.status).toBe(503);
    expect((await json(res))['status']).toBe('down');
  });

  it('GET /metrics exposes ledger totals and paid calls per transaction', async () => {
    await redeemOnce();
    const text = await (await h.get('/metrics')).text();
    expect(text).toContain('facilitator_ledger_onchain_transactions 1');
    expect(text).toContain('facilitator_ledger_paid_calls 3');
    expect(text).toContain('facilitator_paid_calls_per_tx_milli 3000');
    expect(text).toContain('facilitator_ledger_fees_micro_ccd 150000');
    expect(text).toContain('facilitator_transactions_total{kind="redeem",outcome="finalized"} 1');
    expect(text).toContain('facilitator_http_requests_total{route="/redeem",status="200"} 1');
    expect(text).toMatch(/# TYPE facilitator_transactions_total counter/);
  });

  it('POST /ledger/paid-calls is gone: nothing called it, and it counted a retried report twice', async () => {
    const txHash = await redeemOnce();
    const res = await h.post('/ledger/paid-calls', { txHash, calls: '4' }, { authorization: 'Bearer anything' });
    expect(res.status).toBe(404);
    expect((await h.ledger.findByTxHash(txHash))?.paidCalls).toBe(3n);
  });

  it('GET /metrics reports builds apart from the on-chain counts', async () => {
    h.chain.dryRunHandler = () => ({ ok: true, usedEnergy: 2_000n });
    const built = await h.post('/sponsor/build', {
      sender: accounts.owner.address,
      contract: { index: '7000', subindex: '0' },
      entrypoint: 'closeLine',
      parameter: toHex(encodeCloseLineParams(1n)),
    });
    expect(built.status).toBe(200);
    const text = await (await h.get('/metrics')).text();
    expect(text).toContain('facilitator_ledger_built_transactions 1');
    expect(text).toMatch(/facilitator_ledger_built_today_micro_eur [1-9]\d*/);
    expect(text).toContain('facilitator_ledger_onchain_transactions 0');
  });

  it('GET /metrics reads the ledger totals at most once per TTL', async () => {
    let now = 1_800_000_000_000;
    h = await makeHarness({ now: () => now });
    let reads = 0;
    const totals = h.ledger.totals.bind(h.ledger);
    h.ledger.totals = async () => {
      reads++;
      return totals();
    };
    await h.get('/metrics');
    await h.get('/metrics');
    expect(reads).toBe(1);
    now += LEDGER_TOTALS_TTL_MS;
    await h.get('/metrics');
    expect(reads).toBe(2);
  });

  it('unknown routes and methods answer JSON 404', async () => {
    const res = await h.get('/nope');
    expect(res.status).toBe(404);
    expect(await json(res)).toEqual({ error: 'not_found', message: 'no such route' });
    expect((await h.get('/redeem')).status).toBe(404);
  });

  it('an unexpected failure answers a generic 500 without internals', async () => {
    h.chain.tabOf = async () => {
      throw new Error('secret internal detail');
    };
    const transaction = await clientTx(h.chain, { parameter: settleParameter(closeFor([[0, 3n, 5n * CCD]])), amount: 5n * CCD });
    const res = await h.post('/redeem', { tabId: '1', transaction });
    expect(res.status).toBe(500);
    expect(await json(res)).toEqual({ error: 'internal_error', message: 'internal error' });
  });

  it('chain parameters that cannot be read fail closed', async () => {
    const transaction = await clientTx(h.chain, { parameter: settleParameter(closeFor([[0, 3n, 5n * CCD]])), amount: 5n * CCD });
    h.chain.getBlockChainParameters = async () => {
      throw new Error('unavailable');
    };
    const res = await h.post('/redeem', { tabId: '1', transaction });
    expect(res.status).toBe(503);
    expect((await json(res))['error']).toBe('chain_unavailable');
    expect(h.chain.sent).toHaveLength(0);
  });

  it('sends HSTS and nosniff on every answer, errors included', async () => {
    h.chain.tabOf = async () => {
      throw new Error('boom');
    };
    const transaction = await clientTx(h.chain, { parameter: settleParameter(closeFor([[0, 3n, 5n * CCD]])), amount: 5n * CCD });
    for (const res of [
      await h.get('/supported'),
      await h.get('/healthz'),
      await h.get('/nope'),
      await h.post('/redeem', { tabId: '1', transaction }),
      await h.post('/redeem', { tabId: '1', transaction: 'ab'.repeat(40_000) }),
      await h.post('/redeem', '{}', { 'content-type': 'text/plain' }),
    ]) {
      for (const [name, value] of Object.entries(SECURITY_HEADERS)) expect(res.headers.get(name)).toBe(value);
    }
    expect(SECURITY_HEADERS).toEqual({ 'strict-transport-security': 'max-age=31536000; includeSubDomains', 'x-content-type-options': 'nosniff' });
  });

  it('GET /healthz names what is down without the database or node error text', async () => {
    h.ledger.ping = async () => {
      throw new Error('connect ECONNREFUSED postgres.railway.internal:5432 (role "facilitator")');
    };
    h.chain.chainDown = true;
    const res = await h.get('/healthz');
    expect(res.status).toBe(503);
    const body = await json(res);
    expect(body).toMatchObject({
      status: 'down',
      database: 'unavailable',
      sponsor: { address: accounts.sponsor.address, error: 'unavailable' },
      relay: { address: accounts.relay.address, error: 'unavailable' },
    });
    expect(JSON.stringify(body)).not.toMatch(/ECONNREFUSED|railway\.internal|unreachable/);
  });

  it('a chain error reaches the client as a generic message', async () => {
    h.chain.getBlockChainParameters = async () => {
      throw new Error('14 UNAVAILABLE: connect ECONNREFUSED 10.0.0.7:20000');
    };
    const transaction = await clientTx(h.chain, { parameter: settleParameter(closeFor([[0, 3n, 5n * CCD]])), amount: 5n * CCD });
    const body = await json(await h.post('/redeem', { tabId: '1', transaction }));
    expect(body).toEqual({ error: 'chain_unavailable', message: 'cannot read the chain parameters; retry the same request' });
  });

  it('GET /healthz reports the commit the service was built from, and only a hex one', async () => {
    const make = (commit: string | null) =>
      createFacilitator({ chain: h.chain, ledger: h.ledger, sponsor: accounts.sponsor.signer, relay: accounts.relay.signer, policy: h.policy, commit });
    const sha = '0123456789ABCDEF0123456789abcdef01234567';
    expect(await json(await make(sha).app.request('/healthz'))).toMatchObject({ status: 'ok', commit: sha.toLowerCase() });
    expect(await json(await make('main; rm -rf /').app.request('/healthz'))).not.toHaveProperty('commit');
    expect(await json(await make(null).app.request('/healthz'))).not.toHaveProperty('commit');
  });

  it('refuses to run with the same account as sponsor and relay', async () => {
    expect(() =>
      createFacilitator({ chain: h.chain, ledger: h.ledger, sponsor: accounts.sponsor.signer, relay: accounts.sponsor.signer, policy: h.policy }),
    ).toThrow('must differ');
  });
});

describe('GET /metrics is not public', () => {
  const railway = { proxyMode: 'railway' as const, perMinute: 0, burst: 1, relayPerMinute: 0, relayBurst: 1 };

  it('behind Railway, answers only callers on the private network', async () => {
    const h = await makeHarness({ clientLimits: railway, metrics: 'private-network' });
    // Through the public edge: X-Real-IP is always set.
    expect((await h.get('/metrics', { 'x-real-ip': '203.0.113.9' })).status).toBe(404);
    expect((await h.get('/metrics', { 'x-forwarded-for': '203.0.113.9' })).status).toBe(404);
    // Another service over the private network (the indexer's scraper).
    const res = await h.get('/metrics');
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('facilitator_ledger_onchain_transactions');
  });

  it('on its own listener, it is not on the main app at all', async () => {
    const h = await makeHarness({ metrics: 'none' });
    expect((await h.get('/metrics')).status).toBe(404);
    const res = await h.facilitator.metricsApp.request('/metrics');
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('facilitator_http_requests_total');
    expect((await h.facilitator.metricsApp.request('/healthz')).status).toBe(404);
  });
});

describe('per-client limits', () => {
  const limits = { proxyMode: 'railway' as const, perMinute: 60, burst: 2, relayPerMinute: 1, relayBurst: 1 };

  async function status(h: Harness, path: string, headers: Record<string, string>, body: unknown = {}): Promise<number> {
    return (await h.post(path, body, headers)).status;
  }

  it('limits a public client on its X-Real-IP, with Retry-After, and leaves other clients alone', async () => {
    let now = 1_800_000_000_000;
    const h = await makeHarness({ clientLimits: limits, now: () => now });
    const a = { 'x-real-ip': '203.0.113.9' };
    expect(await status(h, '/redeem', a)).toBe(400);
    expect(await status(h, '/redeem', a)).toBe(400);
    const limited = await h.post('/redeem', {}, a);
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toBe('1');
    expect(await json(limited)).toMatchObject({ error: 'rate_limited' });
    // Railway replaces a client-sent X-Real-IP, so a client cannot pick another key; a different client has its own.
    expect(await status(h, '/redeem', { 'x-real-ip': '203.0.113.10' })).toBe(400);
    // /healthz counts too.
    expect((await h.get('/healthz', a)).status).toBe(429);
    now += 1_000;
    expect(await status(h, '/redeem', a)).toBe(400);
    const text = await (await h.get('/metrics')).text();
    expect(text).toContain('facilitator_rate_limited_total{route="/redeem"} 1');
  });

  it('refused requests to invented paths add no series to /metrics', async () => {
    const h = await makeHarness({ clientLimits: { ...limits, burst: 1 } });
    const a = { 'x-real-ip': '203.0.113.9' };
    expect(await status(h, '/redeem', a)).toBe(400);
    for (let i = 0; i < 50; i++) expect(await status(h, `/x${i}-${Math.random().toString(36).slice(2)}`, a)).toBe(429);
    expect(await status(h, '/relay', a)).toBe(429);
    const series = (await (await h.get('/metrics')).text()).split('\n').filter((l) => l.startsWith('facilitator_rate_limited_total{'));
    expect(series).toEqual(['facilitator_rate_limited_total{route="other"} 50', 'facilitator_rate_limited_total{route="/relay"} 1']);
  });

  it('keys on the leftmost X-Forwarded-For entry without X-Real-IP, and on an IPv6 /64', async () => {
    const h = await makeHarness({ clientLimits: limits });
    expect(await status(h, '/redeem', { 'x-forwarded-for': '198.51.100.1, 10.0.0.2' })).toBe(400);
    expect(await status(h, '/redeem', { 'x-forwarded-for': '198.51.100.1, 10.0.0.3' })).toBe(400);
    expect(await status(h, '/redeem', { 'x-forwarded-for': '198.51.100.1' })).toBe(429);
    expect(await status(h, '/redeem', { 'x-real-ip': '2001:db8:1:2::1' })).toBe(400);
    expect(await status(h, '/redeem', { 'x-real-ip': '2001:db8:1:2:ffff::9' })).toBe(400);
    expect(await status(h, '/redeem', { 'x-real-ip': '2001:db8:1:2:abcd::1' })).toBe(429);
    expect(await status(h, '/redeem', { 'x-real-ip': '2001:db8:1:3::1' })).toBe(400);
  });

  it('does not limit the services that call over the private network', async () => {
    const h = await makeHarness({ clientLimits: limits });
    for (let i = 0; i < 5; i++) expect(await status(h, '/redeem', {})).toBe(400);
  });

  it('POST /relay has its own, smaller limit', async () => {
    const h = await makeHarness({ clientLimits: { ...limits, burst: 5 } });
    h.chain.standings.set(standingId({ kind: 'account', account: accounts.owner.raw }), expiredStanding());
    const parameter = toHex(encodePruneExpiredParams([{ kind: 'account', account: accounts.owner.raw }]));
    const a = { 'x-real-ip': '203.0.113.9' };
    expect(await status(h, '/relay', a, { entrypoint: 'pruneExpired', parameter })).toBe(200);
    expect(await status(h, '/relay', a, { entrypoint: 'pruneExpired', parameter })).toBe(429);
    // The general limit still has room for other routes.
    expect(await status(h, '/redeem', a)).toBe(400);
  });

  it('behind a proxy that appends the client (last-hop), keys on the last X-Forwarded-For entry', async () => {
    const h = await makeHarness({ clientLimits: { ...limits, proxyMode: 'last-hop' } });
    expect(await status(h, '/redeem', { 'x-forwarded-for': '1.1.1.1, 198.51.100.7' })).toBe(400);
    expect(await status(h, '/redeem', { 'x-forwarded-for': '2.2.2.2, 198.51.100.7' })).toBe(400);
    expect(await status(h, '/redeem', { 'x-forwarded-for': '3.3.3.3, 198.51.100.7' })).toBe(429);
  });
});
