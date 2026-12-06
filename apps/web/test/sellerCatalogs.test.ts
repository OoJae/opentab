/**
 * Sellers' catalogs: where one is found (the terms document a card's `urn:ccd-tab:v1` extension
 * names), how the page checks it against the policy's price schedule hash (src/lib/sellerCatalogs.ts),
 * and `GET /catalogs.json` (server/catalogs.ts) with the indexer and the fetch faked: every
 * registered seller once, nothing fetched but an https URL on a public host, each failure kept
 * beside the others, one deadline, the cache's times, and the route's headers and failure answer.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createWebServer, routeClass } from '../server/app.js';
import { CATALOG_READ_LIMITS, cachedSellerCatalogs, catalogLogFields, catalogsComplete, readSellerCatalogs } from '../server/catalogs.js';
import { jsonLogger } from '../server/log.js';
import {
  isPublicHttpsUrl,
  MAX_CATALOG_SELLERS,
  MAX_TERMS_BYTES,
  priceMap,
  priceScheduleHashOf,
  readTerms,
  type SellerCatalogs,
  sellerCatalogsSchema,
  termsUrlOfCard,
} from '../src/lib/sellerCatalogs.js';
import {
  b64,
  catalogsAnswer,
  catalogWorld,
  METER_CARD,
  METER_CARD_URL,
  METER_PRICE_SCHEDULE_HASH,
  METER_TERMS,
  METER_TERMS_URL,
  NOTARY_CARD,
  NOTARY_CARD_URL,
  NOTARY_PRICE_SCHEDULE_HASH,
  NOTARY_TERMS,
  NOTARY_TERMS_URL,
  utf8,
} from './catalogWorld.js';
import { agentDetail, runtimeConfig } from './fakes.js';

const NOW = Date.parse('2026-12-06T16:00:00Z');
const json = (bytes: Uint8Array): unknown => JSON.parse(new TextDecoder().decode(bytes));

describe('where a seller’s catalog is', () => {
  it('is the terms document its card’s urn:ccd-tab:v1 extension names', () => {
    expect(termsUrlOfCard(json(METER_CARD))).toBe(METER_TERMS_URL);
    expect(termsUrlOfCard(json(NOTARY_CARD))).toBe(NOTARY_TERMS_URL);
    // A card without the extension, or whose extension names no terms, names none.
    expect(termsUrlOfCard({ name: 'x', capabilities: { extensions: [{ uri: 'urn:other', params: { termsUrl: 'https://a.example/t' } }] } })).toBeNull();
    expect(termsUrlOfCard({ capabilities: { extensions: [{ uri: 'urn:ccd-tab:v1', params: { handshakeUrl: 'https://a.example/h' } }] } })).toBeNull();
    expect(termsUrlOfCard({ capabilities: { extensions: 'none' } })).toBeNull();
    expect(termsUrlOfCard(null)).toBeNull();
  });

  it('is fetched only from https on a public host', () => {
    expect(isPublicHttpsUrl(METER_TERMS_URL)).toBe(true);
    expect(isPublicHttpsUrl('https://ci.opentab.invalid/cards/seller-1.json')).toBe(false);
    expect(isPublicHttpsUrl('https://agent.example/card.json')).toBe(false);
    expect(isPublicHttpsUrl('http://meter.useopentab.com/.well-known/ccd-tab/terms')).toBe(false);
    expect(isPublicHttpsUrl('data:application/json,{}')).toBe(false);
    expect(isPublicHttpsUrl('not a url')).toBe(false);
  });
});

describe('a terms document, as the page reads it', () => {
  it('lists the gate’s prices, whose map hashes to the policy’s price schedule hash', () => {
    const meter = readTerms(b64(METER_TERMS), '1494', METER_PRICE_SCHEDULE_HASH);
    expect(meter).toEqual({
      ok: true,
      prices: [
        { method: 'GET', path: '/v1/*', maxPriceMicroCcd: 5_000n },
        { method: 'POST', path: '/v1/ask', maxPriceMicroCcd: 3_000_000n },
      ],
      priceScheduleHash: METER_PRICE_SCHEDULE_HASH,
      matchesPolicy: true,
    });
    expect(readTerms(b64(NOTARY_TERMS), '1495', NOTARY_PRICE_SCHEDULE_HASH)).toMatchObject({ ok: true, matchesPolicy: true });
  });

  it('rebuilds the gate’s PRICES map: a rule for any method has no method in its key', () => {
    expect(priceMap([{ method: 'GET', path: '/v1/*', maxPriceMicroCcd: 5_000n }, { method: 'POST', path: '/v1/ask', maxPriceMicroCcd: 3_000_000n }])).toEqual({
      'GET /v1/*': '5000',
      'POST /v1/ask': '3000000',
    });
    expect(priceMap([{ method: '*', path: '/v1/quote', maxPriceMicroCcd: 2_000n }])).toEqual({ '/v1/quote': '2000' });
    // JCS sorts the keys, so the table's order does not change the hash.
    expect(priceScheduleHashOf([{ method: 'POST', path: '/v1/ask', maxPriceMicroCcd: 3_000_000n }, { method: 'GET', path: '/v1/*', maxPriceMicroCcd: 5_000n }])).toBe(
      METER_PRICE_SCHEDULE_HASH,
    );
  });

  it('says when the prices do not hash to the policy’s, and keeps them', () => {
    const t = readTerms(b64(METER_TERMS), '1494', '25'.repeat(32));
    expect(t).toMatchObject({ ok: true, matchesPolicy: false, priceScheduleHash: METER_PRICE_SCHEDULE_HASH });
  });

  it('refuses another seller’s terms, a document that is not JSON, and one without a price table', () => {
    expect(readTerms(b64(METER_TERMS), '1495', METER_PRICE_SCHEDULE_HASH)).toEqual({ ok: false, reason: 'its terms document is the terms of agent 1494' });
    expect(readTerms(b64('<html>'), '1494', METER_PRICE_SCHEDULE_HASH)).toEqual({ ok: false, reason: 'its terms document is not JSON' });
    const noPrices = JSON.stringify({ binding: 'ccd-tab/v1', sellerToken: '1494', prices: [] });
    expect(readTerms(b64(noPrices), '1494', METER_PRICE_SCHEDULE_HASH)).toEqual({
      ok: false,
      reason: 'its terms document is not a ccd-tab/v1 terms document with a price table',
    });
    const badPrice = METER_TERMS.replace('"5000"', '"0.005"');
    expect(readTerms(b64(badPrice), '1494', METER_PRICE_SCHEDULE_HASH)).toMatchObject({ ok: false });
  });
});

describe('readSellerCatalogs', () => {
  it('reads every registered seller once, in token order, in the format the page parses', async () => {
    const { state, ports } = catalogWorld();
    const c = await readSellerCatalogs(ports, { now: () => NOW });
    expect(sellerCatalogsSchema.parse(c)).toEqual(c);
    expect(c).toMatchObject({ error: null, complete: true, readAt: '2026-12-06T16:00:00.000Z' });
    expect(c.sellers.map((s) => s.token)).toEqual(['1311', '1312', '1317', '1494', '1495']);
    expect(c.sellers[3]).toEqual({ token: '1494', catalog: { ok: true, cardUrl: METER_CARD_URL, termsUrl: METER_TERMS_URL, body: b64(METER_TERMS) } });
    expect(c.sellers[4]).toEqual({ token: '1495', catalog: { ok: true, cardUrl: NOTARY_CARD_URL, termsUrl: NOTARY_TERMS_URL, body: b64(NOTARY_TERMS) } });
    // The CI run's cards are on a reserved name: nothing is fetched for them.
    expect(c.sellers[0]).toEqual({
      token: '1311',
      catalog: { ok: false, cardUrl: 'https://ci.opentab.invalid/cards/seller-1.json', termsUrl: null, unread: false, error: 'its card is not at an https URL on a public host' },
    });
    expect([...state.fetched].sort()).toEqual([METER_CARD_URL, METER_TERMS_URL, NOTARY_CARD_URL, NOTARY_TERMS_URL].sort());
    expect(state.eventQueries).toEqual([{ kind: 'SellerRegistered', limit: 500 }]);
    expect(catalogsComplete(c)).toBe(true);
  });

  it('says when a seller publishes none: no card, a card without terms, terms too large', async () => {
    const { state, ports } = catalogWorld();
    state.agents.set('1311', agentDetail({ token: '1311', uri: null }));
    const bare = JSON.stringify({ name: 'Bare', capabilities: { extensions: [] } });
    state.agents.set('1312', agentDetail({ token: '1312', uri: 'https://bare.useopentab.com/card.json' }));
    state.docs.set('https://bare.useopentab.com/card.json', utf8(bare));
    state.docs.set(NOTARY_TERMS_URL, new Uint8Array(MAX_TERMS_BYTES + 1).fill(0x20));
    state.agents.set('1317', agentDetail({ token: '1317', uri: 'https://html.useopentab.com/card' }));
    state.docs.set('https://html.useopentab.com/card', utf8('<html></html>'));
    const c = await readSellerCatalogs(ports, { now: () => NOW });
    const errors = Object.fromEntries(c.sellers.map((s) => [s.token, s.catalog.ok ? 'ok' : `${s.catalog.unread ? 'unread' : 'none'}: ${s.catalog.error}`]));
    expect(errors).toEqual({
      '1311': 'none: its agent has no card (no agent_uri)',
      '1312': 'none: its card names no terms document (no termsUrl in a urn:ccd-tab:v1 extension)',
      '1317': 'none: its card is not JSON',
      '1494': 'ok',
      '1495': 'none: its terms document is larger than 16 KiB',
    });
    expect(catalogsComplete(c)).toBe(true);
  });

  it('keeps each failed read beside the others, as not read', async () => {
    const { state, ports } = catalogWorld();
    state.agents.delete('1311');
    state.failDocs.set(METER_TERMS_URL, 'TIMEOUT: no answer in 15000 ms');
    state.failDocs.set(NOTARY_CARD_URL, 'HTTP 503');
    const c = await readSellerCatalogs(ports, { now: () => NOW });
    expect(c.sellers[0]?.catalog).toEqual({ ok: false, cardUrl: null, termsUrl: null, unread: true, error: 'its agent could not be read from the indexer: Not found.' });
    expect(c.sellers[3]?.catalog).toEqual({
      ok: false,
      cardUrl: METER_CARD_URL,
      termsUrl: METER_TERMS_URL,
      unread: true,
      error: 'its terms document could not be fetched: TIMEOUT: no answer in 15000 ms',
    });
    expect(c.sellers[4]?.catalog).toEqual({ ok: false, cardUrl: NOTARY_CARD_URL, termsUrl: null, unread: true, error: 'its card could not be fetched: HTTP 503' });
    expect(catalogsComplete(c)).toBe(false);
    expect(catalogLogFields(c, 812)).toEqual({ ms: 812, sellers: 5, indexerOk: true, complete: true, catalogs: 0, none: 2, unread: 3 });
  });

  it('fetches no terms URL that is not https on a public host', async () => {
    const { state, ports } = catalogWorld();
    state.docs.set(METER_CARD_URL, utf8(new TextDecoder().decode(METER_CARD).replace(METER_TERMS_URL, 'http://169.254.169.254/latest/meta-data')));
    const c = await readSellerCatalogs(ports, { now: () => NOW });
    expect(c.sellers[3]?.catalog).toMatchObject({ ok: false, unread: false, termsUrl: 'http://169.254.169.254/latest/meta-data', error: 'the terms URL its card names is not https on a public host' });
    expect(state.fetched).not.toContain('http://169.254.169.254/latest/meta-data');
  });

  it('reads every page of registrations, and says when it left sellers out', async () => {
    const { state, ports } = catalogWorld();
    const many = Array.from({ length: 600 }, (_, i) => ({ ...state.events[0]!, data: { sellerToken: String(3000 + i) } }));
    state.events = [...state.events, ...many];
    const c = await readSellerCatalogs(ports, { now: () => NOW });
    expect(state.eventQueries).toEqual([
      { kind: 'SellerRegistered', limit: 500 },
      { kind: 'SellerRegistered', limit: 500, since: 'at500' },
    ]);
    expect(c.sellers).toHaveLength(MAX_CATALOG_SELLERS);
    expect(c.complete).toBe(false);
    expect(c.sellers[0]?.token).toBe('1311');
  });

  it('starts no seller past the deadline', async () => {
    const { ports } = catalogWorld();
    let t = NOW;
    const slow = { ...ports, fetchDocument: async (url: string, deadlineAt: number) => ((t = deadlineAt), ports.fetchDocument(url, deadlineAt)) };
    const c = await readSellerCatalogs(slow, { now: () => t, concurrency: 1 });
    expect(c.sellers[3]?.catalog.ok).toBe(true);
    expect(c.sellers[4]?.catalog).toEqual({ ok: false, cardUrl: null, termsUrl: null, unread: true, error: 'not read: over the 45 s limit' });
  });

  it('reads nothing more when the indexer does not answer', async () => {
    const { state, ports } = catalogWorld();
    state.failEvents = new Error('The indexer is unavailable.');
    const c = await readSellerCatalogs(ports, { now: () => NOW });
    expect(c).toMatchObject({ error: 'the indexer could not be read: The indexer is unavailable.', complete: false, sellers: [] });
    expect(state.fetched).toEqual([]);
    expect(catalogsComplete(c)).toBe(false);
  });
});

describe('cachedSellerCatalogs', () => {
  it('serves a complete answer for 2 minutes, and asks again sooner after a failed read', async () => {
    let t = NOW;
    let n = 0;
    const answers = [catalogsAnswer([]), catalogsAnswer([], { error: 'the indexer could not be read: down' }), catalogsAnswer([])];
    const get = cachedSellerCatalogs(async () => answers[Math.min(n++, answers.length - 1)]!, { now: () => t });
    await get();
    t += CATALOG_READ_LIMITS.freshMs - 1;
    await get();
    expect(n).toBe(1);
    t += 1;
    await get();
    await new Promise((r) => setTimeout(r, 0));
    expect(n).toBe(2);
    t += CATALOG_READ_LIMITS.retryMs;
    await get();
    expect(n).toBe(3);
  });
});

describe('GET /catalogs.json', () => {
  let dist: string;
  beforeAll(() => {
    dist = mkdtempSync(join(tmpdir(), 'opentab-web-catalogs-'));
    mkdirSync(join(dist, 'assets'));
    writeFileSync(join(dist, 'index.html'), '<!doctype html><title>OpenTab</title><div id="root"></div>');
  });
  afterAll(() => rmSync(dist, { recursive: true, force: true }));

  const server = (sellerCatalogs: (() => Promise<SellerCatalogs>) | null, lines: string[] = []) =>
    createWebServer({ runtime: runtimeConfig, distDir: dist, sellerCatalogs, logger: jsonLogger((l) => lines.push(l)), now: () => 0 });

  it('serves the reads as JSON for the browser to ask each time, with the security headers', async () => {
    const c = await readSellerCatalogs(catalogWorld().ports, { now: () => NOW });
    const res = await server(async () => c).request('/catalogs.json');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(res.headers.get('cache-control')).toBe('no-cache');
    expect(res.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    expect(sellerCatalogsSchema.parse(await res.json())).toEqual(c);
  });

  it('answers 503 when nothing could be read, and logs no detail', async () => {
    const lines: string[] = [];
    const res = await server(async () => Promise.reject(new Error('secret detail')), lines).request('/catalogs.json');
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'catalogs_unavailable', message: 'The server could not read the sellers’ catalogs. Try again shortly.' });
    expect(lines.join('\n')).not.toContain('secret detail');
    expect(lines.some((l) => l.includes('"event":"catalog_reads_failed"'))).toBe(true);
  });

  it('is 404 without a source, and /sellers is the app', async () => {
    const app = server(null);
    expect((await app.request('/catalogs.json')).status).toBe(404);
    expect(await (await app.request('/sellers')).text()).toContain('<div id="root">');
    expect((await server(async () => catalogsAnswer([])).request('/catalogs.json', { method: 'POST' })).status).toBe(405);
    expect(routeClass('/catalogs.json')).toBe('/catalogs.json');
  });
});
