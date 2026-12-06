/**
 * Runtime configuration: what one build needs to know about the deployment it runs in.
 *
 * The production server (server/config.ts) builds it from the environment and serves it as
 * `GET /config.json`; the browser fetches and re-parses it with the same schema at start-up, so one
 * build serves any domain. Nothing here is secret.
 */
import { z } from 'zod';

/** Hosts that may be reached over plain http (local development only). */
const LOCAL_HOSTS: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '[::1]']);

const U64_MAX = (1n << 64n) - 1n;

/**
 * True for an absolute https URL (http only for localhost) without credentials, query or fragment.
 * Service URLs are joined with API paths, so anything beyond scheme, host and path is refused.
 */
export function isAllowedServiceUrl(text: string): boolean {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return false;
  }
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') return false;
  if (url.protocol === 'https:') return true;
  return url.protocol === 'http:' && LOCAL_HOSTS.has(url.hostname);
}

/** Removes trailing slashes so that `${base}/v1/...` never doubles a slash. */
export function trimBase(url: string): string {
  return url.replace(/\/+$/, '');
}

const serviceUrl = z
  .string()
  .max(512)
  .refine(isAllowedServiceUrl, 'must be an https URL without credentials, query or fragment (http only for localhost)')
  .transform(trimBase);

/** True for a same-origin absolute path such as `/evidence/demo.json` (no `..`, no `//`). */
export function isSameOriginPath(text: string): boolean {
  return /^\/[A-Za-z0-9._~\-/]*$/.test(text) && !text.includes('//') && !text.split('/').includes('..');
}

/** An evidence bundle location: a service URL or a same-origin path. */
const evidenceLocation = z
  .string()
  .max(512)
  .refine((s) => isSameOriginPath(s) || isAllowedServiceUrl(s), 'must be an https URL or a same-origin path');

const u64Decimal = z
  .string()
  .regex(/^(0|[1-9][0-9]{0,19})$/, 'must be a decimal integer')
  .refine((s) => /^[0-9]{1,20}$/.test(s) && BigInt(s) <= U64_MAX, 'must fit in u64');

export const runtimeConfigSchema = z.strictObject({
  /** Only Concordium testnet is supported. */
  network: z.literal('testnet'),
  /** Base URL of the indexer / standing API. */
  indexerUrl: serviceUrl,
  /** Base URL of the facilitator (sponsor builds). */
  facilitatorUrl: serviceUrl,
  /** Base URL of the Bureau attestor (verifier). */
  verifierUrl: serviceUrl,
  /** `tab_bureau` instance index (subindex 0). */
  bureauIndex: u64Decimal,
  /** Where the published evidence bundle lives, or null when none is published. */
  evidenceUrl: evidenceLocation.nullable(),
  /**
   * The Concordium node the verify page reads over gRPC-web (with a port when it is not 443), for
   * what the indexer does not report: reject codes, views at a block, RegisterData payloads.
   */
  nodeUrl: serviceUrl,
  /**
   * Scout's public base URL, for the verify page's live run (`/v1/live-run…`), or null when this
   * deployment offers none. Absent counts as null.
   */
  scoutUrl: serviceUrl.nullable().default(null),
});

export type RuntimeConfig = z.infer<typeof runtimeConfigSchema>;

/** CCDExplorer base for testnet. */
export const EXPLORER_BASE = 'https://ccdexplorer.io/testnet';
