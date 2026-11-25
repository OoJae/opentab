/**
 * Which URLs an agent card declares, and whether a dialled handshake URL is one of them.
 *
 * Declared URLs are read from the A2A card fields `url`, `supportedInterfaces[].url` and
 * `additionalInterfaces[].url`, from `services[]` / `endpoints[]` entries (`url` or `endpoint`), and
 * from the `handshakeUrl` of the card's ccd-tab/v1 extension (`urn:ccd-tab:v1`), where onboarding
 * names a seller's handshake, also when it is served from another origin than the agent's.
 * A dialled URL is declared when it equals a declared URL, or when it is the well-known handshake
 * path at the origin of a declared URL: `/.well-known/` paths belong to the origin (RFC 8615).
 */
import { HANDSHAKE_PATH } from './wire.js';

/**
 * The URI of OpenTab's A2A card extension, whose params name a seller's `handshakeUrl`. The one
 * exported constant is `CCD_TAB_EXTENSION_URI` of @opentab/agent-kit, which builds the extension;
 * this package does not depend on agent-kit, so it keeps the spec's URN (spec §5) privately.
 */
const CCD_TAB_EXTENSION_URI = 'urn:ccd-tab:v1';

/** At most this many entries are read from each card list. */
const MAX_ENTRIES = 64;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function entries(v: unknown): unknown[] {
  return Array.isArray(v) ? v.slice(0, MAX_ENTRIES) : [];
}

function parseHttpUrl(s: unknown): URL | null {
  if (typeof s !== 'string' || s.length > 2048) return null;
  try {
    const u = new URL(s);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u : null;
  } catch {
    return null;
  }
}

/** Every http(s) URL the card declares, parsed. Malformed entries are skipped. */
export function declaredUrls(card: unknown): URL[] {
  if (!isRecord(card)) return [];
  const raw: unknown[] = [card.url];
  for (const list of [card.supportedInterfaces, card.additionalInterfaces]) {
    for (const e of entries(list)) if (isRecord(e)) raw.push(e.url);
  }
  for (const list of [card.services, card.endpoints]) {
    for (const e of entries(list)) if (isRecord(e)) raw.push(e.url, e.endpoint);
  }
  const extensions = isRecord(card.capabilities) ? card.capabilities.extensions : undefined;
  for (const e of entries(extensions)) {
    if (isRecord(e) && e.uri === CCD_TAB_EXTENSION_URI && isRecord(e.params)) raw.push(e.params.handshakeUrl);
  }
  return raw.map(parseHttpUrl).filter((u): u is URL => u !== null);
}

/** True when the card declares `dialled` (see the module comment for the rule). */
export function isUrlDeclared(dialled: string, card: unknown): boolean {
  const target = parseHttpUrl(dialled);
  if (target === null) return false;
  const wellKnown = target.pathname === HANDSHAKE_PATH && target.search === '' && target.hash === '';
  return declaredUrls(card).some((d) => d.href === target.href || (wellKnown && d.origin === target.origin));
}
