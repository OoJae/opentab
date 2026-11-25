/**
 * The server opens a listed run record without following a link (server/evidence.ts, O_NOFOLLOW):
 * a record the listing saw as a regular file and that a link replaced before it was opened is not
 * served. The listing is made to see the link as a regular file, which is what it saw before the
 * swap; evidenceServer.test.ts tests the listing itself.
 */
import type { Dirent } from 'node:fs';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { createWebServer } from '../server/app.js';
import { listEvidence } from '../server/evidence.js';
import { jsonLogger } from '../server/log.js';
import { runtimeConfig } from './fakes.js';

/** The path the listing reports as a regular file. */
const swapped = vi.hoisted(() => ({ path: '' }));

vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>();
  const readdir = real.readdir as unknown as (dir: string, opts: { withFileTypes: true }) => Promise<Dirent[]>;
  return {
    ...real,
    readdir: async (dir: string, opts: { withFileTypes: true }) =>
      (await readdir(dir, opts)).map((e) => (join(dir, e.name) === swapped.path ? ({ name: e.name, isFile: () => true } as unknown as Dirent) : e)),
    lstat: async (path: string) => (path === swapped.path ? { isFile: () => true, size: 64 } : real.lstat(path)),
  };
});

const SECRET = 'SECRET-OUTSIDE-THE-EVIDENCE-DIRECTORY';
const root = mkdtempSync(join(tmpdir(), 'opentab-evidence-race-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('a run record replaced by a link after the listing', () => {
  it('is not followed, by id or as latest.json', async () => {
    const dir = join(root, 'runs');
    const dist = join(root, 'dist');
    mkdirSync(dir);
    mkdirSync(dist);
    writeFileSync(join(dist, 'index.html'), '<!doctype html><title>OpenTab</title><div id="root"></div>');
    writeFileSync(join(root, 'secret.json'), SECRET);
    const id = '2026-11-24-golden-path-000000Z';
    symlinkSync(join(root, 'secret.json'), join(dir, `${id}.json`));
    swapped.path = join(dir, `${id}.json`);
    // The listing names it, as it named the regular file that was there.
    expect((await listEvidence(dir)).latest).toBe(id);
    const app = createWebServer({ runtime: runtimeConfig, distDir: dist, evidenceDir: dir, logger: jsonLogger(() => undefined) });
    for (const path of [`/evidence/${id}.json`, '/evidence/latest.json']) {
      const res = await app.request(path);
      expect(res.status, path).toBe(404);
      expect(await res.text()).not.toContain(SECRET);
    }
  });
});
