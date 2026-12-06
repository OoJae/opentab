/**
 * The web server's reads of the registered sellers' terms documents (`GET /catalogs.json`,
 * server/catalogs.ts), fetched from this site's own origin. The first request after the server
 * starts waits for its first refresh (at most about 45 s), hence the long timeout.
 */
import { MAX_SELLER_CATALOGS_CHARS, SELLER_CATALOGS_PATH, type SellerCatalogs, sellerCatalogsSchema } from '../lib/sellerCatalogs.js';
import { type FetchFn, requestJson } from '../lib/http.js';

/** Longer than the server's refresh deadline (45 s). */
export const SELLER_CATALOGS_TIMEOUT_MS = 60_000;

export function httpSellerCatalogs(fetchFn: FetchFn = (i, init) => fetch(i, init)): () => Promise<SellerCatalogs> {
  return () => requestJson(fetchFn, SELLER_CATALOGS_PATH, sellerCatalogsSchema, { timeoutMs: SELLER_CATALOGS_TIMEOUT_MS, maxChars: MAX_SELLER_CATALOGS_CHARS });
}
