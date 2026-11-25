/**
 * The run records under `/evidence/*`, served from one directory (`EVIDENCE_DIR`, by default the
 * repository's e2e/runs, which the image contains):
 *
 *   GET /evidence/latest.json   the newest hosted record (`YYYY-MM-DD-hosted-HHMMSSZ`, the deployed
 *                               agents' activity, not CI), else the newest default-path record
 *                               (`YYYY-MM-DD-golden-path-HHMMSSZ`); never an extended one
 *   GET /evidence/index.json    every record, newest first, and which one is latest
 *   GET /evidence/<id>.json     one record by run id, an extended one included
 *
 * A request never names a path. Its id must match the runner's id pattern and must be the name of a
 * regular file (not a link, not a directory) found by listing the directory; anything else under
 * `/evidence/` is 404. Records larger than the CLI's bundle limit are not listed.
 */
import { constants, type Dirent } from 'node:fs';
import { lstat, open, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { Context, Hono } from 'hono';
import { MAX_BUNDLE_BYTES } from '@useopentab/cli/bundle';
import { EVIDENCE_INDEX_FORMAT, type EvidenceIndex, evidenceKind, isEvidenceId, latestOf, newestFirst } from '../src/lib/evidence.js';

/** Lists the directory's run records, newest first. A missing or unreadable directory lists none. */
export async function listEvidence(dir: string): Promise<EvidenceIndex> {
  let entries: Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return { format: EVIDENCE_INDEX_FORMAT, latest: null, records: [] };
  }
  const records: EvidenceIndex['records'] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const id = entry.name.slice(0, -'.json'.length);
    if (!isEvidenceId(id)) continue;
    // The name comes from the listing, never from a request.
    const stat = await lstat(join(dir, entry.name)).catch(() => null);
    if (stat === null || !stat.isFile() || stat.size > MAX_BUNDLE_BYTES) continue;
    records.push({ id, kind: evidenceKind(id), bytes: stat.size });
  }
  records.sort((a, b) => newestFirst(a.id, b.id));
  return { format: EVIDENCE_INDEX_FORMAT, latest: latestOf(records.map((r) => r.id)), records };
}

const JSON_TYPE = 'application/json; charset=utf-8';

function notFound(c: Context): Response {
  return c.text('Not Found', 404, { 'Cache-Control': 'no-store' });
}

/** Reads a listed record without following a link that replaced it after the listing. */
async function readRecord(dir: string, id: string): Promise<Uint8Array<ArrayBuffer> | null> {
  const handle = await open(join(dir, `${id}.json`), constants.O_RDONLY | constants.O_NOFOLLOW).catch(() => null);
  if (handle === null) return null;
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_BUNDLE_BYTES) return null;
    return new Uint8Array(await handle.readFile());
  } catch {
    return null;
  } finally {
    await handle.close();
  }
}

async function serveRecord(c: Context, dir: string, id: string | null, cache: string): Promise<Response> {
  const body = id === null ? null : await readRecord(dir, id);
  if (body === null) return notFound(c);
  return c.body(body, 200, { 'Content-Type': JSON_TYPE, 'Cache-Control': cache });
}

/** Adds the `/evidence/*` routes for `dir` to `app` (GET and HEAD; other methods fall through to 405). */
export function evidenceRoutes(app: Hono, dir: string): void {
  app.get('/evidence/latest.json', async (c) => serveRecord(c, dir, (await listEvidence(dir)).latest, 'no-cache'));
  app.get('/evidence/index.json', async (c) => c.body(JSON.stringify(await listEvidence(dir)), 200, { 'Content-Type': JSON_TYPE, 'Cache-Control': 'no-cache' }));
  app.get('/evidence/*', async (c) => {
    const name = c.req.path.slice('/evidence/'.length);
    const id = name.endsWith('.json') ? name.slice(0, -'.json'.length) : '';
    if (!isEvidenceId(id)) return notFound(c);
    const listed = (await listEvidence(dir)).records.some((r) => r.id === id);
    return serveRecord(c, dir, listed ? id : null, 'public, max-age=3600');
  });
}
