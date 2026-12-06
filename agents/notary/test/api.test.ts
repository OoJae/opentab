import { maxPrice, parsePrices, priceOf } from '@opentab/tab-gate';
import { EnvError, pricedRoutes } from '@opentab/agent-kit';
import { describe, expect, it } from 'vitest';
import { CCD, createNotaryApi, loadNotaryEnv, NOTARY_ENDPOINTS, NOTARY_PRICES, notaryPricesJson, REPAIR_PRICE_MICROCCD, RULE_IDS } from '../src/index.js';
import { FakeChain, FakeHost, legacyCardJson } from './fixtures.js';

function api() {
  const chain = new FakeChain();
  return { chain, app: createNotaryApi({ chain, fetchCard: new FakeHost().fetch }) };
}

function post(a: ReturnType<typeof api>['app'], body: unknown, type = 'application/json') {
  return a.request('/v1/lint/bulk', { method: 'POST', headers: { 'content-type': type }, body: typeof body === 'string' ? body : JSON.stringify(body) });
}

describe('Notary tab-paid API', () => {
  it('answers the detailed lint: every rule with status, severity and message', async () => {
    const { app } = api();
    const res = await post(app, { card: legacyCardJson() });
    expect(res.status).toBe(200);
    const report = (await res.json()) as { pass: boolean; results: { id: string; status: string; severity: string; message: string; paths?: string[] }[] };
    expect(report.pass).toBe(false);
    expect(report.results.map((r) => r.id)).toEqual(RULE_IDS);
    expect(report.results.find((r) => r.id === 'url.https')).toMatchObject({ status: 'fail', severity: 'error', paths: ['url'] });
  });

  it('answers refusals with error statuses, so tab-gate charges them 0', async () => {
    const { app, chain } = api();
    expect((await post(app, {})).status).toBe(400);
    expect((await post(app, '{', 'application/json')).status).toBe(400);
    expect((await post(app, { token: '5' }, 'text/plain')).status).toBe(415);
    expect((await post(app, { card: 'x'.repeat(300_000) })).status).toBe(413);
    chain.down = true;
    expect(await (await post(app, { token: '5' })).json()).toMatchObject({ error: 'chain_unavailable' });
    expect((await app.request('/v1/other')).status).toBe(404);
  });
});

describe('Notary prices', () => {
  it('round-trips NOTARY_PRICES into tab-gate PRICES', () => {
    const rules = parsePrices(notaryPricesJson());
    expect(maxPrice(rules)).toBe(2n * CCD);
    expect(priceOf(rules, 'POST', '/v1/lint/bulk')).toBe(2_000_000n);
    for (const [m, p] of [['POST', '/v1/lint'], ['POST', '/v1/repair'], ['POST', '/v1/recheck/5'], ['GET', '/v1/catalog']] as const) {
      expect(priceOf(rules, m, p), `${m} ${p}`).toBeNull();
      expect(pricedRoutes(NOTARY_PRICES)(m, p)).toBe(false);
    }
    expect(NOTARY_PRICES).toEqual({ 'POST /v1/lint/bulk': '2000000' });
  });

  it('lists the repair at 30 CCD exact and the other free routes in the catalog', () => {
    expect(REPAIR_PRICE_MICROCCD).toBe(30n * CCD);
    expect(NOTARY_ENDPOINTS.find((e) => e.path === '/v1/repair')).toMatchObject({ payment: 'exact', priceMicroCcd: '30000000' });
    expect(NOTARY_ENDPOINTS.find((e) => e.path === '/v1/lint/bulk')).toMatchObject({ payment: 'tab', priceMicroCcd: '2000000' });
    expect(NOTARY_ENDPOINTS.filter((e) => e.payment === 'free').map((e) => e.path)).toEqual(['/v1/catalog', '/v1/rules', '/v1/lint', '/v1/recheck/:token']);
  });
});

describe('loadNotaryEnv', () => {
  const BASE = { PUBLIC_BASE_URL: 'https://notary.opentab.example', BUREAU: '<13064,0>' };

  it('applies defaults', () => {
    const e = loadNotaryEnv(BASE);
    expect(e).toMatchObject({ PORT: 8080, API_PORT: 8081, NETWORK: 'ccd:4221332d34e1694168c2a0c0b3fd0f27', HOSTED_REGISTRY: true, FREE_CONCURRENCY: 8, sellerToken: null });
    expect(loadNotaryEnv({ ...BASE, SELLER_TOKEN: '42' }).sellerToken).toBe(42n);
  });

  it("trusts X-Real-IP only behind Railway's edge, unless TRUST_PROXY says otherwise", () => {
    expect(loadNotaryEnv(BASE).proxyMode).toBe('off');
    expect(loadNotaryEnv({ ...BASE, RAILWAY_ENVIRONMENT_ID: 'env-1' }).proxyMode).toBe('railway');
    expect(loadNotaryEnv({ ...BASE, RAILWAY_ENVIRONMENT_ID: 'env-1', TRUST_PROXY: 'false' }).proxyMode).toBe('off');
    expect(loadNotaryEnv({ ...BASE, TRUST_PROXY: 'true' }).proxyMode).toBe('last-hop');
    expect(loadNotaryEnv({ ...BASE, TRUST_PROXY: 'railway' }).proxyMode).toBe('railway');
    expect(() => loadNotaryEnv({ ...BASE, TRUST_PROXY: 'yes' })).toThrow('TRUST_PROXY');
  });

  it.each([
    [{ BUREAU: 'x' }, 'BUREAU'],
    [{ CARD_SHA256: 'a'.repeat(64) }, 'go together'],
    [{ SELLER_TOKEN: '18446744073709551616' }, 'SELLER_TOKEN'],
    [{ SELLER_TOKEN: '-1' }, 'SELLER_TOKEN'],
    [{ PAY_TO: 'nope' }, 'PAY_TO'],
    [{ NETWORK: 'eip155:1' }, 'NETWORK'],
    [{ API_PORT: '8080' }, 'must differ'],
  ])('refuses %o', (over, message) => {
    expect(() => loadNotaryEnv({ ...BASE, ...over })).toThrow(message);
  });

  it('never echoes values', () => {
    try {
      loadNotaryEnv({ ...BASE, FACILITATOR_URL: 'ftp://secret-host' });
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(EnvError);
      expect(String(e)).not.toContain('secret-host');
    }
  });
});
