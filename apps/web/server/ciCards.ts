/**
 * CI agent cards under `/ci/cards/*`, served from one committed directory (`CI_CARDS_DIR`, by
 * default the repository's e2e/testnet/cards, which the image contains). Each file holds the exact
 * bytes an e2e run pinned on chain with setAgentURI (e2e/testnet/notary-repair.ts), so the CI
 * agent's badge recomputes valid wherever it is checked: tab-gate's P1 badge check, the hosted
 * check-badge, the indexer and `opentab verify demo`.
 *
 *   GET /ci/cards/<name>.json   the file's bytes, unchanged
 *
 * A name is `agent-<token>-<YYYY-MM-DD>-<HHMMSS>Z`: one file per repair run, never rewritten, so a
 * pinned URL keeps serving the bytes it pinned and an older run record stays checkable. As with the
 * run records (evidence.ts), a request never names a path: the name must match that pattern and be
 * a regular file (not a link) found by listing the directory; anything else is 404. Cards larger
 * than a registry card may be (64 KiB) are not served.
 */
import { constants, type Dirent } from 'node:fs';
import { open, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { Context, Hono } from 'hono';

/** `agent-<token id>-<UTC date>-<HHMMSS>Z`, the file name without `.json`. */
export const CI_CARD_NAME = /^agent-(0|[1-9][0-9]{0,19})-(\d{4}-\d{2}-\d{2})-(\d{6})Z$/;

/** Largest card served: the registry's card limit. */
export const MAX_CI_CARD_BYTES = 64 * 1024;

export function isCiCardName(name: string): boolean {
  return CI_CARD_NAME.test(name);
}

/** The names (without `.json`) of the directory's card files; none when it is missing or unreadable. */
export async function listCiCards(dir: string): Promise<string[]> {
  let entries: Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries.filter((e) => e.isFile() && e.name.endsWith('.json')).map((e) => e.name.slice(0, -'.json'.length)).filter(isCiCardName);
}

/** Reads a listed card without following a link that replaced it after the listing. */
async function readCard(dir: string, name: string): Promise<Uint8Array<ArrayBuffer> | null> {
  const handle = await open(join(dir, `${name}.json`), constants.O_RDONLY | constants.O_NOFOLLOW).catch(() => null);
  if (handle === null) return null;
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_CI_CARD_BYTES) return null;
    return new Uint8Array(await handle.readFile());
  } catch {
    return null;
  } finally {
    await handle.close();
  }
}

function notFound(c: Context): Response {
  return c.text('Not Found', 404, { 'Cache-Control': 'no-store' });
}

/** Adds `GET /ci/cards/*` for `dir` to `app` (GET and HEAD; other methods fall through to 405). */
export function ciCardRoutes(app: Hono, dir: string): void {
  app.get('/ci/cards/*', async (c) => {
    const file = c.req.path.slice('/ci/cards/'.length);
    const name = file.endsWith('.json') ? file.slice(0, -'.json'.length) : '';
    if (!isCiCardName(name) || !(await listCiCards(dir)).includes(name)) return notFound(c);
    const body = await readCard(dir, name);
    if (body === null) return notFound(c);
    // A name is never rewritten, so its bytes may be cached; an hour keeps a mistaken deploy short-lived.
    return c.body(body, 200, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=3600' });
  });
}
