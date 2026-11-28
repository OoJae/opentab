/**
 * The npm package `opentab` must run where a stranger installs it: Node does not strip TypeScript
 * inside node_modules, and the @opentab/* workspace packages are not on npm. These tests build the
 * bundle the way `prepack` does and run it with plain node, resolving its imports only from this
 * package's own dependencies (pnpm installs nothing else where the bundle can see it).
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { TESTNET_GENESIS_HEX } from '@opentab/codec';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type BuildResult,
  buildCli,
  changelogRefusal,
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
    expect(manifest.name).toBe('@useopentab/cli');
    expect(manifest.version).toBe('0.1.3');
    expect(manifest.private).toBeUndefined();
    expect(manifest.publishConfig?.access).toBe('public');
    const m = manifest as unknown as Record<string, unknown>;
    expect(m.license).toBe('Apache-2.0');
    expect(m.homepage).toBe('https://github.com/OoJae/opentab');
    expect(m.repository).toMatchObject({ url: 'git+https://github.com/OoJae/opentab.git', directory: 'packages/cli' });
    expect(readFileSync(path.join(PACKAGE_DIR, 'LICENSE'), 'utf8')).toBe(readFileSync(path.join(REPO_ROOT, 'LICENSE'), 'utf8'));
  });

  it('runs its bin from dist and ships only dist, the README, the changelog and the LICENSE', () => {
    expect(manifest.bin).toEqual({ opentab: './dist/bin.js' });
    expect(manifest.files).toEqual(['dist', 'README.md', 'CHANGELOG.md', 'LICENSE']);
    // The changelog has an entry for the version being published.
    expect(readFileSync(path.join(PACKAGE_DIR, 'CHANGELOG.md'), 'utf8')).toContain(`\n## ${manifest.version} `);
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

  it('refuses to publish a changelog whose entry for the version has no release date', () => {
    const log = '# Changelog\n\n## 0.1.1 (unreleased)\n\n- more\n\n## 0.1.0 (25 Nov 2026)\n\n- first\n';
    expect(changelogRefusal(log, '0.1.1')).toMatch(/heading for 0\.1\.1 says "\(unreleased\)"; give it the release date/);
    expect(changelogRefusal(log, '0.1.0')).toBeNull();
    expect(changelogRefusal(log, '0.2.0')).toMatch(/no "## 0\.2\.0 \(<date>\)" heading/);
    // The whole version, its dots literal.
    expect(changelogRefusal('## 0.1.10 (26 Nov 2026)\n', '0.1.1')).toMatch(/no "## 0\.1\.1/);
    expect(changelogRefusal('## 0x1x1 (26 Nov 2026)\n', '0.1.1')).toMatch(/no "## 0\.1\.1/);
    for (const when of ['26 Nov 2026', '1 Dec 2026', '31 Jan 2027']) expect(changelogRefusal(`## 0.1.1 (${when})\n`, '0.1.1'), when).toBeNull();
    for (const when of ['', 'TBD', '2026-11-26', 'Nov 26 2026', '0 Nov 2026', '26 November 2026']) {
      expect(changelogRefusal(`## 0.1.1 (${when})\n`, '0.1.1'), when).toMatch(/give it the release date/);
    }
    // The released entries of the real changelog are dated in that form.
    const real = readFileSync(path.join(PACKAGE_DIR, 'CHANGELOG.md'), 'utf8');
    expect(changelogRefusal(real, '0.1.0')).toBeNull();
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

  it('is an executable entry with the node shebang plus the chunks it loads, none with a local path, a source map or an @opentab import', () => {
    expect(code.startsWith(SHEBANG)).toBe(true);
    expect(code.split('\n', 2)[1]).not.toMatch(/^#!/);
    expect(statSync(built.outFile).mode & 0o111).toBe(0o111);
    expect(outputProblems(code)).toEqual([]);
    expect(built.files[0]?.path).toBe(built.outFile);
    const chunks = built.files.slice(1);
    // The commands are split into chunks loaded on demand (src/cli.ts).
    expect(chunks.length).toBeGreaterThan(0);
    for (const f of chunks) {
      expect(path.dirname(f.path), f.path).toBe(path.join(outDir, 'chunks'));
      const text = readFileSync(f.path, 'utf8');
      expect(text.startsWith('#!'), f.path).toBe(false);
      expect(outputProblems(text, { entry: false }), f.path).toEqual([]);
    }
    // No source file is in two output files (type-only and unused ones are in none).
    const placed = built.files.flatMap((f) => f.inputs);
    expect(new Set(placed).size).toBe(placed.length);
    for (const src of placed) expect(built.inputs, src).toContain(src);
  });

  function run(...args: string[]): { status: number | null; stdout: string; stderr: string } {
    return runWith({}, ...args);
  }

  function runWith(env: Record<string, string>, ...args: string[]): { status: number | null; stdout: string; stderr: string } {
    const r = spawnSync(process.execPath, [...(env.NODE_IMPORT === undefined ? [] : ['--import', env.NODE_IMPORT]), built.outFile, ...args], {
      encoding: 'utf8',
      timeout: 30_000,
      // Nothing that would point the CLI at a service or a key.
      env: { PATH: process.env.PATH ?? '', HOME: outDir, ...env },
    });
    return { status: r.status, stdout: r.stdout, stderr: r.stderr };
  }

  it('runs with plain node (no tsx): --help, --version, init --help and a usage error', () => {
    const help = run('--help');
    expect(help.status, help.stderr).toBe(0);
    expect(help.stdout.startsWith('usage: opentab <command>')).toBe(true);
    const version = run('--version');
    expect(version.status, version.stderr).toBe(0);
    expect(version.stdout).toBe(`${manifest.version}\n`);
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

  it('inlines the name and version of the manifest it is built from, and nothing else of it', async () => {
    expect(code).not.toMatch(/prepublishOnly|devDependencies|publishConfig/);
    const other = mkdtempSync(path.join(cache, 'opentab-build-version-'));
    try {
      const b = await buildCli({ outDir: other, manifest: { ...manifest, version: '9.8.7' } });
      const r = spawnSync(process.execPath, [b.outFile, '--version'], { encoding: 'utf8', timeout: 30_000, env: { PATH: process.env.PATH ?? '' } });
      expect(r.stdout, r.stderr).toBe('9.8.7\n');
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  }, 60_000);

  describe('loads each command only when it runs', () => {
    /**
     * Runs the bundle with a module hook that records every file Node loads (ESM and CommonJS), and
     * returns them: the bundle's own files relative to its directory, packages by name.
     */
    function loads(...args: string[]): { status: number | null; stderr: string; own: string[]; packages: string[] } {
      const log = path.join(outDir, `loads-${Math.random().toString(36).slice(2)}.log`);
      writeFileSync(log, '');
      const res = runWith({ NODE_IMPORT: pathToFileURL(path.join(outDir, 'record-loads.mjs')).href, OPENTAB_LOAD_LOG: log, OPENTAB_GRPC_HOST: '127.0.0.1', OPENTAB_GRPC_PORT: '9' }, ...args);
      const urls = readFileSync(log, 'utf8').split('\n').filter((u) => u.startsWith('file:'));
      const files = urls.map((u) => new URL(u).pathname);
      const own = files.filter((f) => f.startsWith(`${outDir}/`)).map((f) => path.relative(outDir, f));
      const packages = new Set<string>();
      for (const f of files) {
        // `…/node_modules/<name>/…` or pnpm's `…/node_modules/.pnpm/<id>/node_modules/<name>/…`
        const m = /\/node_modules\/(?:\.pnpm\/[^/]+\/node_modules\/)?((?:@[^/]+\/)?[^/]+)\//.exec(f);
        if (!f.startsWith(`${outDir}/`) && m !== null) packages.add(m[1]!);
      }
      return { status: res.status, stderr: res.stderr, own: own.sort(), packages: [...packages].sort() };
    }

    /** The bundled source files in the output files a run loaded. */
    const sourcesOf = (own: readonly string[]): string[] => built.files.filter((f) => own.includes(path.relative(outDir, f.path))).flatMap((f) => f.inputs);

    /** Code of the other commands and what only they use. */
    const notForVerify = (src: string): boolean =>
      /^packages\/cli\/src\/(commands\/(tab|init|line|notary|gate|mcp)|liveSettle|liveOnboard|onboardError)\.ts$/.test(src) ||
      /^packages\/(client|onboard|keyd|handshake|agent-kit|mcp)\//.test(src) ||
      src === 'packages/registry/src/hosted.ts';

    beforeAll(() => {
      writeFileSync(
        path.join(outDir, 'record-loads.mjs'),
        [
          "import { appendFileSync } from 'node:fs';",
          "import { registerHooks } from 'node:module';",
          'const log = process.env.OPENTAB_LOAD_LOG;',
          'registerHooks({ load(url, context, nextLoad) { appendFileSync(log, `${url}\\n`); return nextLoad(url, context); } });',
          '',
        ].join('\n'),
      );
    });

    it('--help and --version load the entry and three small chunks, and no installed package', () => {
      for (const flag of ['--help', '--version']) {
        const r = loads(flag);
        expect(r.status, r.stderr).toBe(0);
        expect(r.packages, flag).toEqual([]);
        expect(sourcesOf(r.own).sort(), flag).toEqual([
          'packages/cli/package.json',
          'packages/cli/src/bin.ts',
          'packages/cli/src/cli.ts',
          'packages/cli/src/errors.ts',
          'packages/cli/src/io.ts',
          'packages/cli/src/live.ts',
          'packages/cli/src/report.ts',
          'packages/cli/src/version.ts',
          // The entry's first import: Node's fetch before any command's undici (src/bin.ts).
          'packages/registry/src/nodeFetchFirst.ts',
        ]);
      }
    });

    it('verify loads neither the other commands nor the buyer SDK, onboarding, keyd or the MCP client', () => {
      const usage = loads('verify', 'tx', 'not-a-hash');
      expect(usage.status, usage.stderr).toBe(2);
      // A verify run against a node that does not answer (port 9 on this machine), ended by --timeout.
      const file = path.join(outDir, 'empty-bundle.json');
      const empty = { format: 'opentab-evidence/v1', network: 'testnet', genesis: TESTNET_GENESIS_HEX, bureau: '<13064,0>', generatedAt: '2026-11-20T00:00:00Z', run: { id: 'empty' }, transactions: [], lines: [], tabs: [], receipts: [] };
      writeFileSync(file, JSON.stringify(empty));
      const demo = loads('verify', 'demo', '--bundle', file, '--timeout', '1');
      expect(demo.status, demo.stderr).toBe(1);
      expect(demo.stderr).toMatch(/^opentab: node_unavailable: /);
      for (const r of [usage, demo]) {
        const sources = sourcesOf(r.own);
        expect(sources).toContain('packages/cli/src/commands/verify.ts');
        expect(sources.filter(notForVerify)).toEqual([]);
        for (const p of ['@modelcontextprotocol/sdk', '@x402/concordium', '@x402/core', '@x402/extensions', 'hono', 'undici']) expect(r.packages, p).not.toContain(p);
      }
      // The node client: the verify kit's reader over @concordium/web-sdk.
      expect(sourcesOf(demo.own)).toContain('packages/cli/src/verify/grpc.ts');
      expect(demo.packages).toContain('@concordium/web-sdk');
    }, 60_000);

    it('verify agents carries the committed agent list and loads neither onboarding nor the MCP client', () => {
      // The same unanswering node: the genesis read runs out of time.
      const agents = loads('verify', 'agents', '--timeout', '1');
      expect(agents.status, agents.stderr).toBe(1);
      expect(agents.stderr).toMatch(/^opentab: node_unavailable: getConsensusStatus: /);
      const sources = sourcesOf(agents.own);
      for (const src of ['packages/cli/src/verify/agents.ts', 'packages/cli/src/verify/agentList.ts', 'packages/cli/src/verify/agentReads.ts', 'docs/deployments/testnet.json']) expect(sources).toContain(src);
      expect(sources.filter(notForVerify)).toEqual([]);
      expect(agents.packages).not.toContain('@modelcontextprotocol/sdk');
      // The list is inlined: an install from npm has no docs/ directory.
      const listed = built.files.find((f) => f.inputs.includes('docs/deployments/testnet.json'));
      expect(readFileSync(listed!.path, 'utf8')).toMatch(/tokenId: "1513"/);
    }, 60_000);

    it('the other commands load their own code (the records above are real)', () => {
      const settle = loads('tab', 'settle', '1', '--url', 'https://seller.opentab.example', '--wallet-key', '/nonexistent/w.export', '--key', 'buyer');
      expect(settle.status).toBe(2);
      expect(settle.stderr).toContain('FACILITATOR_URL');
      expect(sourcesOf(settle.own)).toContain('packages/cli/src/commands/tab.ts');
      const init = loads('init', '--role', 'buyer');
      expect(init.status).not.toBe(0);
      expect(sourcesOf(init.own)).toContain('packages/cli/src/commands/init.ts');
      expect(sourcesOf(init.own).some((src) => src.startsWith('packages/onboard/'))).toBe(true);
    }, 60_000);

    it("leaves Node's fetch its own dispatcher in the commands that load undici (src/bin.ts)", () => {
      // Who holds the process-wide fetch dispatcher when the process exits: on undici 8.12.4's Agent,
      // Node 26.0.0's fetch answers https requests with no headers (registry's nodeFetchFirst.ts).
      const probe = path.join(outDir, 'dispatcher-at-exit.mjs');
      writeFileSync(
        probe,
        [
          "import { createRequire } from 'node:module';",
          `const undici = createRequire(${JSON.stringify(built.outFile)});`,
          "process.on('exit', () => {",
          "  const d = globalThis[Symbol.for('undici.globalDispatcher.2')];",
          "  const owner = d === undefined ? 'none' : d instanceof undici('undici').Agent ? 'undici' : 'node-fetch';",
          '  process.stderr.write(`\\nDISPATCHER ${owner}\\n`);',
          '});',
          '',
        ].join('\n'),
      );
      const ownerOf = (r: { stderr: string }): string | undefined => /^DISPATCHER (\S+)$/m.exec(r.stderr)?.[1];
      const env = { NODE_IMPORT: pathToFileURL(probe).href, OPENTAB_GRPC_HOST: '127.0.0.1', OPENTAB_GRPC_PORT: '9' };
      // Each loads the chunk that imports undici (registry's safeFetch), then stops on its arguments.
      for (const args of [
        ['init', '--role', 'buyer'],
        ['mcp', '--seller', 'http://seller.opentab.example'],
      ]) {
        const r = runWith(env, ...args);
        expect(r.status, args.join(' ')).toBe(2);
        expect(ownerOf(r), args.join(' ')).toBe('node-fetch');
      }
      // The control: that chunk alone, without the entry, hands the dispatcher to undici, because its
      // `import "undici"` runs before the guard esbuild inlined into it.
      const chunk = built.files.find((f) => f.inputs.includes('packages/registry/src/safeFetch.ts'));
      expect(chunk).toBeDefined();
      const alone = spawnSync(process.execPath, ['--import', pathToFileURL(probe).href, '--input-type=module', '-e', `await import(${JSON.stringify(pathToFileURL(chunk!.path).href)});`], {
        encoding: 'utf8',
        timeout: 30_000,
        env: { PATH: process.env.PATH ?? '', HOME: outDir },
      });
      expect(ownerOf(alone), alone.stderr).toBe('undici');
    }, 60_000);

    it('mcp loads the buyer proxy and the MCP SDK only when it runs, and prints no report on stdout', () => {
      const help = loads('mcp', '--help');
      expect(help.status, help.stderr).toBe(0);
      expect(help.stderr).toContain('usage: opentab-mcp --seller');
      expect(sourcesOf(help.own)).toContain('packages/cli/src/commands/mcp.ts');
      expect(sourcesOf(help.own)).toContain('packages/mcp/src/live.ts');
      const usage = runWith({}, 'mcp', '--seller', 'http://seller.opentab.example');
      expect(usage.status).toBe(2);
      expect(usage.stdout).toBe('');
      expect(usage.stderr).toContain('--seller must be https');
    }, 60_000);
  });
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
    // A chunk has no shebang; the other checks hold for it too.
    expect(outputProblems('console.log(1);\n', { entry: false })).toEqual([]);
    expect(outputProblems(`${SHEBANG}console.log(1);\n`, { entry: false })).toEqual([expect.stringMatching(/chunk starts with a shebang/)]);
    expect(outputProblems('import { x } from "@opentab/codec";\n', { entry: false })).toEqual([expect.stringMatching(/workspace package/)]);
  });
});
