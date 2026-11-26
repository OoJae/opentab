/**
 * Which URLs an agent card declares, and whether a dialled handshake URL is one of them.
 *
 * Declared URLs are read from the A2A card fields `url`, `supportedInterfaces[].url` and
 * `additionalInterfaces[].url`, from `services[]` / `endpoints[]` entries (`url` or `endpoint`), and
 * from the `handshakeUrl` of the card's ccd-tab/v1 extension (`urn:ccd-tab:v1`), where onboarding
 * names a seller's handshake, also when it is served from another origin than the agent's.
 * A dialled URL is declared when it equals a declared URL, or when it is the well-known handshake
 * path at the origin of a declared URL: `/.well-known/` paths belong to the origin (RFC 8615).
 *
 * The same extension's `handshakeBindings` says which bindings of the handshake the seller answers
 * (spec §5.1): `http` (the well-known route) and `a2a` (A2A `SendMessage` at the card's JSON-RPC
 * interface). A card without it answers the HTTP binding only.
 *
 * Pure (it imports wire.ts, which needs only @opentab/codec and zod), so the web app's /agents page
 * reads a card with it through `@opentab/handshake/card`, as a buyer does.
 */
import { CCD_TAB_EXTENSION_URI, HANDSHAKE_PATH } from './wire.js';

/** At most this many entries are read from each card list. */
const MAX_ENTRIES = 64;

/** The handshake's bindings (spec §5.1). */
export const HANDSHAKE_BINDINGS = ['http', 'a2a'] as const;
export type HandshakeBinding = (typeof HANDSHAKE_BINDINGS)[number];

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

/** The params of the card's ccd-tab/v1 extension, if it has one. */
function ccdTabParams(card: unknown): Record<string, unknown> | null {
  if (!isRecord(card) || !isRecord(card.capabilities)) return null;
  for (const e of entries(card.capabilities.extensions)) {
    if (isRecord(e) && e.uri === CCD_TAB_EXTENSION_URI) return isRecord(e.params) ? e.params : {};
  }
  return null;
}

/**
 * The handshake bindings the card declares in its ccd-tab/v1 `handshakeBindings`, in the card's
 * order, unknown names skipped; `['http']` when the card names none.
 */
export function declaredHandshakeBindings(card: unknown): HandshakeBinding[] {
  const listed = entries(ccdTabParams(card)?.handshakeBindings).filter((b): b is HandshakeBinding =>
    (HANDSHAKE_BINDINGS as readonly unknown[]).includes(b),
  );
  const unique = [...new Set(listed)];
  return unique.length === 0 ? ['http'] : unique;
}

/**
 * True when the card's ccd-tab/v1 extension lists `handshakeBindings` at all; without the list,
 * {@link declaredHandshakeBindings} answers the default, `['http']`.
 */
export function statesHandshakeBindings(card: unknown): boolean {
  return Array.isArray(ccdTabParams(card)?.handshakeBindings);
}

/**
 * The card's A2A endpoint: the URL of its first JSON-RPC interface of A2A major version 1, in
 * WHATWG canonical form, or null. With `origin`, only an interface at that origin counts: a buyer
 * dials the seller's origin it was given, never a host the card alone names (spec §5.1).
 */
export function a2aEndpointUrl(card: unknown, origin?: string): string | null {
  if (!isRecord(card)) return null;
  const only = origin === undefined ? null : parseHttpUrl(origin)?.origin;
  if (only === undefined) return null;
  for (const i of entries(card.supportedInterfaces)) {
    if (!isRecord(i) || i.protocolBinding !== 'JSONRPC' || typeof i.protocolVersion !== 'string') continue;
    if (i.protocolVersion.split('.')[0] !== '1') continue;
    const url = parseHttpUrl(i.url);
    if (url === null || url.username !== '' || url.password !== '' || url.hash !== '') continue;
    if (only === null || url.origin === only) return url.href;
  }
  return null;
}
