/**
 * Sets OpenTab's secret Railway variables from the local key files, without a secret ever
 * appearing in argv, output or logs:
 *
 *   pnpm exec tsx scripts/deploy/railway-secrets.ts                           names and sizes only (dry run)
 *   pnpm exec tsx scripts/deploy/railway-secrets.ts --execute --service scout [--service …]
 *     [--environment production] [--opt-in indexer.SECRET_FILE__ANCHOR_KEY_FILE]...
 *
 * Nothing is set without --execute. With --execute, production (the default environment) also needs
 * each service named with --service, so one command never rewrites every service's keys.
 *
 * For each service in infra/railway/topology.ts it reads the files its secret variables come from
 * (`<keys dir>/<file>` for wallet exports and verifier keys, `<keyd dir>/<name>.key.json` for keyd
 * keys), base64-encodes them and runs
 *
 *   railway variable set <NAME> --stdin --service <service> --environment <env> --skip-deploys
 *
 * with the value on stdin. infra/entrypoint.mjs turns them back into 0600 files on a tmpfs.
 * Variables a person sets (ANTHROPIC_API_KEY, OPERATOR_TOKEN, ALERT_WEBHOOK) are listed, never
 * set. Opt-in secrets (`optIn` in the topology: the indexer's daily anchor key) are set only when
 * named with --opt-in. The railway CLI must be logged in and linked to the project (`railway link`).
 *
 * With Railway CLI 5.54.x, `--skip-deploys` sets each variable at once (it does not become a staged
 * change in the dashboard) and starts no deployment: the service reads it at its next deployment,
 * so redeploy each service afterwards (the script prints the commands).
 *
 * Options: --keys-dir (default OPENTAB_KEYS_DIR or ~/opentab-keys), --keyd-dir (default
 * KEYD_KEY_DIR or ~/.opentab/keyd), --service (repeatable; default every service),
 * --opt-in <service>.<NAME> (repeatable), --environment (default production), --execute (without it,
 * a dry run; --dry-run is accepted and changes nothing).
 */
import { spawn } from 'node:child_process';
import { lstat, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { type RailwayService, type SecretVar, SERVICES } from '../../infra/railway/topology.js';

/** Largest secret file read (a wallet export is a few KiB). */
const MAX_FILE_BYTES = 256 * 1024;
const KEY_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export interface SecretDirs {
  readonly keysDir: string;
  readonly keydDir: string;
}

/** One variable to set: the service, the name and the base64 value (never printed). */
export interface PreparedSecret {
  readonly service: string;
  readonly name: string;
  /** The file the value came from, for messages. */
  readonly file: string;
  readonly fileBytes: number;
  readonly value: string;
}

export interface Prepared {
  readonly secrets: PreparedSecret[];
  /** Variables a person sets in the dashboard: `<service>.<NAME>`. */
  readonly manual: string[];
  /** Required files that are missing or unusable (the run sets nothing when there are any). */
  readonly problems: string[];
  /** Opt-in secrets that were not asked for: `<service>.<NAME>`. */
  readonly optedOut: string[];
}

/** Where a secret's file is, or null for a manual one. */
export function sourceFile(v: SecretVar, dirs: SecretDirs): string | null {
  switch (v.source.kind) {
    case 'keys-file':
      return path.join(dirs.keysDir, v.source.path);
    case 'keyd-key':
      return path.join(dirs.keydDir, `${v.source.name}.key.json`);
    case 'manual':
      return null;
  }
}

async function readSecretFile(file: string): Promise<Buffer | string> {
  let st;
  try {
    st = await lstat(file);
  } catch {
    return 'missing';
  }
  if (!st.isFile()) return 'not a regular file';
  if ((st.mode & 0o077) !== 0) return `mode ${(st.mode & 0o777).toString(8)}; group and world must have no access (chmod 600)`;
  if (st.size === 0 || st.size > MAX_FILE_BYTES) return `size ${st.size} bytes is out of range`;
  return readFile(file);
}

/**
 * Reads and encodes every secret of `services`. Missing optional files are skipped; opt-in secrets
 * are skipped (and not read) unless `optIn` names them as `<service>.<NAME>`.
 */
export async function prepare(services: readonly RailwayService[], dirs: SecretDirs, optIn: ReadonlySet<string> = new Set()): Promise<Prepared> {
  const secrets: PreparedSecret[] = [];
  const manual: string[] = [];
  const problems: string[] = [];
  const optedOut: string[] = [];
  for (const s of services) {
    for (const v of s.secrets) {
      if (v.optIn === true && !optIn.has(`${s.name}.${v.name}`)) {
        optedOut.push(`${s.name}.${v.name}`);
        continue;
      }
      const file = sourceFile(v, dirs);
      if (file === null) {
        manual.push(`${s.name}.${v.name}${v.required ? '' : ' (optional)'}`);
        continue;
      }
      const read = await readSecretFile(file);
      if (typeof read === 'string') {
        if ((v.required && v.optIn !== true) || read !== 'missing' || optIn.has(`${s.name}.${v.name}`)) problems.push(`${s.name}.${v.name}: ${file}: ${read}`);
        continue;
      }
      if (v.source.kind === 'keyd-key') {
        let name: unknown;
        try {
          name = (JSON.parse(read.toString('utf8')) as { name?: unknown }).name;
        } catch {
          name = undefined;
        }
        if (name !== v.source.name || typeof name !== 'string' || !KEY_NAME_RE.test(name)) {
          read.fill(0);
          problems.push(`${s.name}.${v.name}: ${file}: not the keyd key named ${v.source.name}`);
          continue;
        }
      }
      secrets.push({ service: s.name, name: v.name, file, fileBytes: read.length, value: read.toString('base64') });
      read.fill(0);
    }
  }
  return { secrets, manual, problems, optedOut };
}

/** Runs `railway <args>` with `stdin` as input; resolves to its exit code. Output is captured, not printed. */
export type RailwayRunner = (args: readonly string[], stdin: string) => Promise<number>;

/** The real runner: the `railway` CLI (or RAILWAY_BIN), stdout and stderr discarded. */
export const railwayCli: RailwayRunner = (args, stdin) =>
  new Promise((resolve, reject) => {
    const child = spawn(process.env.RAILWAY_BIN ?? 'railway', args, { stdio: ['pipe', 'ignore', 'ignore'] });
    child.on('error', reject);
    child.on('exit', (code) => resolve(code ?? 1));
    child.stdin.end(stdin);
  });

/** The arguments of one `railway variable set` (the value goes on stdin, never here). */
export function setArgs(secret: Pick<PreparedSecret, 'service' | 'name'>, environment: string): string[] {
  return ['variable', 'set', secret.name, '--stdin', '--service', secret.service, '--environment', environment, '--skip-deploys'];
}

/** Sets every prepared secret, reporting each name (never a value) to `out`; returns the names that failed. */
export async function apply(
  prepared: readonly PreparedSecret[],
  environment: string,
  run: RailwayRunner,
  out: (line: string) => void = (line) => void process.stdout.write(line),
): Promise<string[]> {
  const failed: string[] = [];
  for (const s of prepared) {
    const code = await run(setArgs(s, environment), s.value);
    out(`${code === 0 ? 'set   ' : 'FAILED'} ${s.service}.${s.name}\n`);
    if (code !== 0) failed.push(`${s.service}.${s.name}`);
  }
  return failed;
}

/** The dry-run listing: variable names and sizes only. */
export function describe(p: Prepared): string {
  const lines = p.secrets.map((s) => `${s.service}.${s.name}: ${s.fileBytes} bytes from ${s.file} (${s.value.length} base64 characters)`);
  for (const m of p.manual) lines.push(`${m}: set by hand in the Railway dashboard`);
  for (const o of p.optedOut) lines.push(`${o}: opt-in, not set (--opt-in ${o})`);
  for (const problem of p.problems) lines.push(`PROBLEM ${problem}`);
  return `${lines.join('\n')}\n`;
}

/**
 * What to do once the variables are set. With Railway CLI 5.54.x, `railway variable set
 * --skip-deploys` applies a variable at once (it is not a staged change waiting in the dashboard)
 * and deploys nothing, so each service runs without it until its next deployment.
 */
export function afterSetMessage(services: readonly string[]): string {
  const names = [...new Set(services)];
  if (names.length === 0) return 'No variable was set.\n';
  return [
    'These variables are already set on Railway: with CLI 5.54.x, --skip-deploys applies each one at once and starts no deployment.',
    'Each service reads them at its next deployment. Redeploy:',
    ...names.map((n) => `  railway redeploy --service ${n} --yes`),
    '',
  ].join('\n');
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      'dry-run': { type: 'boolean', default: false },
      execute: { type: 'boolean', default: false },
      service: { type: 'string', multiple: true },
      environment: { type: 'string', default: 'production' },
      'opt-in': { type: 'string', multiple: true },
      'keys-dir': { type: 'string' },
      'keyd-dir': { type: 'string' },
    },
    strict: true,
  });
  const dirs: SecretDirs = {
    keysDir: values['keys-dir'] ?? process.env.OPENTAB_KEYS_DIR ?? path.join(homedir(), 'opentab-keys'),
    keydDir: values['keyd-dir'] ?? process.env.KEYD_KEY_DIR ?? path.join(homedir(), '.opentab', 'keyd'),
  };
  const wanted = values.service ?? null;
  const dryRun = !values.execute || values['dry-run'];
  if (!dryRun && values.environment === 'production' && wanted === null) {
    process.stderr.write(`--execute in production sets only the services named with --service; known: ${SERVICES.map((s) => s.name).join(', ')}\n`);
    return 2;
  }
  const services = SERVICES.filter((s) => wanted === null || wanted.includes(s.name));
  if (wanted !== null && services.length !== wanted.length) {
    process.stderr.write(`unknown service; known: ${SERVICES.map((s) => s.name).join(', ')}\n`);
    return 2;
  }
  const optIn = new Set(values['opt-in'] ?? []);
  const known = new Set(SERVICES.flatMap((s) => s.secrets.filter((v) => v.optIn === true).map((v) => `${s.name}.${v.name}`)));
  for (const o of optIn) {
    if (!known.has(o)) {
      process.stderr.write(`--opt-in ${o}: not an opt-in secret; known: ${[...known].join(', ')}\n`);
      return 2;
    }
  }
  const prepared = await prepare(services, dirs, optIn);
  if (dryRun) {
    process.stdout.write(describe(prepared));
    process.stdout.write('dry run: nothing was set (add --execute, and --service for each service, to set them).\n');
    return prepared.problems.length === 0 ? 0 : 1;
  }
  if (prepared.problems.length > 0) {
    process.stderr.write(`nothing was set:\n${prepared.problems.map((p) => `  ${p}`).join('\n')}\n`);
    return 1;
  }
  const failed = await apply(prepared.secrets, values.environment, railwayCli);
  for (const m of prepared.manual) process.stdout.write(`manual ${m}\n`);
  for (const o of prepared.optedOut) process.stdout.write(`opt-in ${o}: not set\n`);
  const set = prepared.secrets.filter((x) => !failed.includes(`${x.service}.${x.name}`)).map((x) => x.service);
  process.stdout.write(afterSetMessage(set));
  return failed.length === 0 ? 0 : 1;
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  process.exitCode = await main();
}
