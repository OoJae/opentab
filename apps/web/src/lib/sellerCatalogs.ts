/**
 * `GET /catalogs.json` (server/catalogs.ts): what each seller registered with tab_bureau sells and
 * the most a call costs, for the /sellers page.
 *
 * Where a seller's catalog is, for any seller: the ccd-tab/v1 terms document. The seller's agent
 * card (at its CIS-8004 agent_uri, which the indexer reports) declares the `urn:ccd-tab:v1`
 * extension, whose params name `termsUrl`; the seller's gate serves the document there
 * (`GET /.well-known/ccd-tab/terms`, services/tab-gate/src/terms.ts):
 * `{ binding, network, bureau, sellerToken, publicUrl, prices: [{ method, path, maxPriceMicroCcd }],
 * conditions? }`. A buyer reads the same card before its handshake (spec §5), the 402 of a paid
 * route names the same `termsUrl` (spec §4), and every tab agreement hashes the document's bytes into
 * its `terms_hash`. A seller's own API may describe more (Meter and Notary serve `GET /v1/catalog`),
 * but nothing in ccd-tab/v1 names such a route, so the page does not guess one.
 *
 * The prices are checked against the chain: SHA-256 of the JCS of the price map (`"[METHOD ]PATH"`
 * → microCCD, the gate's `PRICES`) is the price_schedule_hash `opentab init` registers in the seller
 * policy (@opentab/onboard's priceScheduleHash). A seller that computes its hash another way still
 * shows its prices, marked as not matching.
 *
 * The card and the terms are on the seller's origin: the page's Content Security Policy
 * (connect-src) does not allow it, and neither is served with CORS, so the server fetches them with
 * the SSRF-safe fetch it uses for /agents.json and passes the terms bytes on; the page parses them
 * and checks the hash itself (readTerms below).
 */
import { base64urlDecode, jcs, sha256, toHex } from '@opentab/codec';
import { z } from 'zod';
import { isoTime, u64String } from './schemas.js';

export const SELLER_CATALOGS_FORMAT = 'opentab-seller-catalogs/v1';
/** Same-origin path of the server's reads. */
export const SELLER_CATALOGS_PATH = '/catalogs.json';
/** The most sellers one answer covers (in token order). */
export const MAX_CATALOG_SELLERS = 200;
/** Largest terms document passed on (tab-gate's are a few hundred bytes). */
export const MAX_TERMS_BYTES = 16 * 1024;
/** Longest card or terms URL passed on. */
export const MAX_CATALOG_URL_CHARS = 2048;
/** Longest reason passed on. */
export const MAX_CATALOG_REASON_CHARS = 600;
const MAX_TERMS_BASE64 = Math.ceil((MAX_TERMS_BYTES * 4) / 3);
/** A bound for the browser's read: every seller at its largest, plus the envelope. */
export const MAX_SELLER_CATALOGS_CHARS = MAX_CATALOG_SELLERS * (MAX_TERMS_BASE64 + 2 * MAX_CATALOG_URL_CHARS + MAX_CATALOG_REASON_CHARS + 256) + 4096;

/** The ccd-tab/v1 extension of an agent card, whose params name the seller's terms document. */
export const CCD_TAB_EXTENSION = 'urn:ccd-tab:v1';

/** Top-level names reserved by RFC 2606: never a public host. */
const RESERVED_TLDS: ReadonlySet<string> = new Set(['test', 'example', 'invalid', 'localhost']);

/** True for an https URL on a host that can be public (not a name RFC 2606 reserves). */
export function isPublicHttpsUrl(text: string): boolean {
  try {
    const url = new URL(text);
    return url.protocol === 'https:' && !RESERVED_TLDS.has(url.hostname.split('.').at(-1) ?? '');
  } catch {
    return false;
  }
}

const url = z.string().max(MAX_CATALOG_URL_CHARS);
const reason = z.string().max(MAX_CATALOG_REASON_CHARS);

export const sellerCatalogSchema = z.strictObject({
  token: u64String,
  /**
   * The terms document the seller's card names, as base64url of its exact bytes; or why there is
   * none. `cardUrl` is the agent_uri the server read the card from, `termsUrl` the card's. `unread`
   * when a read failed (the indexer, a fetch, the server's deadline), so the seller may well publish
   * one; otherwise the seller publishes none the server can find.
   */
  catalog: z.union([
    z.strictObject({ ok: z.literal(true), cardUrl: url, termsUrl: url, body: z.string().max(MAX_TERMS_BASE64).regex(/^[A-Za-z0-9_-]*$/) }),
    z.strictObject({ ok: z.literal(false), cardUrl: url.nullable(), termsUrl: url.nullable(), unread: z.boolean(), error: reason }),
  ]),
});
export type SellerCatalog = z.infer<typeof sellerCatalogSchema>;

export const sellerCatalogsSchema = z.strictObject({
  format: z.literal(SELLER_CATALOGS_FORMAT),
  network: z.literal('testnet'),
  readAt: isoTime,
  /** Why no seller was read (the indexer did not answer), else null. */
  error: reason.nullable(),
  /** Every page of registrations was read and no seller was left out by MAX_CATALOG_SELLERS. */
  complete: z.boolean(),
  sellers: z.array(sellerCatalogSchema).max(MAX_CATALOG_SELLERS),
});
export type SellerCatalogs = z.infer<typeof sellerCatalogsSchema>;

/** The `termsUrl` an agent card's `urn:ccd-tab:v1` extension names, or null. */
export function termsUrlOfCard(card: unknown): string | null {
  if (typeof card !== 'object' || card === null) return null;
  const capabilities = (card as { capabilities?: unknown }).capabilities;
  if (typeof capabilities !== 'object' || capabilities === null) return null;
  const extensions = (capabilities as { extensions?: unknown }).extensions;
  if (!Array.isArray(extensions)) return null;
  for (const ext of extensions) {
    if (typeof ext !== 'object' || ext === null || (ext as { uri?: unknown }).uri !== CCD_TAB_EXTENSION) continue;
    const params = (ext as { params?: unknown }).params;
    const termsUrl = typeof params === 'object' && params !== null ? (params as { termsUrl?: unknown }).termsUrl : undefined;
    if (typeof termsUrl === 'string') return termsUrl;
  }
  return null;
}

/** One route of a terms document's price table, in the gate's order (the first match wins). */
export interface PriceRoute {
  /** Upper-case method, or `*` for any. */
  readonly method: string;
  /** The exact path, or a prefix ending in `*`. */
  readonly path: string;
  /** The most one call costs, microCCD. */
  readonly maxPriceMicroCcd: bigint;
}

const termsSchema = z.object({
  binding: z.literal('ccd-tab/v1'),
  sellerToken: u64String,
  prices: z
    .array(
      z.object({
        method: z.string().regex(/^(\*|[A-Z]{3,7})$/),
        path: z.string().max(512).regex(/^\//),
        maxPriceMicroCcd: u64String,
      }),
    )
    .min(1)
    .max(256),
});

export type TermsCheck =
  | {
      readonly ok: true;
      readonly prices: readonly PriceRoute[];
      /** SHA-256 of JCS(price map), lowercase hex. */
      readonly priceScheduleHash: string;
      /** It is the seller policy's price_schedule_hash. */
      readonly matchesPolicy: boolean;
    }
  | { readonly ok: false; readonly reason: string };

/** The price map the gate is configured with (`PRICES`), rebuilt from a terms document's table. */
export function priceMap(prices: readonly PriceRoute[]): Record<string, string> {
  const map: Record<string, string> = {};
  for (const p of prices) map[p.method === '*' ? p.path : `${p.method} ${p.path}`] = p.maxPriceMicroCcd.toString();
  return map;
}

/** SHA-256 of JCS(price map): the price_schedule_hash `opentab init` registers. */
export function priceScheduleHashOf(prices: readonly PriceRoute[]): string {
  return toHex(sha256(jcs(priceMap(prices))));
}

const UTF8 = new TextDecoder('utf-8', { fatal: true });

/**
 * Reads a terms document passed on by the server (base64url of its bytes) for seller `token`, and
 * checks its prices against the policy's `priceScheduleHash`.
 */
export function readTerms(body: string, token: string, policyPriceScheduleHash: string): TermsCheck {
  let doc: unknown;
  try {
    doc = JSON.parse(UTF8.decode(base64urlDecode(body)));
  } catch {
    return { ok: false, reason: 'its terms document is not JSON' };
  }
  const parsed = termsSchema.safeParse(doc);
  if (!parsed.success) return { ok: false, reason: 'its terms document is not a ccd-tab/v1 terms document with a price table' };
  if (parsed.data.sellerToken !== token) return { ok: false, reason: `its terms document is the terms of agent ${parsed.data.sellerToken}` };
  const prices = parsed.data.prices.map((p) => ({ method: p.method, path: p.path, maxPriceMicroCcd: BigInt(p.maxPriceMicroCcd) }));
  const priceScheduleHash = priceScheduleHashOf(prices);
  return { ok: true, prices, priceScheduleHash, matchesPolicy: priceScheduleHash === policyPriceScheduleHash.toLowerCase() };
}
