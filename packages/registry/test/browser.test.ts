/**
 * `@opentab/registry/browser` (src/browser.ts) runs in the web app's pages, so nothing it loads at
 * run time may need Node: the walk below follows every value import and re-export from it (type-only
 * ones are erased) and allows only relative modules and the two pure packages.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import * as browser from '../src/browser.js';

const SRC = fileURLToPath(new URL('../src/', import.meta.url));
const ALLOWED_PACKAGES = [/^@opentab\/codec$/, /^@noble\/hashes\/[a-z0-9.]+$/];

/** The specifiers a module loads at run time: `import … from`, `export … from`, bare `import '…'`. */
function runtimeSpecifiers(source: string): string[] {
  const out: string[] = [];
  const re = /^\s*(import|export)\s+(type\s+)?(?:[^'";]*?\s+from\s+)?['"]([^'"]+)['"]/gm;
  for (const m of source.matchAll(re)) if (m[2] === undefined) out.push(m[3] as string);
  return out;
}

function walk(entry: string): { files: string[]; packages: string[] } {
  const files = new Set<string>();
  const packages = new Set<string>();
  const visit = (file: string): void => {
    if (files.has(file)) return;
    files.add(file);
    for (const spec of runtimeSpecifiers(readFileSync(file, 'utf8'))) {
      if (spec.startsWith('.')) visit(join(dirname(file), spec.replace(/\.js$/, '.ts')));
      else packages.add(spec);
    }
  };
  visit(entry);
  return { files: [...files].map((f) => f.slice(SRC.length)).sort(), packages: [...packages].sort() };
}

describe('@opentab/registry/browser', () => {
  it('loads no Node built-in, no undici, no gRPC client and no MCP SDK', () => {
    const { files, packages } = walk(join(SRC, 'browser.ts'));
    for (const p of packages) expect(ALLOWED_PACKAGES.some((re) => re.test(p)), p).toBe(true);
    for (const f of ['safeFetch.ts', 'nodeFetchFirst.ts', 'grpc.ts', 'chain.ts', 'hosted.ts', 'badge.ts']) expect(files).not.toContain(f);
    expect(files).toContain('cardSignature.ts');
    // Nor Node's globals.
    for (const f of files) expect(readFileSync(join(SRC, f), 'utf8'), f).not.toMatch(/\b(Buffer|process)\./);
  });

  it('the walk sees value imports and skips type-only ones', () => {
    expect(runtimeSpecifiers("import { a } from './a.js';\nimport type { B } from './b.js';\nexport * from './c.js';\nexport type { D } from './d.js';\nimport './e.js';")).toEqual([
      './a.js',
      './c.js',
      './e.js',
    ]);
  });

  it('exports what a page needs to check a card', () => {
    for (const name of ['verifyCardSignature', 'checkCardSignatures', 'cardSignatureVerdict', 'readCardSigners', 'describeForeignEntry', 'isAccountAlias', 'agentBadge', 'HOSTED_REST_BASE']) {
      expect(browser, name).toHaveProperty(name);
    }
  });
});
