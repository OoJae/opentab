/**
 * Writes the deployment files rendered from the topology (services.json and every service's
 * Dockerfile and .dockerignore):
 *
 *   pnpm --dir infra generate           write them
 *   pnpm --dir infra generate --check   exit 1 and name each file that differs (CI)
 */
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { renderAll } from './render.js';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const check = process.argv.includes('--check');
const stale: string[] = [];
for (const [rel, content] of renderAll()) {
  const file = path.join(ROOT, rel);
  const current = await readFile(file, 'utf8').catch(() => null);
  if (current === content) continue;
  if (check) stale.push(rel);
  else {
    await writeFile(file, content);
    process.stdout.write(`wrote ${rel}\n`);
  }
}
if (check && stale.length > 0) {
  process.stderr.write(`out of date (run pnpm --dir infra generate):\n${stale.map((s) => `  ${s}`).join('\n')}\n`);
  process.exit(1);
}
if (check) process.stdout.write('deployment files are up to date\n');
