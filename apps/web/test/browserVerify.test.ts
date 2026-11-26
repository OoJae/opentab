/**
 * `opentab/browser` is the part of the CLI verify kit the /verify and /agents pages run. It must load
 * in a browser: its module graph may import @opentab/codec, @concordium/web-sdk, zod, its own files
 * and @opentab/registry/browser (followed here: the card signature and address code, which needs
 * only @noble/hashes), never a Node built-in or the rest of @opentab/registry (whose SSRF-safe fetch
 * needs Node and undici).
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const CLI_SRC = resolve(import.meta.dirname, '..', '..', '..', 'packages', 'cli', 'src');
const REGISTRY_BROWSER = resolve(CLI_SRC, '..', '..', 'registry', 'src', 'browser.ts');
const ALLOWED = new Set(['@opentab/codec', '@concordium/web-sdk', 'zod', '@noble/hashes/sha2.js']);
const SPECIFIER = /(?:^|[\s;])(?:import|export)\s[^'"`;]*?from\s*['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g;

/** Every bare module the graph from `entry` imports (type-only imports included, to be safe). */
function bareImports(entry: string): { bare: Set<string>; files: string[] } {
  const bare = new Set<string>();
  const seen = new Set<string>();
  const queue = [entry];
  while (queue.length > 0) {
    const file = queue.pop() as string;
    if (seen.has(file)) continue;
    seen.add(file);
    const text = readFileSync(file, 'utf8');
    for (const m of text.matchAll(SPECIFIER)) {
      const spec = m[1] ?? m[2] ?? '';
      if (spec.startsWith('.')) {
        const ts = join(dirname(file), spec.replace(/\.js$/, '.ts'));
        expect(existsSync(ts), `${file} imports ${spec}`).toBe(true);
        queue.push(ts);
      } else if (spec === '@opentab/registry/browser') {
        queue.push(REGISTRY_BROWSER);
      } else {
        bare.add(spec);
      }
    }
  }
  return { bare, files: [...seen] };
}

describe('@useopentab/cli/browser', () => {
  it('is the entry the CLI package exports', () => {
    const manifest = JSON.parse(readFileSync(join(CLI_SRC, '..', 'package.json'), 'utf8')) as { exports: Record<string, string> };
    expect(manifest.exports['./browser']).toBe('./src/verify/browser.ts');
  });

  it('imports no Node built-in and no Node-only package', () => {
    const { bare, files } = bareImports(join(CLI_SRC, 'verify', 'browser.ts'));
    expect([...bare].filter((b) => !ALLOWED.has(b))).toEqual([]);
    // The rules the page applies are the verify kit's own files, not copies.
    expect(files.map((f) => f.slice(CLI_SRC.length + 1)).sort()).toEqual(
      expect.arrayContaining(['verify/expectRules.ts', 'verify/line.ts', 'verify/nodeReads.ts', 'verify/common.ts', 'report.ts', 'verify/agents.ts', 'verify/agentList.ts']),
    );
    // Of the registry, the browser entry and what it imports: never safeFetch, the gRPC client or the MCP client.
    const registry = files.filter((f) => f.includes(`${join('registry', 'src')}`)).map((f) => f.split(join('registry', 'src'))[1]?.slice(1));
    expect(registry).toContain('cardSignature.ts');
    for (const f of ['index.ts', 'safeFetch.ts', 'grpc.ts', 'hosted.ts', 'badge.ts']) expect(registry).not.toContain(f);
  });

  it('is what tx.ts and grpc.ts run: the CLI imports its rules and its node reads from the same files', () => {
    const tx = readFileSync(join(CLI_SRC, 'verify', 'tx.ts'), 'utf8');
    const grpc = readFileSync(join(CLI_SRC, 'verify', 'grpc.ts'), 'utf8');
    expect(tx).toMatch(/from '\.\/expectRules\.js'/);
    expect(tx).toMatch(/verifyTxWith\(/);
    expect(grpc).toMatch(/new NodeVerifyChain\(/);
  });

  it('exports the functions the page calls', async () => {
    const browser = await import('@useopentab/cli/browser');
    for (const name of ['verifyTxWith', 'verifyDrpAnchor', 'drpAnchorRoot', 'bureauEvents', 'NodeVerifyChain', 'ReportBuilder', 'txRecordOf', 'verifyAgent', 'listedAgents']) {
      expect(typeof (browser as Record<string, unknown>)[name], name).toBe('function');
    }
  });
});
