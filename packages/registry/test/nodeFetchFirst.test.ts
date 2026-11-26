/**
 * Importing @opentab/registry must leave Node's built-in fetch its own dispatcher (src/nodeFetchFirst.ts):
 * on undici 8.12.4's Agent, Node 26.0.0's fetch answers https requests with no headers. Checked in a
 * fresh process, because this one has long since loaded Node's fetch.
 */
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const PACKAGE_DIR = fileURLToPath(new URL('..', import.meta.url));

function dispatcherAfterImport(entry: string): { set: boolean; undiciAgent: boolean } {
  const script = `
    await import(${JSON.stringify(fileURLToPath(new URL(entry, import.meta.url)))});
    const { Agent } = await import('undici');
    const d = globalThis[Symbol.for('undici.globalDispatcher.2')];
    console.log(JSON.stringify({ set: d !== undefined, undiciAgent: d instanceof Agent }));`;
  const out = execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], { cwd: PACKAGE_DIR, encoding: 'utf8', timeout: 20_000 });
  return JSON.parse(out.trim().split('\n').at(-1) ?? '{}') as { set: boolean; undiciAgent: boolean };
}

describe('importing registry keeps Node fetch’s own dispatcher', () => {
  it('the package entry: the global dispatcher is not the workspace undici’s Agent', () => {
    expect(dispatcherAfterImport('../src/index.ts')).toEqual({ set: true, undiciAgent: false });
  }, 30_000);

  it('safeFetch alone: the same', () => {
    expect(dispatcherAfterImport('../src/safeFetch.ts')).toEqual({ set: true, undiciAgent: false });
  }, 30_000);
});
