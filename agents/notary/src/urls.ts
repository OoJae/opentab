/**
 * URLs in Agent Cards: where they are, whether they are safe, and which hosts they name.
 *
 * A card URL is safe when it is absolute `https:` without credentials, and its host is a public DNS
 * name: no IP literal (WHATWG parsing normalizes `0x7f.1` and friends to dotted quads first), no
 * single-label name, and no `localhost`, `.local`, `.internal`, `.lan` or `.home.arpa` name.
 */
import { BADGE_EXTENSION_URI } from '@opentab/agent-kit';
import { isIpLiteral } from '@opentab/registry';

export type UrlProblem = 'invalid' | 'not_https' | 'credentials' | 'ip_literal' | 'private_host';

const PRIVATE_SUFFIXES = ['.localhost', '.local', '.internal', '.lan', '.home.arpa', '.intranet'];

/** The problems of one URL; empty when it is safe. */
export function urlProblems(raw: string): UrlProblem[] {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return ['invalid'];
  }
  const problems: UrlProblem[] = [];
  if (u.protocol !== 'https:') problems.push('not_https');
  if (u.username !== '' || u.password !== '') problems.push('credentials');
  const host = u.hostname.toLowerCase();
  if (isIpLiteral(host.replace(/^\[|\]$/g, ''))) problems.push('ip_literal');
  else if (host === 'localhost' || !host.includes('.') || PRIVATE_SUFFIXES.some((s) => host.endsWith(s))) problems.push('private_host');
  return problems;
}

/** A URL found in a card, with the JSON path it sits at. */
export interface CardUrl {
  readonly path: string;
  readonly url: string;
  /** Inside the Concordium badge block (its URLs are fixed by the badge format). */
  readonly badge: boolean;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Every URL-valued field a card may carry (A2A v1.0 and v0.3 fields, snake_case spellings, services, extensions). */
export function cardUrls(card: unknown): CardUrl[] {
  const out: CardUrl[] = [];
  if (!isRecord(card)) return out;
  const add = (path: string, v: unknown, badge = false): void => {
    if (typeof v === 'string') out.push({ path, url: v, badge });
  };
  const each = (key: string, field: string): void => {
    const list = card[key];
    if (Array.isArray(list)) list.forEach((x, i) => isRecord(x) && add(`${key}.${i}.${field}`, x[field]));
  };
  add('url', card['url']);
  for (const k of ['documentationUrl', 'documentation_url', 'iconUrl', 'icon_url']) add(k, card[k]);
  if (isRecord(card['provider'])) add('provider.url', card['provider']['url']);
  each('supportedInterfaces', 'url');
  each('supported_interfaces', 'url');
  each('additionalInterfaces', 'url');
  each('services', 'endpoint');
  const caps = card['capabilities'];
  const exts = isRecord(caps) && Array.isArray(caps['extensions']) ? caps['extensions'] : [];
  exts.forEach((ext, i) => {
    if (!isRecord(ext) || !isRecord(ext['params'])) return;
    const p = ext['params'];
    const base = `capabilities.extensions.${i}.params`;
    const badge = ext['uri'] === BADGE_EXTENSION_URI;
    for (const k of ['termsUrl', 'handshakeUrl', 'terms', 'handshake']) add(`${base}.${k}`, p[k], badge);
    if (isRecord(p['verification'])) for (const k of ['verifyUrl', 'mcp', 'docs']) add(`${base}.verification.${k}`, p['verification'][k], badge);
  });
  return out;
}

/** Lowercased hosts of the card's URLs outside the badge block (unparseable URLs count by their text). */
export function cardHosts(card: unknown): Set<string> {
  const hosts = new Set<string>();
  for (const u of cardUrls(card)) {
    if (u.badge) continue;
    try {
      hosts.add(new URL(u.url.trim()).host.toLowerCase());
    } catch {
      hosts.add(`unparseable:${u.url}`);
    }
  }
  return hosts;
}

const URL_RE = /[a-z][a-z0-9+.-]*:\/\/[^\s"'<>)]+/gi;
const DOMAIN_RE = /\b(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}\b/gi;

/** Host-like tokens in free text: URLs and bare domain names, lowercased. */
export function textHosts(text: string): Set<string> {
  const hosts = new Set<string>();
  for (const m of text.matchAll(URL_RE)) {
    try {
      hosts.add(new URL(m[0]).host.toLowerCase());
    } catch {
      hosts.add(m[0].toLowerCase());
    }
  }
  for (const m of text.matchAll(DOMAIN_RE)) hosts.add(m[0].toLowerCase());
  return hosts;
}
