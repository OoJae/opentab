/**
 * The npm package `opentab` must run where a stranger installs it: Node does not strip TypeScript
 * inside node_modules, and the @opentab/* workspace packages are not on npm. These tests build the
 * bundle the way `prepack` does and run it with plain node, resolving its imports only from this
 * package's own dependencies (pnpm installs nothing else where the bundle can see it).
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type BuildResult,
  buildCli,
  dependencyProblems,
  type ExternalImport,
  nodeTarget,
  outputProblems,
  PACKAGE_DIR,
  packageName,
  publishRefusal,
  readManifest,
  REPO_ROOT,
  SHEBANG,
} from './build.js';

const manifest = readManifest();

describe('the published manifest', () => {
  it('is a public, versioned, licensed package with a repository', () => {
    expect(manifest.name).toBe('opentab');
    expect(manifest.version).toBe('0.1.0');
    expect(manifest.private).toBeUndefined();
    expect(manifest.publishConfig?.access).toBe('public');
    const m = manifest as unknown as Record<string, unknown>;
    expect(m.license).toBe('Apache-2.0');
    expect(m.homepage).toBe('https://github.com/OoJae/opentab');
    expect(m.repository).toMatchObject({ url: 'git+https://github.com/OoJae/opentab.git', directory: 'packages/cli' });
    expect(readFileSync(path.join(PACKAGE_DIR, 'LICENSE'), 'utf8')).toBe(readFileSync(path.join(REPO_ROOT, 'LICENSE'), 'utf8'));
  });

  it('runs its bin from dist and ships only dist, the README and the LICENSE', () => {
    expect(manifest.bin).toEqual({ opentab: './dist/bin.js' });
    expect(manifest.files).toEqual(['dist', 'README.md', 'LICENSE']);
  });

  it('has only exact, installable versions in dependencies (no workspace: range)', () => {
    const deps = Object.entries(manifest.dependencies ?? {});
    expect(deps.length).toBeGreaterThan(0);
    for (const [name, range] of deps) {
      expect(name.startsWith('@opentab/'), name).toBe(false);
      expect(range, name).toMatch(/^\d+\.\d+\.\d+$/);
    }
  });

  it('publishes exports that exist in the tarball (the development exports point at src/)', () => {
    const exports = manifest.publishConfig?.exports as Record<string, string> | undefined;
    expect(exports).toBeDefined();
    for (const target of Object.values(exports ?? {})) expect(target === './package.json' || target.startsWith('./dist/'), target).toBe(true);
  });

  it('builds before every pack and builds and tests before a publish, with pnpm only', () => {
    const scripts = (manifest as unknown as { scripts: Record<string, string> }).scripts;
    expect(scripts.prepack).toBe('tsx build/run.ts');
    expect(scripts.prepublishOnly).toBe('tsx build/run.ts --publish && vitest run');
    expect(scripts.opentab).toBe('tsx src/bin.ts');
    expect(publishRefusal('pnpm/11.1.2 npm/? node/v26.0.0 darwin arm64')).toBeNull();
    expect(publishRefusal('npm/11.12.1 node/v26.0.0 darwin arm64 workspaces/false')).toMatch(/publish with pnpm/);
    expect(publishRefusal(undefined)).toMatch(/publish with pnpm/);
  });
});

describe('the bundle', () => {
  // Inside this package's node_modules, so Node resolves the bundle's imports from this package's
  // own dependencies, as in an install.
  const cache = path.join(PACKAGE_DIR, 'node_modules', '.cache');
  let outDir = '';
  let built: BuildResult;
  let code = '';

  beforeAll(async () => {
    await mkdir(cache, { recursive: true });
    outDir = mkdtempSync(path.join(cache, 'opentab-build-test-'));
    built = await buildCli({ outDir, manifest });
    code = readFileSync(built.outFile, 'utf8');
  }, 60_000);
  afterAll(() => {
    if (outDir !== '') rmSync(outDir, { recursive: true, force: true });
  });

  it('bundles the workspace packages and imports exactly the declared dependencies, at the workspace versions', () => {
    for (const ws of ['codec', 'registry', 'keyd', 'onboard', 'client', 'indexer-client']) {
      expect(built.inputs.some((i) => i.startsWith(`packages/${ws}/src/`)), ws).toBe(true);
    }
    const imported = Object.fromEntries(built.externals.map((e) => [e.name, e.version]));
    expect(imported).toEqual(manifest.dependencies);
  });

  it('is one executable file with the node shebang, no local path, no source map and no @opentab import', () => {
    expect(code.startsWith(SHEBANG)).toBe(true);
    expect(code.split('\n', 2)[1]).not.toMatch(/^#!/);
    expect(statSync(built.outFile).mode & 0o111).toBe(0o111);
    expect(outputProblems(code)).toEqual([]);
  });

  function run(...args: string[]): { status: number | null; stdout: string; stderr: string } {
    const r = spawnSync(process.execPath, [built.outFile, ...args], {
      encoding: 'utf8',
      timeout: 30_000,
      // Nothing that would point the CLI at a service or a key.
      env: { PATH: process.env.PATH ?? '', HOME: outDir },
    });
    return { status: r.status, stdout: r.stdout, stderr: r.stderr };
  }

  it('runs with plain node (no tsx): --help, init --help and a usage error', () => {
    const help = run('--help');
    expect(help.status, help.stderr).toBe(0);
    expect(help.stdout.startsWith('usage: opentab <command>')).toBe(true);
    const init = run('init', '--help');
    expect(init.status, init.stderr).toBe(0);
    expect(init.stdout).toContain('init --role buyer|seller');
    const usage = run('verify', 'tx', 'not-a-hash');
    expect(usage.status).toBe(2);
    expect(usage.stderr).toMatch(/^opentab: usage: /);
  }, 60_000);

  it('fails with a clear message when a command needs a key it was not given', () => {
    const settle = run('tab', 'settle', '1');
    expect(settle.status).toBe(2);
    expect(settle.stderr).toContain('tab settle needs --url, --wallet-key and --key');
  }, 60_000);
});

describe('build checks', () => {
  const ext = (name: string, version: string): ExternalImport => ({ name, version, specifiers: [name] });

  it('names packages from specifiers', () => {
    expect(packageName('@concordium/web-sdk/nodejs')).toBe('@concordium/web-sdk');
    expect(packageName('@noble/hashes/sha2.js')).toBe('@noble/hashes');
    expect(packageName('zod')).toBe('zod');
    expect(packageName('hono/http-exception')).toBe('hono');
  });

  it('takes the esbuild target from engines.node', () => {
    expect(nodeTarget('>=22.19.0')).toBe('node22.19.0');
    expect(() => nodeTarget('^22')).toThrow(/engines.node/);
    expect(() => nodeTarget(undefined)).toThrow(/engines.node/);
  });

  it('refuses a missing, mismatched, unused or ranged dependency', () => {
    expect(dependencyProblems([ext('zod', '4.6.7')], { zod: '4.6.7' })).toEqual([]);
    expect(dependencyProblems([ext('zod', '4.6.7')], {})).toEqual([expect.stringMatching(/imports zod but .* lack it/)]);
    expect(dependencyProblems([ext('zod', '4.6.7')], { zod: '4.6.8' })).toEqual([expect.stringMatching(/workspace resolves 4.6.7/)]);
    expect(dependencyProblems([], { hono: '4.13.19' })).toEqual([expect.stringMatching(/not imported by the bundle/)]);
    expect(dependencyProblems([ext('zod', '4.6.7')], { zod: '^4.6.7' })).toEqual([
      expect.stringMatching(/workspace resolves/),
      expect.stringMatching(/must be an exact version/),
    ]);
  });

  it('refuses output with a local path, a source map, a workspace import or no shebang', () => {
    expect(outputProblems(`${SHEBANG}console.log(1);\n`)).toEqual([]);
    // The repository usually sits under the home directory, so both may be reported.
    const local = outputProblems(`${SHEBANG}// ${path.join(REPO_ROOT, 'packages/codec/src/bytes.ts')}\n`);
    expect(local.length).toBeGreaterThan(0);
    for (const p of local) expect(p).toMatch(/local path/);
    expect(outputProblems(`${SHEBANG}//# sourceMappingURL=bin.js.map\n`)).toEqual([expect.stringMatching(/source map/)]);
    expect(outputProblems(`${SHEBANG}import { x } from "@opentab/codec";\n`)).toEqual([expect.stringMatching(/workspace package/)]);
    expect(outputProblems('console.log(1);\n')).toEqual([expect.stringMatching(/shebang/)]);
  });
});
