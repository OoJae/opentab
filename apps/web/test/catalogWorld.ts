/**
 * The sellers' catalogs as they are on 6 Dec 2026: Meter's and Notary's pinned cards (the bytes in
 * infra/cards, whose SHA-256 is their on-chain metadata_hash and their file name), the terms
 * documents their gates serve at the card's termsUrl, byte for byte, and the price schedule hash
 * each policy registered on chain. The CI run's sellers have cards on ci.opentab.invalid.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { base64urlEncode } from '@opentab/codec';
import type { AgentDetail, BureauEvent } from '../src/api/indexer.js';
import type { CatalogReadPorts } from '../server/catalogs.js';
import { SELLER_CATALOGS_FORMAT, type SellerCatalog, type SellerCatalogs } from '../src/lib/sellerCatalogs.js';
import { agentDetail } from './fakes.js';

const card = (agent: string, sha: string): Uint8Array => new Uint8Array(readFileSync(join(import.meta.dirname, '..', '..', '..', 'infra', 'cards', agent, `${sha}.json`)));

export const METER_CARD_URL = 'https://meter.useopentab.com/cards/69a4119c4e58dbe295a299703d545c440de1644d4e08f47d70b5de6141cf64ff.json';
export const NOTARY_CARD_URL = 'https://notary.useopentab.com/cards/b33cba6b6ff5801e57c65b7e8f52e485a3c00e7d96366e6cfb085bd436bdc6fb.json';
export const METER_CARD = card('meter', '69a4119c4e58dbe295a299703d545c440de1644d4e08f47d70b5de6141cf64ff');
export const NOTARY_CARD = card('notary', 'b33cba6b6ff5801e57c65b7e8f52e485a3c00e7d96366e6cfb085bd436bdc6fb');

export const METER_TERMS_URL = 'https://meter.useopentab.com/.well-known/ccd-tab/terms';
export const NOTARY_TERMS_URL = 'https://notary.useopentab.com/.well-known/ccd-tab/terms';
/** The terms documents as the gates serve them (JCS). */
export const METER_TERMS =
  '{"binding":"ccd-tab/v1","bureau":{"index":"13064","subindex":"0"},"network":"ccd:4221332d34e1694168c2a0c0b3fd0f27","prices":[{"maxPriceMicroCcd":"5000","method":"GET","path":"/v1/*"},{"maxPriceMicroCcd":"3000000","method":"POST","path":"/v1/ask"}],"publicUrl":"https://meter.useopentab.com","sellerToken":"1494"}';
export const NOTARY_TERMS =
  '{"binding":"ccd-tab/v1","bureau":{"index":"13064","subindex":"0"},"network":"ccd:4221332d34e1694168c2a0c0b3fd0f27","prices":[{"maxPriceMicroCcd":"2000000","method":"POST","path":"/v1/lint/bulk"}],"publicUrl":"https://notary.useopentab.com","sellerToken":"1495"}';
/** The policies' price_schedule_hash (`sellerOf`). */
export const METER_PRICE_SCHEDULE_HASH = '2580dd7b93f26bebe8b74516f99e700a1fbd7883a15a5e9d565eeab06fff6f07';
export const NOTARY_PRICE_SCHEDULE_HASH = '19dd854baf83233eb1101d5a32b8aa1d6a41125b69add25e94f3e7c746ce89a1';

export const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);
export const b64 = (text: string): string => base64urlEncode(utf8(text));

function registered(token: string, n: number): BureauEvent {
  return { kind: 'SellerRegistered', txHash: n.toString(16).padStart(2, '0').repeat(32), blockHeight: String(100 + n), at: '2026-12-06T04:34:36.000Z', data: { sellerToken: token } };
}

/**
 * The indexer and the web as the server reads them: sellers 1311, 1312 and 1317 (CI), 1494 (Meter)
 * and 1495 (Notary), registered 16 times in all as on testnet. Tests change `agents`, `docs` and
 * `failDocs`; `fetched` lists every URL fetched, in order.
 */
export function catalogWorld() {
  const agents = new Map<string, AgentDetail>([
    ['1311', agentDetail({ token: '1311', uri: 'https://ci.opentab.invalid/cards/seller-1.json' })],
    ['1312', agentDetail({ token: '1312', uri: 'https://ci.opentab.invalid/cards/seller-2.json' })],
    ['1317', agentDetail({ token: '1317', uri: 'https://ci.opentab.invalid/cards/seller-3.json' })],
    ['1494', agentDetail({ token: '1494', uri: METER_CARD_URL })],
    ['1495', agentDetail({ token: '1495', uri: NOTARY_CARD_URL })],
  ]);
  const order = ['1311', '1312', '1312', '1312', '1312', '1312', '1312', '1312', '1317', '1312', '1312', '1494', '1495', '1494', '1494', '1495'];
  const state = {
    events: order.map((t, i) => registered(t, i)),
    agents,
    docs: new Map<string, Uint8Array>([
      [METER_CARD_URL, METER_CARD],
      [NOTARY_CARD_URL, NOTARY_CARD],
      [METER_TERMS_URL, utf8(METER_TERMS)],
      [NOTARY_TERMS_URL, utf8(NOTARY_TERMS)],
    ]),
    failDocs: new Map<string, string>(),
    failEvents: null as Error | null,
    fetched: [] as string[],
    eventQueries: [] as unknown[],
  };
  const ports: CatalogReadPorts = {
    indexer: {
      bureauEvents: async (query) => {
        state.eventQueries.push(query);
        if (state.failEvents !== null) throw state.failEvents;
        const matching = state.events.filter((e) => query.kind === undefined || e.kind === query.kind);
        const start = query.since === undefined ? 0 : Number(query.since.slice(2));
        const items = matching.slice(start, start + (query.limit ?? 100));
        return { items, next: items.length === 0 ? null : `at${start + items.length}` };
      },
      agent: async (token) => {
        const a = state.agents.get(token);
        if (a === undefined) throw new Error('Not found.');
        return a;
      },
    },
    fetchDocument: async (url) => {
      state.fetched.push(url);
      const failure = state.failDocs.get(url);
      if (failure !== undefined) return { ok: false, error: failure };
      const body = state.docs.get(url);
      return body === undefined ? { ok: false, error: 'HTTP 404' } : { ok: true, body };
    },
  };
  return { state, ports };
}

/** A `/catalogs.json` answer with these sellers' entries. */
export function catalogsAnswer(sellers: readonly SellerCatalog[], extra: Partial<SellerCatalogs> = {}): SellerCatalogs {
  return { format: SELLER_CATALOGS_FORMAT, network: 'testnet', readAt: '2026-12-06T16:00:00.000Z', error: null, complete: true, sellers: [...sellers], ...extra };
}

export const meterCatalog = (): SellerCatalog => ({ token: '1494', catalog: { ok: true, cardUrl: METER_CARD_URL, termsUrl: METER_TERMS_URL, body: b64(METER_TERMS) } });
export const notaryCatalog = (): SellerCatalog => ({ token: '1495', catalog: { ok: true, cardUrl: NOTARY_CARD_URL, termsUrl: NOTARY_TERMS_URL, body: b64(NOTARY_TERMS) } });
