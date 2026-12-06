/**
 * Backup of what a rebuild from the repository cannot bring back, run by a person from their laptop
 * (logged in to the Railway CLI and linked to the project). A dry run by default:
 *
 *   pnpm exec tsx scripts/ops/backup.ts                       prints what it would copy, and how
 *   pnpm exec tsx scripts/ops/backup.ts --execute             copies it
 *     [--out ~/opentab-backups/<UTC time>] [--only postgres,volumes,verifier-keys] [--service scout,uptime]
 *
 * What it copies, into one private (0700) directory, with a manifest.json of sizes and SHA-256s:
 *
 * 1. postgres/postgres.dump: the Postgres service (the indexer's tables, the facilitator's ledger and
 *    budgets, the review requests). `railway run --service Postgres` starts a local `pg_dump` with
 *    the service's variables, and pg_dump reads DATABASE_PUBLIC_URL from its own environment: the
 *    URL is never printed, logged or written. pg_dump (PostgreSQL client tools as new as the server)
 *    must be installed; `pg_restore --list` then checks the dump reads back. Without this dump, a
 *    re-index from the chain takes about a day.
 * 2. volumes/<service>.tar.gz: each Railway volume (the verifier's database and keyd state, each
 *    tab-gate's receipt store, which is a seller's evidence, Scout's reports, the Bureau's DRP-1
 *    nonces, the Lapse agents' keyd state, the uptime samples). `railway ssh` runs a small script in
 *    the service's container: SQLite databases are copied with SQLite's backup API (consistent while
 *    the service writes), other files as they are, and keyd's generation marker
 *    (`keyd-state/generation.json`) is left out, with sockets and SQLite's side files. The archive
 *    comes back base64-encoded between two marker lines and is checked with `tar -tzf`.
 * 3. verifier-keys/: the verifier's `subject-hmac.key` and `audit.key` from
 *    <OPENTAB_KEYS_DIR or ~/opentab-keys>/verifier/, copied byte for byte (0600) without being
 *    printed. Apart from this copy they exist only on this laptop and in the verifier's Railway
 *    variables.
 *
 * Move the directory off the laptop (an encrypted drive or a password manager's file store) and
 * delete the local copy: it holds two keys and personal data (review contacts in the dump).
 *
 * Restoring (rehearse once on a scratch Railway environment before relying on it):
 * - Postgres: `railway run --service Postgres -- sh -c 'pg_restore --clean --if-exists --no-owner
 *   --dbname "$DATABASE_PUBLIC_URL" "$1"' sh postgres.dump`, then redeploy the indexer and the
 *   facilitator. The indexer resumes following the chain from where the dump left it.
 * - A volume: Railway's own volume backups (the service's Volume tab) restore in place and come
 *   first. This archive is the copy off Railway: unpack it into the volume of a stopped service (a
 *   one-off deployment whose start command is `sleep infinity`, then `railway ssh`), and own the
 *   files as before (node, uid 1000; keyd-state by uid 1001).
 * - keyd: the archive has no generation marker, so keyd sees the restore at its next start ("the
 *   generation marker is missing") and holds each lane until a seller receipt resyncs it; no old
 *   voucher position is signed again. A Railway volume backup brings the marker back with the
 *   state: then set KEYD_RESTORED=<restore date and time, for example 2026-11-29T10:00Z> (a new
 *   value per restore; keyd refuses a bare date) on the service for one deploy, and remove it.
 * - The verifier keys: set them again with scripts/deploy/railway-secrets.ts (verifier only).
 *
 * `railway ssh` and the transfer of a volume through it are from the Railway CLI's documentation,
 * not yet rehearsed on this project (29 Nov 2026); the dry run prints each command for that.
 * Nothing here sends a transaction or changes a service.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, copyFile, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { SERVICES } from '../../infra/railway/topology.js';

/** Railway's Postgres service, as services.json references it (`${{Postgres.DATABASE_URL}}`). */
export const POSTGRES_SERVICE = 'Postgres';
/** keyd's generation marker in a service's KEYD_STATE_DIR (packages/keyd store.ts: `<dir>/generation.json`). */
export const KEYD_MARKER = 'keyd-state/generation.json';
/** The verifier's key files kept only on the laptop and on Railway. */
export const VERIFIER_KEYS = ['subject-hmac.key', 'audit.key'] as const;
export const PARTS = ['postgres', 'volumes', 'verifier-keys'] as const;
export type Part = (typeof PARTS)[number];

const BEGIN = 'OPENTAB-BACKUP-BEGIN';
const END = 'OPENTAB-BACKUP-END';

/**
 * The script a volume's container runs (`sh -s -- <mount>`): a gzipped tar of the volume on stdout,
 * base64 between two marker lines. SQLite databases go through SQLite's backup API (node:sqlite),
 * so a database the service is writing is copied consistently; keyd's generation marker, SQLite's
 * side files and temporary files are left out (find -type f leaves sockets out).
 */
export function volumeSnapshotScript(): string {
  return [
    'set -eu',
    'src="$1"',
    'work="$(mktemp -d)"',
    "trap 'rm -rf \"$work\"' EXIT",
    'mkdir -p "$work/files"',
    'cd "$src"',
    `find . -type f ! -name '*.sqlite' ! -name '*.sqlite-wal' ! -name '*.sqlite-shm' ! -name '*.sqlite-journal' ! -name '*.tmp' ! -path './${KEYD_MARKER}' > "$work/list"`,
    'tar -cf - -T "$work/list" | (cd "$work/files" && tar -xpf -)',
    "find . -type f -name '*.sqlite' > \"$work/dbs\"",
    'while IFS= read -r db; do',
    '  mkdir -p "$work/files/$(dirname "$db")"',
    `  node -e "const s=require('node:sqlite');const d=new s.DatabaseSync(process.argv[1],{readOnly:true});s.backup(d,process.argv[2]).then(()=>d.close(),(e)=>{console.error(e.message);process.exit(1)})" "$db" "$work/files/$db"`,
    'done < "$work/dbs"',
    `echo ${BEGIN}`,
    'tar -czf - -C "$work/files" . | base64 | tr -d \'\\n\'',
    'echo',
    `echo ${END}`,
  ].join('\n');
}

/** The archive between the marker lines of a snapshot's output (any banner around it is ignored). */
export function extractArchive(output: string): Buffer {
  const start = output.indexOf(`${BEGIN}`);
  const end = output.indexOf(`${END}`, start + BEGIN.length);
  if (start === -1 || end === -1) throw new Error('the snapshot printed no archive between its marker lines');
  const b64 = output.slice(start + BEGIN.length, end).replace(/[^A-Za-z0-9+/=]/g, '');
  if (b64 === '') throw new Error('the snapshot printed an empty archive');
  return Buffer.from(b64, 'base64');
}

export interface Step {
  readonly part: Part;
  /** The Railway service it reads (none for the verifier keys). */
  readonly service: string | null;
  /** Where it writes, relative to the backup directory. */
  readonly output: string;
  /** The command, as argv (null for a local copy). Holds no secret: variables are named, never expanded here. */
  readonly argv: readonly string[] | null;
  readonly what: string;
}

export interface PlanOptions {
  readonly parts: readonly Part[];
  /** Only these volumes (default every service with one). */
  readonly services: readonly string[] | null;
  readonly environment: string;
  readonly keysDir: string;
}

/** The services with a Railway volume, and where it is mounted. */
export const volumeServices = (): { readonly name: string; readonly mount: string }[] =>
  SERVICES.filter((s) => s.volume !== null).map((s) => ({ name: s.name, mount: s.volume as string }));

/** What a run copies, step by step. */
export function backupPlan(o: PlanOptions): Step[] {
  const steps: Step[] = [];
  if (o.parts.includes('postgres')) {
    steps.push({
      part: 'postgres',
      service: POSTGRES_SERVICE,
      output: 'postgres/postgres.dump',
      // pg_dump expands DATABASE_PUBLIC_URL itself, inside the process railway run starts.
      argv: [
        'run',
        '--service',
        POSTGRES_SERVICE,
        '--environment',
        o.environment,
        '--',
        'sh',
        '-c',
        'exec pg_dump --format=custom --no-owner --no-privileges --file "$1" "$DATABASE_PUBLIC_URL"',
        'sh',
        '<out>/postgres/postgres.dump',
      ],
      what: 'pg_dump of the Postgres service (custom format)',
    });
  }
  if (o.parts.includes('volumes')) {
    const script = Buffer.from(volumeSnapshotScript()).toString('base64');
    for (const v of volumeServices()) {
      if (o.services !== null && !o.services.includes(v.name)) continue;
      steps.push({
        part: 'volumes',
        service: v.name,
        output: `volumes/${v.name}.tar.gz`,
        argv: ['ssh', '--service', v.name, '--environment', o.environment, `echo ${script} | base64 -d | sh -s -- ${v.mount}`],
        what: `the volume at ${v.mount}, without ${KEYD_MARKER}`,
      });
    }
  }
  if (o.parts.includes('verifier-keys')) {
    for (const k of VERIFIER_KEYS) {
      steps.push({ part: 'verifier-keys', service: null, output: `verifier-keys/${k}`, argv: null, what: `a copy of ${path.join(o.keysDir, 'verifier', k)} (0600)` });
    }
  }
  return steps;
}

export interface ManifestEntry {
  readonly output: string;
  readonly service: string | null;
  readonly bytes: number;
  readonly sha256: string;
  /** What reading it back showed: entries of the archive or the dump. */
  readonly check: string;
}

/** Runs a command; stdout as text. */
export type Runner = (bin: string, argv: readonly string[], opts?: { readonly cwd?: string }) => Promise<{ readonly code: number | null; readonly stdout: string; readonly stderr: string }>;

const spawnRunner: Runner = (bin, argv, opts) =>
  new Promise((resolve, reject) => {
    const child = spawn(bin, [...argv], { stdio: ['ignore', 'pipe', 'pipe'], ...(opts?.cwd === undefined ? {} : { cwd: opts.cwd }) });
    const out: Buffer[] = [];
    let err = '';
    child.stdout.on('data', (d: Buffer) => out.push(d));
    child.stderr.on('data', (d: Buffer) => (err += d.toString()));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout: Buffer.concat(out).toString('utf8'), stderr: err }));
  });

const firstLine = (s: string): string => s.trim().split('\n')[0]?.slice(0, 300) ?? '';

export interface ExecuteOptions {
  readonly out: string;
  readonly keysDir: string;
  readonly railway?: string;
  readonly run?: Runner;
  readonly log?: (line: string) => void;
  readonly now?: () => Date;
}

/** Runs the plan into `out` and writes manifest.json; throws on the first step that fails. */
export async function executeBackup(steps: readonly Step[], o: ExecuteOptions): Promise<ManifestEntry[]> {
  const run = o.run ?? spawnRunner;
  const railway = o.railway ?? 'railway';
  const log = o.log ?? (() => undefined);
  await mkdir(o.out, { recursive: true, mode: 0o700 });
  await chmod(o.out, 0o700);
  const entries: ManifestEntry[] = [];
  const record = async (step: Step, check: string): Promise<void> => {
    const file = path.join(o.out, step.output);
    const bytes = await readFile(file);
    entries.push({ output: step.output, service: step.service, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), check });
    log(`${step.output}: ${bytes.length} bytes, ${check}`);
  };
  if (steps.some((s) => s.part === 'postgres')) {
    const v = await run('pg_dump', ['--version']).catch(() => null);
    if (v === null || v.code !== 0) throw new Error('pg_dump is not installed: install the PostgreSQL client tools (as new as the server) first');
  }
  for (const step of steps) {
    const file = path.join(o.out, step.output);
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    if (step.part === 'postgres') {
      const argv = (step.argv ?? []).map((a) => (a === '<out>/postgres/postgres.dump' ? file : a));
      const r = await run(railway, argv);
      if (r.code !== 0) throw new Error(`${step.output}: railway run exited ${r.code}: ${firstLine(r.stderr)}`);
      await chmod(file, 0o600);
      const list = await run('pg_restore', ['--list', file]).catch(() => null);
      const check = list === null || list.code !== 0 ? 'NOT checked: pg_restore --list failed or is not installed' : `pg_restore --list: ${list.stdout.split('\n').filter((l) => l !== '' && !l.startsWith(';')).length} entries`;
      await record(step, check);
    } else if (step.part === 'volumes') {
      const r = await run(railway, step.argv ?? []);
      if (r.code !== 0) throw new Error(`${step.output}: railway ssh exited ${r.code}: ${firstLine(r.stderr)}`);
      await writeFile(file, extractArchive(r.stdout), { mode: 0o600 });
      const list = await run('tar', ['-tzf', file]);
      if (list.code !== 0) throw new Error(`${step.output}: the archive does not read back (tar -tzf): ${firstLine(list.stderr)}`);
      const names = list.stdout.split('\n').filter((l) => l !== '' && !l.endsWith('/'));
      if (names.some((n) => n.replace(/^\.\//, '') === KEYD_MARKER)) throw new Error(`${step.output}: the archive holds ${KEYD_MARKER}, which must stay out of a restore`);
      await record(step, `tar -tzf: ${names.length} files`);
    } else {
      const name = path.basename(step.output);
      const from = path.join(o.keysDir, 'verifier', name);
      const st = await stat(from).catch(() => null);
      if (st === null || !st.isFile()) throw new Error(`${from} is not there: the verifier keys are copied from it`);
      await copyFile(from, file);
      await chmod(file, 0o600);
      await record(step, 'copied');
    }
  }
  const manifest = {
    format: 'opentab-backup/v1',
    createdAt: (o.now ?? (() => new Date()))().toISOString(),
    excluded: [KEYD_MARKER, '*.sqlite-wal', '*.sqlite-shm', '*.sqlite-journal', '*.tmp', 'sockets'],
    entries,
  };
  await writeFile(path.join(o.out, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
  return entries;
}

/** `--only`: the parts named, in plan order; null when one is unknown. */
export function parseParts(text: string | undefined): Part[] | null {
  if (text === undefined) return [...PARTS];
  const named = text.split(',');
  return named.every((p) => (PARTS as readonly string[]).includes(p)) ? PARTS.filter((p) => named.includes(p)) : null;
}

/** The default backup directory: `~/opentab-backups/<UTC time>`. */
export const defaultOut = (now: Date, home: string = homedir()): string => path.join(home, 'opentab-backups', now.toISOString().replace(/[:.]/g, '-'));

async function main(): Promise<number> {
  let values;
  try {
    ({ values } = parseArgs({
      options: {
        execute: { type: 'boolean', default: false },
        out: { type: 'string' },
        only: { type: 'string' },
        service: { type: 'string' },
        environment: { type: 'string', default: 'production' },
      },
      strict: true,
    }));
  } catch (e) {
    process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
    return 2;
  }
  const parts = parseParts(values.only);
  if (parts === null) {
    process.stderr.write(`--only takes ${PARTS.join(', ')}\n`);
    return 2;
  }
  const services = values.service === undefined ? null : values.service.split(',');
  const known = volumeServices().map((v) => v.name);
  const unknown = (services ?? []).filter((s) => !known.includes(s));
  if (unknown.length > 0) {
    process.stderr.write(`no volume on: ${unknown.join(', ')} (volumes: ${known.join(', ')})\n`);
    return 2;
  }
  const keysDir = process.env.OPENTAB_KEYS_DIR ?? path.join(homedir(), 'opentab-keys');
  const steps = backupPlan({ parts, services, environment: values.environment, keysDir });
  const out = path.resolve(values.out ?? defaultOut(new Date()));
  if (!values.execute) {
    process.stdout.write(`Backup into ${out} (dry run: nothing is read or written):\n`);
    for (const s of steps) {
      const how = s.argv === null ? 'local copy' : s.part === 'volumes' ? `railway ssh --service ${s.service} (the snapshot script; --execute runs it)` : `railway ${s.argv.join(' ')}`;
      process.stdout.write(`  ${s.output}: ${s.what}\n    ${how}\n`);
    }
    process.stdout.write('Run again with --execute. Then move the directory to encrypted storage off this laptop and delete it here.\n');
    return 0;
  }
  try {
    const entries = await executeBackup(steps, { out, keysDir, railway: process.env.RAILWAY_BIN ?? 'railway', log: (l) => process.stdout.write(`${l}\n`) });
    process.stdout.write(`${entries.length} file(s) in ${out}, listed with their SHA-256 in manifest.json. Move the directory to encrypted storage off this laptop and delete it here.\n`);
    return 0;
  } catch (e) {
    process.stderr.write(`backup stopped: ${e instanceof Error ? e.message : String(e)}\n`);
    return 1;
  }
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  process.exitCode = await main();
}
