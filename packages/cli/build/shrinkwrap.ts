/**
 * The `npm-shrinkwrap.json` the published CLI ships, generated from the repository's
 * `pnpm-lock.yaml`. package.json pins the CLI's direct dependencies; this file pins every
 * transitive one too, to the version, tarball and integrity the lockfile resolved, so `npx
 * @useopentab/cli` installs the tree the repository's tests ran rather than a fresh resolve. npm
 * reads a dependency's shrinkwrap and installs exactly that tree under the package.
 *
 * The lockfile fixes the graph: the `packages/cli` importer's dependencies, each one's snapshot
 * (its resolved dependencies, peers included) and each package's integrity. What npm also records
 * per package (the dependency ranges, `bin`, `engines`, `os`, `cpu`, an install script) is read from
 * the installed copy, whose version must be the one the lockfile names. The tree is laid out as
 * npm resolves modules: a package goes to the top `node_modules` unless another version holds
 * that name on its way there, and then under its dependent's own `node_modules`. Every dependency
 * edge is then resolved the way Node does, from the dependent up, and must reach the version the
 * lockfile chose.
 *
 * Not followed: an optional peer dependency, which npm does not install (pnpm resolves it when the
 * workspace has it, for example TypeScript for viem), and the `packages/cli` devDependencies.
 */
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';

// --- the YAML of pnpm-lock.yaml v9 -------------------------------------------------------------

export type LockValue = string | LockMap | string[];
export interface LockMap {
  [key: string]: LockValue;
}

interface Line {
  readonly indent: number;
  readonly text: string;
  readonly no: number;
}

/** A single- or double-quoted YAML scalar, or the plain text. */
function scalar(text: string): string {
  const t = text.trim();
  if (t.startsWith("'") && t.endsWith("'") && t.length >= 2) return t.slice(1, -1).replace(/''/g, "'");
  if (t.startsWith('"') && t.endsWith('"') && t.length >= 2) return JSON.parse(t) as string;
  return t;
}

/** Splits flow-collection text at the commas of its own level. */
function splitFlow(body: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let start = 0;
  for (let i = 0; i < body.length; i++) {
    const c = body[i]!;
    if (quote !== null) {
      if (c === quote) quote = null;
    } else if (c === "'" || c === '"') quote = c;
    else if (c === '{' || c === '[') depth++;
    else if (c === '}' || c === ']') depth--;
    else if (c === ',' && depth === 0) {
      parts.push(body.slice(start, i));
      start = i + 1;
    }
  }
  if (body.slice(start).trim() !== '') parts.push(body.slice(start));
  return parts.map((p) => p.trim());
}

/** The index of the `:` that ends a mapping key in `text` (outside quotes), or -1. */
function keyEnd(text: string): number {
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quote !== null) {
      if (c === quote) quote = null;
    } else if ((c === "'" || c === '"') && i === 0) quote = c;
    else if (c === ':' && (i + 1 === text.length || text[i + 1] === ' ')) return i;
  }
  return -1;
}

/** A value written on the key's line: a flow mapping or sequence, or a scalar. */
function inlineValue(text: string): LockValue {
  const t = text.trim();
  if (t.startsWith('{') && t.endsWith('}')) {
    const map: LockMap = {};
    for (const part of splitFlow(t.slice(1, -1))) {
      const at = keyEnd(part);
      if (at < 0) throw new Error(`pnpm-lock.yaml: cannot read the flow mapping entry ${JSON.stringify(part)}`);
      map[scalar(part.slice(0, at))] = inlineValue(part.slice(at + 1));
    }
    return map;
  }
  if (t.startsWith('[') && t.endsWith(']')) return splitFlow(t.slice(1, -1)).map(scalar);
  return scalar(t);
}

function parseBlock(lines: readonly Line[], from: number, indent: number): [LockValue, number] {
  const first = lines[from];
  if (first === undefined || first.indent !== indent) return ['', from];
  if (first.text.startsWith('- ')) {
    const items: string[] = [];
    let i = from;
    while (i < lines.length && lines[i]!.indent === indent && lines[i]!.text.startsWith('- ')) items.push(scalar(lines[i++]!.text.slice(2)));
    return [items, i];
  }
  const map: LockMap = {};
  let i = from;
  while (i < lines.length && lines[i]!.indent === indent) {
    const line = lines[i]!;
    const at = keyEnd(line.text);
    if (at < 0) throw new Error(`pnpm-lock.yaml line ${line.no}: expected "key:", got ${JSON.stringify(line.text)}`);
    const key = scalar(line.text.slice(0, at));
    const rest = line.text.slice(at + 1).trim();
    i++;
    if (rest !== '') map[key] = inlineValue(rest);
    else if (i < lines.length && lines[i]!.indent > indent) [map[key], i] = parseBlock(lines, i, lines[i]!.indent);
    else map[key] = '';
  }
  if (i < lines.length && lines[i]!.indent > indent) throw new Error(`pnpm-lock.yaml line ${lines[i]!.no}: unexpected indentation`);
  return [map, i];
}

/** Reads pnpm-lock.yaml (the YAML subset pnpm writes: block mappings and sequences, flow collections, quoted scalars). */
export function parseLockfile(text: string): LockMap {
  const lines: Line[] = [];
  text.split('\n').forEach((raw, i) => {
    const body = raw.replace(/\s+$/, '');
    if (body.trim() === '' || body.trimStart().startsWith('#')) return;
    lines.push({ indent: body.length - body.trimStart().length, text: body.trimStart(), no: i + 1 });
  });
  const [root, end] = parseBlock(lines, 0, 0);
  if (end !== lines.length || typeof root !== 'object' || Array.isArray(root)) throw new Error('pnpm-lock.yaml: not a mapping at the top');
  if (root.lockfileVersion !== '9.0') throw new Error(`pnpm-lock.yaml: lockfileVersion ${JSON.stringify(root.lockfileVersion)}, expected '9.0'`);
  return root;
}

const mapOf = (v: LockValue | undefined, what: string): LockMap => {
  if (v === undefined || v === '') return {};
  if (typeof v !== 'object' || Array.isArray(v)) throw new Error(`pnpm-lock.yaml: ${what} is not a mapping`);
  return v;
};
const textOf = (v: LockValue | undefined, what: string): string => {
  if (typeof v !== 'string') throw new Error(`pnpm-lock.yaml: ${what} is not a scalar`);
  return v;
};

// --- the shrinkwrap ------------------------------------------------------------------------------

/** An installed package's manifest: the fields npm records in a lockfile. */
interface PackageJson {
  readonly name?: string;
  readonly version?: string;
  readonly license?: string;
  readonly dependencies?: Record<string, string>;
  readonly optionalDependencies?: Record<string, string>;
  readonly peerDependencies?: Record<string, string>;
  readonly peerDependenciesMeta?: Record<string, { optional?: boolean }>;
  readonly bin?: string | Record<string, string>;
  readonly engines?: Record<string, string>;
  readonly os?: string[];
  readonly cpu?: string[];
  readonly scripts?: Record<string, string>;
}

/** One `packages` entry of a lockfile v3 (npm's field order). */
export interface ShrinkwrapEntry {
  readonly name?: string;
  readonly version: string;
  readonly resolved?: string;
  readonly integrity?: string;
  readonly optional?: true;
  readonly peer?: true;
  readonly hasInstallScript?: true;
  readonly license?: string;
  readonly dependencies?: Record<string, string>;
  readonly optionalDependencies?: Record<string, string>;
  readonly bin?: Record<string, string>;
  readonly engines?: Record<string, string>;
  readonly os?: string[];
  readonly cpu?: string[];
  readonly peerDependencies?: Record<string, string>;
  readonly peerDependenciesMeta?: Record<string, { optional?: boolean }>;
}

export interface Shrinkwrap {
  readonly name: string;
  readonly version: string;
  readonly lockfileVersion: 3;
  readonly requires: true;
  readonly packages: Record<string, ShrinkwrapEntry>;
}

/** What the published root package says of itself. */
export interface RootManifest {
  readonly name: string;
  readonly version: string;
  readonly license?: string;
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly bin?: Readonly<Record<string, string>>;
  readonly engines?: Readonly<Record<string, string>>;
}

/** `name@1.2.3(peer@4.5.6)` → `1.2.3`; the version part of a snapshot reference. */
const baseVersion = (ref: string): string => ref.split('(')[0]!;

/** The registry tarball of `name@version` (scoped names keep the scope in the path only). */
export function registryTarball(name: string, version: string): string {
  const base = name.startsWith('@') ? name.split('/')[1]! : name;
  return `https://registry.npmjs.org/${name}/-/${base}-${version}.tgz`;
}

interface Edge {
  readonly name: string;
  /** Snapshot key: `name@<version with peer suffix>`. */
  readonly key: string;
  readonly kind: 'prod' | 'optional' | 'peer';
}

interface Placed {
  readonly location: string;
  readonly name: string;
  readonly key: string;
  /** Where the installed copy is (its manifest is read from there), or null when not installed. */
  readonly dir: string | null;
  readonly parent: string;
}

/** The directory `node_modules/<name>` of a package installed at `dir` resolves its own dependencies from. */
const modulesDirOf = (dir: string, name: string): string => (name.startsWith('@') ? path.dirname(path.dirname(dir)) : path.dirname(dir));

function readInstalled(dir: string | null): PackageJson | null {
  if (dir === null) return null;
  return JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8')) as PackageJson;
}

function binOf(name: string, bin: PackageJson['bin']): Record<string, string> | undefined {
  if (bin === undefined) return undefined;
  if (typeof bin === 'string') return { [name.startsWith('@') ? name.split('/')[1]! : name]: bin };
  return Object.keys(bin).length === 0 ? undefined : { ...bin };
}

const nonEmpty = <T extends object>(v: T | undefined): T | undefined => (v === undefined || Object.keys(v).length === 0 ? undefined : v);

export interface ShrinkwrapOptions {
  /** The parsed pnpm-lock.yaml. */
  readonly lock: LockMap;
  /** The importer's path in the lockfile, e.g. `packages/cli`. */
  readonly importer: string;
  /** The importer's directory (its `node_modules` holds the installed dependencies). */
  readonly importerDir: string;
  readonly manifest: RootManifest;
}

/** The shrinkwrap of `importer`'s production dependencies (see the module comment). */
export function shrinkwrapFromLock(opts: ShrinkwrapOptions): Shrinkwrap {
  const importers = mapOf(opts.lock.importers, 'importers');
  const importer = mapOf(importers[opts.importer], `importers.${opts.importer}`);
  const packages = mapOf(opts.lock.packages, 'packages');
  const snapshots = mapOf(opts.lock.snapshots, 'snapshots');

  const rootDeps = mapOf(importer.dependencies, `importers.${opts.importer}.dependencies`);
  const declared = opts.manifest.dependencies ?? {};
  const rootNames = Object.keys(rootDeps).sort();
  const missing = Object.keys(declared).filter((n) => !rootNames.includes(n));
  if (missing.length > 0 || rootNames.some((n) => declared[n] === undefined)) {
    throw new Error(`pnpm-lock.yaml importer ${opts.importer} does not list exactly the package.json dependencies (run pnpm install): ${[...missing, ...rootNames.filter((n) => declared[n] === undefined)].join(', ')}`);
  }

  const edgesOf = (key: string, meta: PackageJson | null): Edge[] => {
    const snap = mapOf(snapshots[key], `snapshots.${key}`);
    const peers = { ...(meta?.peerDependencies ?? {}) };
    const optionalPeer = (n: string): boolean => peers[n] !== undefined && meta?.peerDependenciesMeta?.[n]?.optional === true && meta.dependencies?.[n] === undefined && meta.optionalDependencies?.[n] === undefined;
    const edges: Edge[] = [];
    for (const [field, kind] of [
      ['dependencies', 'prod'],
      ['optionalDependencies', 'optional'],
    ] as const) {
      for (const [name, ref] of Object.entries(mapOf(snap[field], `snapshots.${key}.${field}`))) {
        const version = textOf(ref, `snapshots.${key}.${field}.${name}`);
        if (/^(link|file|workspace|npm):/.test(version)) throw new Error(`${key} depends on ${name}@${version}, which a shrinkwrap cannot pin`);
        if (optionalPeer(name)) continue;
        const isPeer = peers[name] !== undefined && meta?.dependencies?.[name] === undefined && meta?.optionalDependencies?.[name] === undefined;
        edges.push({ name, key: `${name}@${version}`, kind: isPeer ? 'peer' : kind });
      }
    }
    return edges.sort((a, b) => a.name.localeCompare(b.name));
  };

  const tree = new Map<string, Placed>();
  /** The node Node's resolution finds for `name` from a package at `from` ('' is the root). */
  const resolve = (from: string, name: string): Placed | undefined => {
    for (let at = from; ; at = tree.get(at)?.parent ?? '') {
      const hit = tree.get(`${at === '' ? '' : `${at}/`}node_modules/${name}`);
      if (hit !== undefined) return hit;
      if (at === '') return undefined;
    }
  };
  /** Each placed package's edges, to check after the layout and to flag optional and peer-only packages. */
  const edgesAt = new Map<string, readonly Edge[]>();
  const metas = new Map<string, PackageJson | null>();
  const queue: string[] = [];

  const place = (parent: string, parentDir: string, parentName: string | null, edges: readonly Edge[]): void => {
    for (const e of edges) {
      const found = resolve(parent, e.name);
      if (found?.key === e.key) continue;
      // Nothing of that name on the way up: the top. Another version on the way: the dependent's own.
      const location = found === undefined ? `node_modules/${e.name}` : `${parent === '' ? '' : `${parent}/`}node_modules/${e.name}`;
      const from = parentName === null ? path.join(parentDir, 'node_modules') : modulesDirOf(parentDir, parentName);
      const candidate = path.join(from, e.name);
      const dir = existsSync(candidate) ? realpathSync(candidate) : null;
      if (tree.has(location)) throw new Error(`shrinkwrap layout: ${location} would hold both ${tree.get(location)!.key} and ${e.key}`);
      tree.set(location, { location, name: e.name, key: e.key, dir, parent: found === undefined ? '' : parent });
      queue.push(location);
    }
  };

  const rootEdges: Edge[] = rootNames.map((name) => {
    const ref = textOf(mapOf(rootDeps[name], `importers.${opts.importer}.dependencies.${name}`).version, `${name} version`);
    if (baseVersion(ref) !== declared[name]) throw new Error(`package.json pins ${name} ${declared[name]}; pnpm-lock.yaml resolves ${ref} (run pnpm install)`);
    return { name, key: `${name}@${ref}`, kind: 'prod' };
  });
  place('', opts.importerDir, null, rootEdges);
  for (let i = 0; i < queue.length; i++) {
    const node = tree.get(queue[i]!)!;
    const meta = readInstalled(node.dir);
    const version = baseVersion(node.key.slice(node.name.length + 1));
    if (meta !== null && meta.version !== version) throw new Error(`${node.location}: the installed copy is ${meta.version}; pnpm-lock.yaml resolves ${version} (run pnpm install)`);
    metas.set(node.location, meta);
    const edges = edgesOf(node.key, meta);
    edgesAt.set(node.location, edges);
    if (node.dir === null && edges.some((e) => e.kind !== 'optional')) throw new Error(`${node.key} is not installed, so its manifest cannot be read (run pnpm install)`);
    if (node.dir !== null) place(node.location, node.dir, node.name, edges);
  }

  // Every edge reaches the version the lockfile chose, from where its dependent sits.
  const check = (from: string, edges: readonly Edge[]): void => {
    for (const e of edges) {
      const hit = resolve(from, e.name);
      if (hit?.key !== e.key) throw new Error(`shrinkwrap layout: ${from || 'the root'} needs ${e.key} but resolves ${hit?.key ?? 'nothing'}`);
    }
  };
  check('', rootEdges);
  for (const [location, edges] of edgesAt) if (tree.get(location)?.dir !== null) check(location, edges);

  // npm's flags: `optional` when every path from the root takes an optional edge, `peer` when every
  // path takes a peer edge.
  const reach = (skip: Edge['kind']): Set<string> => {
    const seen = new Set<string>();
    const walk = (from: string, edges: readonly Edge[]): void => {
      for (const e of edges) {
        if (e.kind === skip) continue;
        const hit = resolve(from, e.name);
        if (hit === undefined || seen.has(hit.location)) continue;
        seen.add(hit.location);
        walk(hit.location, edgesAt.get(hit.location) ?? []);
      }
    };
    walk('', rootEdges);
    return seen;
  };
  const required = reach('optional');
  const nonPeer = reach('peer');

  const out: Record<string, ShrinkwrapEntry> = {
    '': {
      name: opts.manifest.name,
      version: opts.manifest.version,
      ...(opts.manifest.license === undefined ? {} : { license: opts.manifest.license }),
      ...(nonEmpty(opts.manifest.dependencies) === undefined ? {} : { dependencies: { ...opts.manifest.dependencies } }),
      ...(nonEmpty(opts.manifest.bin) === undefined ? {} : { bin: { ...opts.manifest.bin } }),
      ...(nonEmpty(opts.manifest.engines) === undefined ? {} : { engines: { ...opts.manifest.engines } }),
    },
  };
  for (const location of [...tree.keys()].sort((a, b) => a.localeCompare(b))) {
    const node = tree.get(location)!;
    const version = baseVersion(node.key.slice(node.name.length + 1));
    const pkg = mapOf(packages[`${node.name}@${version}`], `packages.${node.name}@${version}`);
    const resolution = mapOf(pkg.resolution, `packages.${node.name}@${version}.resolution`);
    if (resolution.tarball !== undefined || resolution.type !== undefined) throw new Error(`${node.name}@${version} is not from the npm registry`);
    const integrity = textOf(resolution.integrity, `packages.${node.name}@${version}.resolution.integrity`);
    const meta = metas.get(location) ?? null;
    const scripts = meta?.scripts ?? {};
    const installScript = ['preinstall', 'install', 'postinstall'].some((s) => scripts[s] !== undefined) || (node.dir !== null && existsSync(path.join(node.dir, 'binding.gyp')));
    const lockList = (field: 'os' | 'cpu'): string[] | undefined => {
      const v = pkg[field];
      return Array.isArray(v) ? v : undefined;
    };
    out[location] = {
      version,
      resolved: registryTarball(node.name, version),
      integrity,
      ...(required.has(location) ? {} : { optional: true as const }),
      ...(nonPeer.has(location) ? {} : { peer: true as const }),
      ...(installScript ? { hasInstallScript: true as const } : {}),
      ...(typeof meta?.license === 'string' ? { license: meta.license } : {}),
      ...(nonEmpty(meta?.dependencies) === undefined ? {} : { dependencies: { ...meta!.dependencies } }),
      ...(nonEmpty(meta?.optionalDependencies) === undefined ? {} : { optionalDependencies: { ...meta!.optionalDependencies } }),
      ...(binOf(node.name, meta?.bin) === undefined ? {} : { bin: binOf(node.name, meta?.bin)! }),
      ...(nonEmpty(meta?.engines) === undefined ? {} : { engines: { ...meta!.engines } }),
      ...((meta?.os ?? lockList('os')) === undefined ? {} : { os: [...(meta?.os ?? lockList('os')!)] }),
      ...((meta?.cpu ?? lockList('cpu')) === undefined ? {} : { cpu: [...(meta?.cpu ?? lockList('cpu')!)] }),
      ...(nonEmpty(meta?.peerDependencies) === undefined ? {} : { peerDependencies: { ...meta!.peerDependencies } }),
      ...(nonEmpty(meta?.peerDependenciesMeta) === undefined ? {} : { peerDependenciesMeta: { ...meta!.peerDependenciesMeta } }),
    };
  }
  return { name: opts.manifest.name, version: opts.manifest.version, lockfileVersion: 3, requires: true, packages: out };
}

/** The shrinkwrap of the CLI: `packages/cli` in the repository's pnpm-lock.yaml. */
export function cliShrinkwrap(opts: { readonly repoRoot: string; readonly packageDir: string; readonly manifest: RootManifest }): Shrinkwrap {
  const lock = parseLockfile(readFileSync(path.join(opts.repoRoot, 'pnpm-lock.yaml'), 'utf8'));
  return shrinkwrapFromLock({ lock, importer: path.relative(opts.repoRoot, opts.packageDir).split(path.sep).join('/'), importerDir: opts.packageDir, manifest: opts.manifest });
}
