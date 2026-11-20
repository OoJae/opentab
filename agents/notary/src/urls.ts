/**
 * URLs in Agent Cards: where they are, whether they are safe, and which hosts they name.
 *
 * A card URL is safe when it is absolute `https:` without credentials, and its host is a public DNS
 * name: no IP literal (WHATWG parsing normalizes `0x7f.1` and friends to dotted quads first), no
 * single-label name, and no `localhost`, `.local`, `.internal`, `.lan` or `.home.arpa` name.
 */
import { domainToASCII } from 'node:url';
import { BADGE_EXTENSION_URI } from '@opentab/agent-kit';
import { isIpLiteral } from '@opentab/registry';
import { DELEGATED_TLDS, RESERVED_TLDS } from './tlds.js';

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
/** Runs of the characters a host name is written with, dots included. */
const TOKEN_RE = /[\p{L}\p{N}\p{M}_.-]+/gu;
const IPV4_RE = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;
const NON_ASCII_RE = /[^\x00-\x7f]/;
/** Defanged dots: `[.]`, `(.)`, `{.}`, `[dot]`, `(dot)`, `{dot}`, with any spacing around them. */
const DEFANGED_DOT_RE = /\s*(?:\[\.\]|\(\.\)|\{\.\}|\[dot\]|\(dot\)|\{dot\})\s*/gi;
/** A dot written as a word or set apart by spaces between two words (`evil dot example`, `evil . example`). */
const SPACED_DOT_RE = /(?<=[\p{L}\p{N}])\s+(?:dot|\.)\s+(?=[\p{L}\p{N}])/giu;

/** Text as a reader sees it: invisible format characters (Unicode Cf) removed, then NFKC-folded (full-width forms become ASCII). */
export function visibleText(text: string): string {
  return text.replace(/\p{Cf}/gu, '').normalize('NFKC');
}

/** True when `label` ends a real host name: a delegated or special-use TLD, or an internationalized one. */
function isTldLabel(label: string): boolean {
  return DELEGATED_TLDS.has(label) || RESERVED_TLDS.has(label) || label.startsWith('xn--') || NON_ASCII_RE.test(label);
}

/** The host a dotted word names, lowercased and in ASCII (punycode), or null when it names none. */
function wordHost(word: string): string | null {
  const name = word.replace(/^[._-]+|[._-]+$/g, '').toLowerCase();
  const labels = name.split('.');
  if (labels.length < 2) return null;
  const last = labels[labels.length - 1] as string;
  if (!IPV4_RE.test(name) && labels[0] !== 'www' && !isTldLabel(last)) return null;
  return domainToASCII(name) || name;
}

/**
 * Host names in free text, lowercased: the host of every URL with a scheme (whatever it is), and
 * every bare dotted name that ends in a real top-level domain (delegated in the root zone, special-use
 * such as `.example`, `.local` or `.onion`, or internationalized), starts with `www.`, or is an IPv4
 * address. Dotted words that are not host names (rule ids such as `badge.present`, file names such as
 * `agent.json`, JSON paths such as `capabilities.extensions`, `Node.js`, `v1.0`, `e.g.`) are not
 * returned. A name under a delegated TLD always is, even when it reads like a file name
 * (`README.md`: `.md` is a country TLD). The text is read as a reader would see it: invisible
 * format characters (zero-width spaces, soft hyphens, bidi controls) are dropped, full-width forms
 * folded (NFKC), and ideographic dots, defanged dots (`[.]`, `(dot)`) and dots written as a word or
 * set apart by spaces (`evil dot example`, `evil . example`) count as dots.
 */
export function textHosts(text: string): Set<string> {
  const hosts = new Set<string>();
  const normalized = visibleText(text).replace(/[。｡]/g, '.').replace(DEFANGED_DOT_RE, '.').replace(SPACED_DOT_RE, '.');
  for (const m of normalized.matchAll(URL_RE)) {
    try {
      hosts.add(new URL(m[0]).host.toLowerCase());
    } catch {
      hosts.add(m[0].toLowerCase());
    }
  }
  for (const m of normalized.matchAll(TOKEN_RE)) {
    // Consecutive dots cannot sit inside a host name, so they separate words.
    for (const word of m[0].split(/\.{2,}/)) {
      const host = wordHost(word);
      if (host !== null) hosts.add(host);
    }
  }
  return hosts;
}
