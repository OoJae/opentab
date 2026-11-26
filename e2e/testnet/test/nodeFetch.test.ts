/**
 * The runners read response headers from Node's fetch over https (notary-repair: x402's
 * PAYMENT-REQUIRED and PAYMENT-RESPONSE), which Node 26.0.0's fetch loses once undici 8.12.4's
 * Agent holds the process-wide dispatcher. They used to import a guard of their own first
 * (src/nodeFetch.ts); @opentab/registry, the only module here that imports undici, now loads Node's
 * fetch first itself (its src/nodeFetchFirst.ts). This checks that the runners' modules, loaded as
 * tsx loads them, leave Node's fetch its own dispatcher. In a fresh process: this one has long since
 * loaded Node's fetch.
 */
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const PACKAGE_DIR = fileURLToPath(new URL('..', import.meta.url));

/** Who holds the dispatcher after importing `modules`: none, Node's fetch, or registry's undici. */
function ownerAfterImport(modules: readonly string[]): string {
  const undiciFrom = fileURLToPath(new URL('../../../packages/registry/src/safeFetch.ts', import.meta.url));
  const script = `
    import { createRequire } from 'node:module';
    for (const m of ${JSON.stringify(modules)}) await import(m);
    const d = globalThis[Symbol.for('undici.globalDispatcher.2')];
    const undici = createRequire(${JSON.stringify(undiciFrom)})('undici');
    console.log(d === undefined ? 'none' : d instanceof undici.Agent ? 'undici' : 'node-fetch');`;
  const out = execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], { cwd: PACKAGE_DIR, encoding: 'utf8', timeout: 60_000 });
  return out.trim().split('\n').at(-1) ?? '';
}

describe("the runners leave Node's fetch its own dispatcher", () => {
  it('notary-repair, the golden path and contract-ops', () => {
    const modules = ['./src/expect.ts', './src/notaryRepair/plan.ts', './src/notaryRepair/run.ts', './src/run.ts', './src/contractOps/run.ts'].map((m) => new URL(m, new URL('../', import.meta.url)).href);
    expect(ownerAfterImport(modules)).toBe('node-fetch');
  }, 90_000);

  it('the check sees undici when it does take the dispatcher', () => {
    const undici = new URL('../../../packages/registry/node_modules/undici/index.js', import.meta.url).href;
    expect(ownerAfterImport([undici])).toBe('undici');
  }, 90_000);
});
