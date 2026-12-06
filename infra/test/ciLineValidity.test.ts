/**
 * scripts/ci/ci-line-validity.ts: the nightly's warning before the recorded CI line expires, and
 * the error once it is about to. Reads a record only; nothing here reads the chain.
 */
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { lineValidity } from '../../scripts/ci/ci-line-validity.js';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const DAY = 86_400_000;
const record = (validUntil: string): string => JSON.stringify({ line: { lineId: '0', validUntil } });
const UNTIL = '2026-12-19T22:11:18.079Z';
const at = (daysBefore: number): number => Date.parse(UNTIL) - daysBefore * DAY;
const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

describe('ci-line-validity.ts', () => {
  it('is ok with more than 14 days left, warns from 14, and fails at 1 day or once expired, naming --renew-line', () => {
    expect(lineValidity(record(UNTIL), at(30)).level).toBe('ok');
    const warn = lineValidity(record(UNTIL), at(14));
    expect(warn.level).toBe('warning');
    expect(warn.message).toMatch(/^CI line 0 expires 2026-12-19T22:11:18.079Z: valid for 14.0 more days\. /);
    for (const days of [1, 0.2, -3]) {
      const v = lineValidity(record(UNTIL), at(days));
      expect(v.level, String(days)).toBe('error');
      expect(v.message).toContain('golden-path.ts --execute --renew-line');
      expect(v.message).toContain('valid 180 days');
    }
    expect(lineValidity(record(UNTIL), at(-3)).message).toMatch(/is expired/);
    expect(() => lineValidity('{"line":null}', 0)).toThrow(/no line\.lineId/);
  });

  it('reads the committed record, and prints a GitHub annotation in CI', async () => {
    const committed = JSON.parse(await readFile(path.join(ROOT, 'docs', 'deployments', 'testnet-ci.json'), 'utf8')) as { line: { validUntil: string } };
    expect(Number.isNaN(Date.parse(committed.line.validUntil))).toBe(false);
    const dir = await mkdtemp(path.join(tmpdir(), 'ci-line-'));
    dirs.push(dir);
    const file = path.join(dir, 'testnet-ci.json');
    await writeFile(file, record(new Date(Date.now() + 3 * DAY).toISOString()));
    const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'ci', 'ci-line-validity.ts'), '--record', file], { encoding: 'utf8', env: { PATH: process.env.PATH ?? '', GITHUB_ACTIONS: 'true' } });
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/^::warning::CI line 0 expires /);
    await writeFile(file, record(new Date(Date.now() - DAY).toISOString()));
    const expired = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'ci', 'ci-line-validity.ts'), '--record', file], { encoding: 'utf8', env: { PATH: process.env.PATH ?? '' } });
    expect(expired.status).toBe(1);
    expect(expired.stdout).toMatch(/^ERROR: CI line 0 .* is expired/);
  });
});
