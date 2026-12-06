/**
 * The live reads behind `GET /catalogs.json` (catalogs.ts): the indexer at `INDEXER_URL` (the web
 * app's own client and schemas) and the CLI's SSRF-safe card fetch for the cards and the terms
 * documents. server.ts imports this module, so tests of the server never reach the network.
 */
import { fetchCard } from '@useopentab/cli/agents';
import { httpIndexerClient } from '../src/api/indexer.js';
import type { SellerCatalogs } from '../src/lib/sellerCatalogs.js';
import { cachedSellerCatalogs, type CatalogReadPorts, catalogLogFields, readSellerCatalogs } from './catalogs.js';
import type { Logger } from './log.js';

/** `GET /catalogs.json`'s source: live reads behind the cache; nothing is read before the first request. */
export function liveSellerCatalogs(indexerUrl: string, logger: Logger, now: () => number = Date.now): () => Promise<SellerCatalogs> {
  const ports: CatalogReadPorts = {
    indexer: httpIndexerClient(indexerUrl),
    fetchDocument: (url, deadlineAt) => fetchCard(url, { now, deadlineAt }),
  };
  return cachedSellerCatalogs(() => readSellerCatalogs(ports, { now }), {
    now,
    onRefresh: (c, ms) => logger.info('catalog_reads', catalogLogFields(c, ms)),
  });
}
