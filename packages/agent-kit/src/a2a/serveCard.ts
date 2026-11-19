/**
 * Content-addressed Agent Card hosting. The exact card bytes are served at
 * `/cards/<sha256 hex>.json` (immutable: the hash is what the registry pins as `metadata_hash`), and
 * `/.well-known/agent-card.json` redirects to the current card.
 */
import { sha256, toHex } from '@opentab/codec';
import type { Env, Hono } from 'hono';
import { AGENT_CARD_WELL_KNOWN_PATH, type AgentCard, parseAgentCard } from './card.js';

export const CARD_PATH_PREFIX = '/cards/';
const CARD_FILE_RE = /^([0-9a-f]{64})\.json$/;

/** The content-addressed path of `cardBytes`: `/cards/<sha256 hex>.json`. */
export function cardPath(cardBytes: Uint8Array): string {
  return `${CARD_PATH_PREFIX}${toHex(sha256(cardBytes))}.json`;
}

export interface ServedCard {
  /** The current card, parsed. */
  readonly card: AgentCard;
  /** SHA-256 of the current card bytes, lowercase hex (the registry's `metadata_hash`). */
  readonly sha256: string;
  /** Path of the current card. */
  readonly path: string;
  /** Absolute URL of the current card, when `publicBaseUrl` was given (the registry's `agent_uri`). */
  readonly url: string | undefined;
}

export interface ServeCardOptions {
  /**
   * Earlier cards to keep serving at their own hash paths, so a reader holding an older pinned
   * `agent_uri` still gets exactly the bytes it pinned.
   */
  readonly previous?: readonly Uint8Array[];
  /** Public origin (e.g. from `PUBLIC_BASE_URL`); makes the redirect and `url` absolute. */
  readonly publicBaseUrl?: string;
}

function checkCard(bytes: Uint8Array, which: string): AgentCard {
  const parsed = parseAgentCard(bytes);
  if (!parsed.ok) throw new TypeError(`${which} is not a valid A2A v1.0 agent card: ${parsed.issues.join('; ')}`);
  return parsed.card;
}

/**
 * Registers the card routes on `app`. Every card is validated first (throws on an invalid card, so
 * a bad deploy fails at startup). Call once per app.
 */
export function serveCard<E extends Env>(app: Hono<E>, cardBytes: Uint8Array, opts: ServeCardOptions = {}): ServedCard {
  const card = checkCard(cardBytes, 'the card');
  const cards = new Map<string, Uint8Array>();
  (opts.previous ?? []).forEach((b, i) => {
    checkCard(b, `previous card ${i}`);
    cards.set(toHex(sha256(b)), Uint8Array.from(b));
  });
  const current = toHex(sha256(cardBytes));
  cards.set(current, Uint8Array.from(cardBytes));
  const base = opts.publicBaseUrl?.replace(/\/+$/, '');
  const path = `${CARD_PATH_PREFIX}${current}.json`;

  app.get(`${CARD_PATH_PREFIX}:file`, (c) => {
    const m = CARD_FILE_RE.exec(c.req.param('file') ?? '');
    const bytes = m === null ? undefined : cards.get(m[1] as string);
    if (m === null || bytes === undefined) return c.json({ error: 'not_found', message: 'no card with this hash' }, 404);
    const etag = `"${m[1]}"`;
    const headers = {
      'Content-Type': 'application/json',
      'Cache-Control': 'public, max-age=31536000, immutable',
      ETag: etag,
      'Access-Control-Allow-Origin': '*',
      'X-Content-Type-Options': 'nosniff',
    };
    if (c.req.header('if-none-match')?.split(',').some((t) => t.trim() === etag || t.trim() === `W/${etag}`) === true) {
      return c.body(null, 304, headers);
    }
    return c.body(Uint8Array.from(bytes), 200, headers);
  });

  app.get(AGENT_CARD_WELL_KNOWN_PATH, (c) =>
    c.body(null, 302, {
      Location: `${base ?? ''}${path}`,
      'Cache-Control': 'no-cache',
      'Access-Control-Allow-Origin': '*',
    }),
  );

  return { card, sha256: current, path, url: base === undefined ? undefined : `${base}${path}` };
}
