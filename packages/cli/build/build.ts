/**
 * Builds the CLI that npm publishes: the ES module `dist/bin.js`, run by plain Node, and the chunks
 * in `dist/chunks/` that it imports when a command needs them.
 *
 * The workspace packages it uses (`@opentab/codec`, `registry`, `keyd`, `onboard`, `client`,
 * `indexer-client` and what they import) are private and TypeScript source, which Node does not run
 * from `node_modules`, so they are bundled in. Every third-party package stays an `import`, and npm
 * installs it from the `dependencies` of package.json. The build fails unless those dependencies are
 * exactly the packages the bundle imports, each pinned to the version the workspace resolves (so the
 * published CLI runs the dependency versions the tests ran), and unless the output holds no
 * absolute path of this machine and no source map.
 *
 * src/cli.ts and src/live.ts import each command and adapter with `import()`, and esbuild splits
 * them into chunks, so a command loads only its own code and third-party packages: `--help` and
 * `--version` load the entry and two small chunks, and `verify` leaves out the tab, line, init,
 * notary and gate commands, the buyer SDK, onboarding, keyd's client and the MCP client
 * (build.test.ts records the files Node loads). The bundle carries only the `name` and `version`
 * of package.json (src/version.ts), inlined here from the manifest it is built for.
 *
 * A tarball (`prepack`, {@link preparePack}) also ships npm-shrinkwrap.json, generated from
 * pnpm-lock.yaml (shrinkwrap.ts), so npm installs every transitive dependency at the version the
 * tests ran too, and its package.json leaves out the devDependencies and the scripts.
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { chmod, mkdir, rm, writeFile } from 'node:fs/promises';
import { isBuiltin } from 'node:module';
import { homedir } from 'node:os';
import path from 'node:path';
import { build, type Metafile, type OnResolveArgs, type OnResolveResult, type Plugin } from 'esbuild';
import { cliShrinkwrap, type RootManifest, type Shrinkwrap } from './shrinkwrap.js';

/** packages/cli */
export const PACKAGE_DIR = path.resolve(import.meta.dirname, '..');
/** The repository root: bundle comments name sources relative to it (`packages/codec/src/…`). */
export const REPO_ROOT = path.resolve(PACKAGE_DIR, '..', '..');
export const ENTRY = path.join(PACKAGE_DIR, 'src', 'bin.ts');
export const SHEBANG = '#!/usr/bin/env node\n';
/** Where the chunks go, under the output directory. */
export const CHUNK_DIR = 'chunks';
const WORKSPACE_SCOPE = '@opentab/';
/**
 * Workspace sources with no top-level side effects (declarations only), which a bundle may leave
 * out where their exports are unused, as with `"sideEffects": false` in a package.json. For the
 * registry this keeps its hosted-registry MCP client (`hosted.ts`, the MCP SDK) out of the verify
 * path: its index re-exports every module.
 */
const SIDE_EFFECT_FREE_SOURCES = [path.join(REPO_ROOT, 'packages', 'registry', 'src') + path.sep];
/** The exceptions: modules there that run for their side effect (nodeFetchFirst.ts: Node's fetch before undici). */
const SIDE_EFFECT_MODULES: ReadonlySet<string> = new Set([path.join(REPO_ROOT, 'packages', 'registry', 'src', 'nodeFetchFirst.ts')]);
const EXACT_VERSION = /^\d+\.\d+\.\d+$/;

export interface PackageManifest {
  readonly name: string;
  readonly version: string;
  readonly engines?: { readonly node?: string };
  readonly bin?: Readonly<Record<string, string>>;
  readonly files?: readonly string[];
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly devDependencies?: Readonly<Record<string, string>>;
  readonly publishConfig?: Readonly<Record<string, unknown>>;
  readonly private?: boolean;
}

export function readManifest(dir: string = PACKAGE_DIR): PackageManifest {
  return JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8')) as PackageManifest;
}

/** `@scope/name/sub/path` → `@scope/name`; `name/sub` → `name`. */
export function packageName(specifier: string): string {
  const parts = specifier.split('/');
  return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]!;
}

/** `>=22.19.0` → `node22.19.0` (esbuild's target, so no syntax newer than the engines floor is emitted). */
export function nodeTarget(engines: string | undefined): string {
  const m = /^>=\s*(\d+\.\d+\.\d+)$/.exec(engines?.trim() ?? '');
  if (m === null) throw new Error(`package.json engines.node must be ">=x.y.z", got ${JSON.stringify(engines)}`);
  return `node${m[1]}`;
}

/** The version of `name` that Node resolves from `importer` (a file): the nearest node_modules copy. */
export function installedVersion(name: string, importer: string): string {
  for (let dir = path.dirname(importer); ; dir = path.dirname(dir)) {
    try {
      const pkg = JSON.parse(readFileSync(path.join(dir, 'node_modules', name, 'package.json'), 'utf8')) as { version?: unknown };
      if (typeof pkg.version === 'string') return pkg.version;
    } catch {
      // not installed at this level
    }
    if (path.dirname(dir) === dir) throw new Error(`${name} (imported by ${path.relative(REPO_ROOT, importer)}) is not installed`);
  }
}

/** Every bare specifier outside the workspace is left as an import (npm installs it). */
const keepThirdPartyExternal: Plugin = {
  name: 'opentab-externals',
  setup(b) {
    b.onResolve({ filter: /^[^./]/ }, (args) => {
      if (isBuiltin(args.path) || args.path.startsWith(WORKSPACE_SCOPE)) return undefined;
      return { path: args.path, external: true };
    });
  },
};

const RESOLVING = Symbol('opentab-side-effect-free');

/** Marks every module under {@link SIDE_EFFECT_FREE_SOURCES} side-effect free (see there). */
const sideEffectFreeSources: Plugin = {
  name: 'opentab-side-effect-free',
  setup(b) {
    const mark = async (args: OnResolveArgs): Promise<OnResolveResult | undefined> => {
      if (args.pluginData === RESOLVING) return undefined;
      if (args.path.startsWith('.') && !SIDE_EFFECT_FREE_SOURCES.some((dir) => args.importer.startsWith(dir))) return undefined;
      const r = await b.resolve(args.path, { kind: args.kind, importer: args.importer, resolveDir: args.resolveDir, pluginData: RESOLVING });
      if (r.errors.length > 0) return { errors: r.errors };
      return SIDE_EFFECT_FREE_SOURCES.some((dir) => r.path.startsWith(dir)) && !SIDE_EFFECT_MODULES.has(r.path) ? { path: r.path, sideEffects: false } : undefined;
    };
    b.onResolve({ filter: /^@opentab\// }, mark);
    b.onResolve({ filter: /^\./ }, mark);
  },
};

/** src/version.ts imports package.json: the bundle gets only `name` and `version`, from `manifest`. */
function manifestFields(manifest: PackageManifest): Plugin {
  const file = path.join(PACKAGE_DIR, 'package.json');
  return {
    name: 'opentab-manifest-fields',
    setup(b) {
      b.onLoad({ filter: /[\\/]package\.json$/ }, (args) =>
        args.path === file ? { contents: JSON.stringify({ name: manifest.name, version: manifest.version }), loader: 'json' } : undefined,
      );
    },
  };
}

export interface ExternalImport {
  /** The package npm must install, e.g. `@concordium/web-sdk`. */
  readonly name: string;
  /** The version the workspace resolves for every bundled file that imports it. */
  readonly version: string;
  /** Specifiers as imported, e.g. `@concordium/web-sdk/nodejs`. */
  readonly specifiers: readonly string[];
}

/**
 * The third-party packages the output files (`outFiles`, relative to the repository root) import,
 * with the version the workspace resolves for each. Throws when two bundled files resolve one
 * package to different versions (the bundle would then run a version some tests did not).
 */
export function externalImports(meta: Metafile, outFiles: readonly string[]): ExternalImport[] {
  const kept = new Set<string>();
  for (const outFile of outFiles) {
    const output = meta.outputs[outFile];
    if (output === undefined) throw new Error(`no output ${outFile} in the metafile`);
    for (const i of output.imports) if (i.external && !isBuiltin(i.path)) kept.add(i.path);
  }
  const byName = new Map<string, { versions: Map<string, string[]>; specifiers: Set<string> }>();
  for (const [input, info] of Object.entries(meta.inputs)) {
    for (const imp of info.imports) {
      if (!imp.external || !kept.has(imp.path)) continue;
      const name = packageName(imp.path);
      const entry = byName.get(name) ?? { versions: new Map<string, string[]>(), specifiers: new Set<string>() };
      byName.set(name, entry);
      entry.specifiers.add(imp.path);
      const version = installedVersion(name, path.join(REPO_ROOT, input));
      entry.versions.set(version, [...(entry.versions.get(version) ?? []), input]);
    }
  }
  return [...byName.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, { versions, specifiers }]) => {
      if (versions.size !== 1) {
        const seen = [...versions].map(([v, files]) => `${v} (${files.join(', ')})`).join('; ');
        throw new Error(`${name} resolves to more than one version in the workspace: ${seen}`);
      }
      return { name, version: [...versions.keys()][0]!, specifiers: [...specifiers].sort() };
    });
}

/**
 * Problems with the published manifest's `dependencies` for the bundle's imports: each import must
 * be a dependency pinned to exactly the workspace version, and each dependency must be imported.
 */
export function dependencyProblems(externals: readonly ExternalImport[], dependencies: Readonly<Record<string, string>>): string[] {
  const problems: string[] = [];
  const imported = new Set(externals.map((e) => e.name));
  for (const e of externals) {
    const declared = dependencies[e.name];
    if (declared === undefined) problems.push(`the bundle imports ${e.name} but package.json dependencies lack it (add "${e.name}": "${e.version}")`);
    else if (declared !== e.version) problems.push(`dependencies.${e.name} is ${JSON.stringify(declared)}; the workspace resolves ${e.version}`);
  }
  for (const [name, range] of Object.entries(dependencies)) {
    if (!imported.has(name)) problems.push(`dependencies.${name} is not imported by the bundle (remove it, or move it to devDependencies)`);
    if (!EXACT_VERSION.test(range)) problems.push(`dependencies.${name} must be an exact version, got ${JSON.stringify(range)}`);
  }
  return problems;
}

/**
 * Problems with the text of an output file: local paths, source maps, unbundled workspace imports,
 * and a shebang where it does not belong (the entry starts with the node shebang, a chunk with none).
 */
export function outputProblems(code: string, opts: { readonly entry?: boolean } = {}): string[] {
  const entry = opts.entry ?? true;
  const problems: string[] = [];
  const local = [REPO_ROOT, PACKAGE_DIR, homedir()].filter((p) => p.length > 1);
  for (const p of local) if (code.includes(p)) problems.push(`the bundle contains the local path ${p}`);
  if (/sourceMappingURL/.test(code)) problems.push('the bundle references a source map');
  if (/from\s*["']@opentab\/|import\(\s*["']@opentab\//.test(code)) problems.push('the bundle still imports an @opentab/ workspace package');
  if (entry && !code.startsWith(SHEBANG)) problems.push('the bundle does not start with the node shebang');
  if (!entry && code.startsWith('#!')) problems.push('a chunk starts with a shebang');
  return problems;
}

/**
 * Why a publish must not go ahead with this package manager (`npm_config_user_agent`), or null.
 * Only pnpm applies `publishConfig.exports` and replaces `workspace:` ranges; `npm publish` in this
 * directory would publish the development `exports`, which point at TypeScript source the tarball
 * does not hold.
 */
export function publishRefusal(userAgent: string | undefined): string | null {
  if (userAgent?.startsWith('pnpm/') === true) return null;
  return 'publish with pnpm (`pnpm publish` in packages/cli, or `pnpm pack` and then `npm publish <tarball>`); npm would publish the development exports and workspace: ranges';
}

const MONTHS = 'Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec';

/**
 * Why CHANGELOG.md must not be published for `version`, or null. The entry is written under
 * `## <version> (unreleased)` until the release and must carry its date, as `## 0.1.0 (25 Nov 2026)`
 * does, before it ships: a published tarball cannot be corrected.
 */
export function changelogRefusal(changelog: string, version: string): string | null {
  const escaped = version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const heading = new RegExp(`^## ${escaped} \\(([^)\\n]*)\\)$`, 'm').exec(changelog);
  if (heading === null) return `CHANGELOG.md has no "## ${version} (<date>)" heading`;
  const when = heading[1] ?? '';
  if (new RegExp(`^([1-9]|[12][0-9]|3[01]) (${MONTHS}) 20[0-9]{2}$`).test(when)) return null;
  return `CHANGELOG.md's heading for ${version} says "(${when})"; give it the release date, as "## 0.1.0 (25 Nov 2026)", before publishing`;
}

/** The development package.json, kept here while the packed one is in its place (prepack to postpack). */
export const DEV_MANIFEST_BACKUP = 'package.json.dev';
/** The lockfile the tarball ships (shrinkwrap.ts). */
export const SHRINKWRAP_FILE = 'npm-shrinkwrap.json';

/**
 * The manifest a tarball carries: package.json without `devDependencies` and `scripts`. pnpm would
 * publish the devDependencies, the workspace packages bundled into dist, as `@opentab/*` ranges
 * (`0.0.0`) naming packages this project does not publish on npm, and the scripts build and test
 * from source the tarball does not hold. pnpm still swaps `exports` for `publishConfig.exports`.
 */
export function packedManifest(manifest: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const { devDependencies: _dev, scripts: _scripts, ...rest } = manifest;
  return rest;
}

/**
 * `prepack`: writes npm-shrinkwrap.json and puts the packed manifest ({@link packedManifest}) in
 * place of package.json, keeping the development one as {@link DEV_MANIFEST_BACKUP}. pnpm reads
 * package.json again after `prepack`, so the tarball gets the packed manifest and the shrinkwrap;
 * `postpack` ({@link restorePack}) puts the development manifest back. `dir` is where the files are
 * written: the package directory, or a test's copy of its package.json.
 */
export function preparePack(dir: string = PACKAGE_DIR): { readonly shrinkwrap: Shrinkwrap; readonly manifest: Record<string, unknown> } {
  restorePack(dir);
  const raw = readFileSync(path.join(dir, 'package.json'), 'utf8');
  const manifest = JSON.parse(raw) as Record<string, unknown>;
  const shrinkwrap = cliShrinkwrap({ repoRoot: REPO_ROOT, packageDir: PACKAGE_DIR, manifest: manifest as unknown as RootManifest });
  const packed = packedManifest(manifest);
  writeFileSync(path.join(dir, SHRINKWRAP_FILE), `${JSON.stringify(shrinkwrap, null, 2)}\n`);
  writeFileSync(path.join(dir, DEV_MANIFEST_BACKUP), raw, { flag: 'wx' });
  writeFileSync(path.join(dir, 'package.json'), `${JSON.stringify(packed, null, 2)}\n`);
  return { shrinkwrap, manifest: packed };
}

/**
 * `postpack`, and the start of every build: the development package.json back from
 * {@link DEV_MANIFEST_BACKUP} (a pack that stopped half-way left it there). Returns whether a
 * manifest was restored. The shrinkwrap stays (gitignored, rewritten by every pack): pnpm reads
 * the size of each packed file after `postpack`.
 */
export function restorePack(dir: string = PACKAGE_DIR): boolean {
  const backup = path.join(dir, DEV_MANIFEST_BACKUP);
  if (!existsSync(backup)) return false;
  renameSync(backup, path.join(dir, 'package.json'));
  return true;
}

export interface OutputFile {
  /** Absolute path. */
  readonly path: string;
  readonly bytes: number;
  /** The bundled source files in it, relative to the repository root. */
  readonly inputs: readonly string[];
}

export interface BuildResult {
  /** The entry, `<outDir>/bin.js`. */
  readonly outFile: string;
  /** Bytes of every output file together. */
  readonly bytes: number;
  /** The entry first, then the chunks by path. */
  readonly files: readonly OutputFile[];
  readonly externals: readonly ExternalImport[];
  /** Bundled source files, relative to the repository root. */
  readonly inputs: readonly string[];
}

/**
 * Bundles src/bin.ts into `<outDir>/bin.js` and its chunks into `<outDir>/chunks/` (the directory
 * is emptied first) and checks the result.
 */
export async function buildCli(opts: { readonly outDir: string; readonly manifest?: PackageManifest }): Promise<BuildResult> {
  const manifest = opts.manifest ?? readManifest();
  const outFile = path.join(opts.outDir, 'bin.js');
  const result = await build({
    absWorkingDir: REPO_ROOT,
    entryPoints: [ENTRY],
    outdir: opts.outDir,
    entryNames: '[name]',
    chunkNames: `${CHUNK_DIR}/[name]-[hash]`,
    splitting: true,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: nodeTarget(manifest.engines?.node),
    sourcemap: false,
    minify: false,
    legalComments: 'eof',
    metafile: true,
    write: false,
    logLevel: 'silent',
    plugins: [manifestFields(manifest), sideEffectFreeSources, keepThirdPartyExternal],
  });
  if (result.warnings.length > 0) throw new Error(`esbuild warnings:\n${result.warnings.map((w) => `  ${w.text}`).join('\n')}`);
  const entry = result.outputFiles.find((f) => f.path === outFile);
  if (entry === undefined) throw new Error(`no ${outFile} among the output files ${result.outputFiles.map((f) => f.path).join(', ')}`);
  const chunks = result.outputFiles.filter((f) => f !== entry).sort((a, b) => a.path.localeCompare(b.path));
  const chunkDir = path.join(opts.outDir, CHUNK_DIR) + path.sep;
  const stray = chunks.filter((f) => !f.path.startsWith(chunkDir) || !f.path.endsWith('.js'));
  if (stray.length > 0) throw new Error(`unexpected output files: ${stray.map((f) => f.path).join(', ')}`);
  // src/bin.ts starts with a tsx shebang for development; the published file runs on node.
  const body = entry.text.startsWith('#!') ? entry.text.slice(entry.text.indexOf('\n') + 1) : entry.text;
  const written = [
    { path: outFile, text: SHEBANG + body, entry: true },
    ...chunks.map((f) => ({ path: f.path, text: f.text, entry: false })),
  ];
  const externals = externalImports(
    result.metafile,
    written.map((f) => path.relative(REPO_ROOT, f.path)),
  );
  const problems = [
    ...dependencyProblems(externals, manifest.dependencies ?? {}),
    ...written.flatMap((f) => outputProblems(f.text, { entry: f.entry }).map((p) => (f.entry ? p : `${path.relative(opts.outDir, f.path)}: ${p}`))),
  ];
  if (problems.length > 0) throw new Error(`the CLI bundle is not publishable:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
  await rm(opts.outDir, { recursive: true, force: true });
  await mkdir(chunkDir, { recursive: true });
  for (const f of written) await writeFile(f.path, f.text, { mode: f.entry ? 0o755 : 0o644 });
  await chmod(outFile, 0o755);
  const files = written.map((f) => ({
    path: f.path,
    bytes: Buffer.byteLength(f.text),
    inputs: Object.keys(result.metafile.outputs[path.relative(REPO_ROOT, f.path)]?.inputs ?? {}).sort(),
  }));
  return { outFile, bytes: files.reduce((n, f) => n + f.bytes, 0), files, externals, inputs: Object.keys(result.metafile.inputs).sort() };
}
