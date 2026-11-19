import { maxPrice, parsePrices, priceOf } from '@opentab/tab-gate';
import { describe, expect, it } from 'vitest';
import { pricedRoutes } from '@opentab/agent-kit';
import { CCD, METER_ENDPOINTS, METER_PRICES, meterCatalog, meterPricesJson } from '../src/index.js';

/** A concrete request path for a catalog path template. */
function concrete(path: string): string {
  return path.replace(':token', '5').replace(':namespace', 'ccdtab:session-v1').replace(':keyId', 'ab'.repeat(32));
}

describe('METER_PRICES', () => {
  it('round-trips into tab-gate PRICES', () => {
    const rules = parsePrices(meterPricesJson());
    expect(rules).toHaveLength(2);
    expect(maxPrice(rules)).toBe(3n * CCD);
    expect(JSON.parse(meterPricesJson())).toEqual(METER_PRICES);
  });

  it('prices every paid catalog route at its catalog price through tab-gate', () => {
    const rules = parsePrices(meterPricesJson());
    for (const e of METER_ENDPOINTS.filter((x) => x.payment === 'tab')) {
      expect(priceOf(rules, e.method, concrete(e.path))?.toString(), `${e.method} ${e.path}`).toBe(e.priceMicroCcd);
    }
  });

  it('agrees with tab-gate on which requests are priced', () => {
    const rules = parsePrices(meterPricesJson());
    const priced = pricedRoutes(METER_PRICES);
    const cases: [string, string][] = [
      ['GET', '/v1/agents'],
      ['GET', '/v1/agents/5/badge'],
      ['GET', '/v1/check'],
      ['POST', '/v1/ask'],
      ['POST', '/v1/agents'],
      ['GET', '/v1'],
      ['GET', '/v2/agents'],
      ['DELETE', '/v1/ask'],
      ['get', '/v1/agents'],
    ];
    for (const [m, p] of cases) expect(priced(m, p), `${m} ${p}`).toBe(priceOf(rules, m, p) !== null);
  });

  it('is the table the seller policy was registered with', () => {
    expect(METER_PRICES).toEqual({ 'GET /v1/*': '1000000', 'POST /v1/ask': '3000000' });
    expect(Object.isFrozen(METER_PRICES)).toBe(true);
  });
});

describe('meterCatalog', () => {
  it('lists the free catalog and the paid routes under the public origin', () => {
    const c = meterCatalog('https://meter.opentab.example/');
    expect(c.baseUrl).toBe('https://meter.opentab.example');
    expect(c.termsUrl).toBe('https://meter.opentab.example/.well-known/ccd-tab/terms');
    expect(c.handshakeUrl).toBe('https://meter.opentab.example/.well-known/ccd-tab/handshake');
    expect(c.endpoints.find((e) => e.path === '/v1/catalog')).toMatchObject({ payment: 'free', priceMicroCcd: null });
    expect(c.endpoints.find((e) => e.path === '/v1/ask')?.priceMicroCcd).toBe('3000000');
  });
});

describe('pricedRoutes', () => {
  it('refuses malformed rules', () => {
    expect(() => pricedRoutes({ 'GET v1': '1' })).toThrow(TypeError);
  });
});
