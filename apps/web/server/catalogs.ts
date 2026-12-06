/**
 * `GET /catalogs.json`: each registered seller's terms document, the catalog the /sellers page shows
 * (src/lib/sellerCatalogs.ts has the format and says why the terms document is the catalog).
 *
 * For every seller of the indexer's SellerRegistered events (paged; the first MAX_CATALOG_SELLERS in
 * token order), the server reads its agent's agent_uri from the indexer (`GET /v1/agents/:token`),
 * fetches the card there, takes the `termsUrl` of its `urn:ccd-tab:v1` extension and fetches that
 * document. Both fetches are the CLI's (`@useopentab/cli/agents` fetchCard: @opentab/registry's
 * SSRF-safe fetch, https only, the host resolved once to a public address, at most 64 KiB and 3
 * redirects), and only to an https URL on a name RFC 2606 does not reserve. The URLs come from the
 * chain, through the indexer: a request names nothing that is fetched. The terms bytes are passed on
 * unchanged, at most 16 KiB; the page parses them and checks their prices against the policy.
 *
 * Bounded: 4 sellers at a time and one deadline (45 s) for every read and retry wait of a refresh.
 * Cached as /agents.json is (cache.ts): a complete answer for 2 minutes, one with a failed read for
 * 15 s, the last answer served while the next refresh runs.
 */
import { base64urlEncode } from '@opentab/codec';
import type { CardResult } from '@useopentab/cli/agents';
import type { Context, Hono } from 'hono';
import type { IndexerClient } from '../src/api/indexer.js';
import {
  CCD_TAB_EXTENSION,
  isPublicHttpsUrl,
  MAX_CATALOG_REASON_CHARS,
  MAX_CATALOG_SELLERS,
  MAX_CATALOG_URL_CHARS,
  MAX_TERMS_BYTES,
  SELLER_CATALOGS_FORMAT,
  SELLER_CATALOGS_PATH,
  type SellerCatalog,
  type SellerCatalogs,
  termsUrlOfCard,
} from '../src/lib/sellerCatalogs.js';
import { cachedReads } from './cache.js';
import type { Logger } from './log.js';

export interface CatalogReadPorts {
  /** The indexer the pages read (`indexerUrl`). */
  readonly indexer: Pick<IndexerClient, 'bureauEvents' | 'agent'>;
  /** An SSRF-safe GET of a card or a terms document (never throws). */
  readonly fetchDocument: (url: string, deadlineAt: number) => Promise<CardResult>;
}

export const CATALOG_READ_LIMITS = {
  /** Sellers read at once. */
  concurrency: 4,
  /** Every read and wait of one refresh ends within this. */
  deadlineMs: 45_000,
  /** A complete answer is reused this long. */
  freshMs: 120_000,
  /** An answer with a failed read is reused this long. */
  retryMs: 15_000,
  /** Registration events read per page, and the most pages read. */
  page: 500,
  maxPages: 20,
} as const;

const TOKEN = /^(0|[1-9][0-9]{0,19})$/;
const UTF8 = new TextDecoder('utf-8', { fatal: true });

const clip = (text: string, max = MAX_CATALOG_REASON_CHARS): string => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);
const messageOf = (e: unknown): string => clip(e instanceof Error ? e.message : String(e));
const urlOrNull = (u: string | null): string | null => (u === null || u.length > MAX_CATALOG_URL_CHARS ? null : u);

/** The registered sellers' tokens, in token order, and whether every page was read. */
async function registeredSellers(indexer: CatalogReadPorts['indexer']): Promise<{ readonly tokens: string[]; readonly complete: boolean }> {
  const tokens = new Set<string>();
  let since: string | undefined;
  for (let page = 0; page < CATALOG_READ_LIMITS.maxPages; page++) {
    const { items, next } = await indexer.bureauEvents({ kind: 'SellerRegistered', limit: CATALOG_READ_LIMITS.page, ...(since === undefined ? {} : { since }) });
    for (const e of items) {
      const token = e.data['sellerToken'];
      if (e.kind === 'SellerRegistered' && typeof token === 'string' && TOKEN.test(token)) tokens.add(token);
    }
    if (items.length < CATALOG_READ_LIMITS.page || next === null) {
      return { tokens: [...tokens].sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0)), complete: true };
    }
    since = next;
  }
  return { tokens: [...tokens].sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0)), complete: false };
}

/** One seller's terms document, or why there is none. Never throws. */
async function readCatalog(ports: CatalogReadPorts, token: string, deadlineAt: number): Promise<SellerCatalog> {
  const answer = (unread: boolean) => (error: string, cardUrl: string | null = null, termsUrl: string | null = null): SellerCatalog => ({
    token,
    catalog: { ok: false, cardUrl: urlOrNull(cardUrl), termsUrl: urlOrNull(termsUrl), unread, error: clip(error) },
  });
  /** The seller publishes no catalog the server can find. */
  const none = answer(false);
  /** A read failed: the seller may publish one. */
  const unread = answer(true);
  let cardUrl: string | null;
  try {
    cardUrl = (await ports.indexer.agent(token)).uri;
  } catch (e) {
    return unread(`its agent could not be read from the indexer: ${messageOf(e)}`);
  }
  if (cardUrl === null) return none('its agent has no card (no agent_uri)');
  if (cardUrl.length > MAX_CATALOG_URL_CHARS) return none(`its card URL is longer than ${MAX_CATALOG_URL_CHARS} characters`);
  if (!isPublicHttpsUrl(cardUrl)) return none('its card is not at an https URL on a public host', cardUrl);
  const card = await ports.fetchDocument(cardUrl, deadlineAt);
  if (!card.ok) return unread(`its card could not be fetched: ${card.error}`, cardUrl);
  let termsUrl: string | null;
  try {
    termsUrl = termsUrlOfCard(JSON.parse(UTF8.decode(card.body)));
  } catch {
    return none('its card is not JSON', cardUrl);
  }
  if (termsUrl === null) return none(`its card names no terms document (no termsUrl in a ${CCD_TAB_EXTENSION} extension)`, cardUrl);
  if (termsUrl.length > MAX_CATALOG_URL_CHARS) return none(`the terms URL its card names is longer than ${MAX_CATALOG_URL_CHARS} characters`, cardUrl);
  if (!isPublicHttpsUrl(termsUrl)) return none('the terms URL its card names is not https on a public host', cardUrl, termsUrl);
  const terms = await ports.fetchDocument(termsUrl, deadlineAt);
  if (!terms.ok) return unread(`its terms document could not be fetched: ${terms.error}`, cardUrl, termsUrl);
  if (terms.body.length > MAX_TERMS_BYTES) return none(`its terms document is larger than ${MAX_TERMS_BYTES / 1024} KiB`, cardUrl, termsUrl);
  return { token, catalog: { ok: true, cardUrl, termsUrl, body: base64urlEncode(terms.body) } };
}

export interface ReadCatalogsOptions {
  readonly now: () => number;
  readonly concurrency?: number;
  readonly deadlineMs?: number;
}

/** One refresh: the registered sellers, then each one's catalog, a few at a time, within one deadline. Never throws. */
export async function readSellerCatalogs(ports: CatalogReadPorts, opts: ReadCatalogsOptions): Promise<SellerCatalogs> {
  const startedAt = opts.now();
  const deadlineMs = opts.deadlineMs ?? CATALOG_READ_LIMITS.deadlineMs;
  const deadlineAt = startedAt + deadlineMs;
  const base = { format: SELLER_CATALOGS_FORMAT, network: 'testnet', readAt: new Date(startedAt).toISOString() } as const;
  let registered: Awaited<ReturnType<typeof registeredSellers>>;
  try {
    registered = await registeredSellers(ports.indexer);
  } catch (e) {
    return { ...base, error: `the indexer could not be read: ${messageOf(e)}`, complete: false, sellers: [] };
  }
  const tokens = registered.tokens.slice(0, MAX_CATALOG_SELLERS);
  const sellers = new Array<SellerCatalog>(tokens.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const i = next++;
      const token = tokens[i];
      if (token === undefined) return;
      sellers[i] =
        opts.now() >= deadlineAt
          ? { token, catalog: { ok: false, cardUrl: null, termsUrl: null, unread: true, error: `not read: over the ${deadlineMs / 1000} s limit` } }
          : await readCatalog(ports, token, deadlineAt);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(opts.concurrency ?? CATALOG_READ_LIMITS.concurrency, tokens.length)) }, worker));
  return { ...base, error: null, complete: registered.complete && registered.tokens.length <= MAX_CATALOG_SELLERS, sellers };
}

/**
 * True when no read failed: the answer is then reused for the longer time. A seller that publishes
 * no catalog is an answer, not a failure; a read that failed is tried again sooner.
 */
export function catalogsComplete(c: SellerCatalogs): boolean {
  return c.error === null && c.sellers.every((s) => s.catalog.ok || !s.catalog.unread);
}

/** The log fields of a refresh: counts only, never a URL or an error text. */
export function catalogLogFields(c: SellerCatalogs, ms: number): Readonly<Record<string, number | boolean>> {
  return {
    ms,
    sellers: c.sellers.length,
    indexerOk: c.error === null,
    complete: c.complete,
    catalogs: c.sellers.filter((s) => s.catalog.ok).length,
    none: c.sellers.filter((s) => !s.catalog.ok && !s.catalog.unread).length,
    unread: c.sellers.filter((s) => !s.catalog.ok && s.catalog.unread).length,
  };
}

/** `load` behind the cache of cache.ts, with this route's times. */
export function cachedSellerCatalogs(
  load: () => Promise<SellerCatalogs>,
  opts: { readonly now: () => number; readonly onRefresh?: (c: SellerCatalogs, ms: number) => void },
): () => Promise<SellerCatalogs> {
  return cachedReads(load, { now: opts.now, freshMs: CATALOG_READ_LIMITS.freshMs, retryMs: CATALOG_READ_LIMITS.retryMs, isComplete: catalogsComplete, onRefresh: opts.onRefresh });
}

/** Adds `GET /catalogs.json` (and HEAD) to `app`. */
export function sellerCatalogRoutes(app: Hono, reads: () => Promise<SellerCatalogs>, logger: Logger): void {
  app.get(SELLER_CATALOGS_PATH, async (c: Context) => {
    let body: string;
    try {
      body = JSON.stringify(await reads());
    } catch (e) {
      logger.warn('catalog_reads_failed', { name: e instanceof Error ? e.name : 'unknown' });
      return c.json({ error: 'catalogs_unavailable', message: 'The server could not read the sellers’ catalogs. Try again shortly.' }, 503, { 'Cache-Control': 'no-store' });
    }
    // The server keeps its own cache (above); the browser asks it each time.
    return c.body(body, 200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' });
  });
}
