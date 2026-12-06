/**
 * scripts/ops/backup.ts: the plan (every volume, Postgres, the verifier keys), the snapshot script a
 * volume's container runs (run here on a local directory: SQLite through its backup API, keyd's
 * generation marker left out), and a whole run against a stand-in `railway` binary and TEST-ONLY
 * files. No real Railway command runs, and no real key is read.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import {
  backupPlan,
  defaultOut,
  executeBackup,
  extractArchive,
  KEYD_MARKER,
  parseParts,
  type Runner,
  volumeServices,
  volumeSnapshotScript,
} from '../../scripts/ops/backup.js';
import { SERVICES } from '../railway/topology.js';

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});
const temp = async (): Promise<string> => {
  const d = await mkdtemp(path.join(tmpdir(), 'opentab-backup-'));
  dirs.push(d);
  return d;
};

function sh(script: string, args: readonly string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const c = spawn('sh', ['-c', script, 'sh', ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    c.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
    c.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
    c.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

/** A volume like a seller's: a live SQLite receipt store (WAL), keyd state with its marker, a socket-like file. */
async function volume(): Promise<string> {
  const v = await temp();
  await mkdir(path.join(v, 'keyd-state'), { recursive: true });
  await writeFile(path.join(v, 'keyd-state', 'state.json'), '{"generation":"TEST-ONLY","counter":7}\n');
  await writeFile(path.join(v, KEYD_MARKER), '{"format":"opentab-keyd-marker/v1","generation":"TEST-ONLY","counter":7}\n');
  await mkdir(path.join(v, 'uptime'), { recursive: true });
  await writeFile(path.join(v, 'uptime', 'samples-2026-11-29.jsonl'), '{"at":"2026-11-29T00:00:00.000Z"}\n');
  const db = new DatabaseSync(path.join(v, 'tab-gate.sqlite'));
  db.exec("PRAGMA journal_mode = WAL; CREATE TABLE receipts (id INTEGER PRIMARY KEY, body TEXT); INSERT INTO receipts (body) VALUES ('TEST-ONLY receipt');");
  // Left open, as the service holds it: the WAL file exists beside the database.
  return v;
}

describe('backup.ts', () => {
  it('plans Postgres, every Railway volume and the two verifier keys, and puts no secret in a command', () => {
    expect(parseParts(undefined)).toEqual(['postgres', 'volumes', 'verifier-keys']);
    expect(parseParts('verifier-keys,postgres')).toEqual(['postgres', 'verifier-keys']);
    expect(parseParts('postgres,keys')).toBeNull();
    const steps = backupPlan({ parts: ['postgres', 'volumes', 'verifier-keys'], services: null, environment: 'production', keysDir: '/k' });
    const withVolume = SERVICES.filter((s) => s.volume !== null).map((s) => s.name);
    expect(withVolume).toEqual(expect.arrayContaining(['verifier', 'tab-gate-meter', 'tab-gate-notary', 'scout', 'bureau', 'lapse', 'lapse-3', 'uptime']));
    expect(steps.map((s) => s.output)).toEqual(['postgres/postgres.dump', ...withVolume.map((n) => `volumes/${n}.tar.gz`), 'verifier-keys/subject-hmac.key', 'verifier-keys/audit.key']);
    const pg = steps[0]!;
    expect(pg.argv?.slice(0, 6)).toEqual(['run', '--service', 'Postgres', '--environment', 'production', '--']);
    // The URL is a variable pg_dump expands in its own process, never a value here.
    expect(pg.argv).toContain('exec pg_dump --format=custom --no-owner --no-privileges --file "$1" "$DATABASE_PUBLIC_URL"');
    expect(backupPlan({ parts: ['volumes'], services: ['uptime'], environment: 'production', keysDir: '/k' }).map((s) => s.service)).toEqual(['uptime']);
    expect(volumeServices().every((v) => v.mount === '/data')).toBe(true);
    expect(defaultOut(new Date('2026-11-29T10:11:12.000Z'), '/home/x')).toBe('/home/x/opentab-backups/2026-11-29T10-11-12-000Z');
  });

  it("snapshots a volume with SQLite's backup API, and leaves keyd's generation marker out", async () => {
    const v = await volume();
    const r = await sh(volumeSnapshotScript(), [v]);
    expect(r.code, r.stderr).toBe(0);
    const out = await temp();
    const archive = path.join(out, 'v.tar.gz');
    // A banner around the markers (as a remote shell may print) is ignored.
    await writeFile(archive, extractArchive(`Welcome\r\n${r.stdout}\r\nbye\n`));
    const unpacked = path.join(out, 'x');
    await mkdir(unpacked);
    expect((await sh('tar -xzf "$1" -C "$2"', [archive, unpacked])).code).toBe(0);
    const listed = (await sh('cd "$1" && find . -type f | sort', [unpacked])).stdout.trim().split('\n');
    expect(listed).toEqual(['./keyd-state/state.json', './tab-gate.sqlite', './uptime/samples-2026-11-29.jsonl']);
    // The copied database holds the row written through the open connection's WAL.
    const copy = new DatabaseSync(path.join(unpacked, 'tab-gate.sqlite'), { readOnly: true });
    expect(copy.prepare('SELECT body FROM receipts').all()).toEqual([{ body: 'TEST-ONLY receipt' }]);
    copy.close();
    expect(() => extractArchive('no markers')).toThrow(/no archive/);
  });

  it('runs the plan with a stand-in railway, writes a private directory and a manifest, and never prints the database URL', async () => {
    const v = await volume();
    const snapshot = await sh(volumeSnapshotScript(), [v]);
    const keys = await temp();
    await mkdir(path.join(keys, 'verifier'));
    for (const k of ['subject-hmac.key', 'audit.key']) await writeFile(path.join(keys, 'verifier', k), `TEST-ONLY ${k}`, { mode: 0o600 });
    const calls: string[][] = [];
    const run: Runner = async (bin, argv) => {
      calls.push([bin, ...argv]);
      if (bin === 'pg_dump' || bin === 'pg_restore') return { code: 0, stdout: bin === 'pg_restore' ? ';\n; Archive\n1; 0 0 SCHEMA - indexer\n2; 0 0 TABLE indexer reviews\n' : 'pg_dump (PostgreSQL) 17.2\n', stderr: '' };
      if (bin === 'tar') return sh('tar -tzf "$1"', [argv[1] ?? '']);
      if (argv[0] === 'run') {
        // railway run: the command writes its --file; the URL is in its environment only.
        await writeFile(argv.at(-1) ?? '', 'TEST-ONLY dump');
        return { code: 0, stdout: '', stderr: '' };
      }
      return { code: 0, stdout: snapshot.stdout, stderr: '' };
    };
    const out = path.join(await temp(), 'backup');
    const steps = backupPlan({ parts: ['postgres', 'volumes', 'verifier-keys'], services: ['tab-gate-meter'], environment: 'production', keysDir: keys });
    const lines: string[] = [];
    const entries = await executeBackup(steps, { out, keysDir: keys, railway: 'railway', run, log: (l) => lines.push(l), now: () => new Date('2026-11-29T10:00:00Z') });
    expect(entries.map((e) => [e.output, e.check])).toEqual([
      ['postgres/postgres.dump', 'pg_restore --list: 2 entries'],
      ['volumes/tab-gate-meter.tar.gz', 'tar -tzf: 3 files'],
      ['verifier-keys/subject-hmac.key', 'copied'],
      ['verifier-keys/audit.key', 'copied'],
    ]);
    expect((await stat(out)).mode & 0o777).toBe(0o700);
    for (const e of entries) expect((await stat(path.join(out, e.output))).mode & 0o777, e.output).toBe(0o600);
    const key = await readFile(path.join(out, 'verifier-keys', 'audit.key'));
    expect(entries[3]?.sha256).toBe(createHash('sha256').update(key).digest('hex'));
    const manifest = JSON.parse(await readFile(path.join(out, 'manifest.json'), 'utf8')) as { format: string; excluded: string[]; entries: unknown[] };
    expect([manifest.format, manifest.excluded[0], manifest.entries.length]).toEqual(['opentab-backup/v1', KEYD_MARKER, 4]);
    // The stand-in saw the commands: pg_dump checked first, the dump written to the backup directory.
    expect(calls[0]).toEqual(['pg_dump', '--version']);
    expect(calls[1]?.at(-1)).toBe(path.join(out, 'postgres', 'postgres.dump'));
    expect(calls.find((c) => c[1] === 'ssh')?.slice(0, 6)).toEqual(['railway', 'ssh', '--service', 'tab-gate-meter', '--environment', 'production']);
    // Nothing logged holds a key's bytes or a variable's value.
    expect(lines.join('\n')).not.toMatch(/TEST-ONLY|DATABASE_PUBLIC_URL=/);
  });

  it('stops when pg_dump is missing, when a key file is missing, and when an archive holds the keyd marker', async () => {
    const out = path.join(await temp(), 'b');
    const noPg: Runner = async () => ({ code: 127, stdout: '', stderr: 'not found' });
    await expect(executeBackup(backupPlan({ parts: ['postgres'], services: null, environment: 'production', keysDir: '/k' }), { out, keysDir: '/k', run: noPg })).rejects.toThrow(/pg_dump is not installed/);
    const keys = await temp();
    await expect(executeBackup(backupPlan({ parts: ['verifier-keys'], services: null, environment: 'production', keysDir: keys }), { out, keysDir: keys })).rejects.toThrow(/subject-hmac\.key is not there/);
    // A container whose script kept the marker (an older snapshot script, say): refused.
    const v = await temp();
    await mkdir(path.join(v, 'keyd-state'));
    await writeFile(path.join(v, KEYD_MARKER), '{}');
    await chmod(v, 0o755);
    const withMarker = await sh(`cd "$1" && echo OPENTAB-BACKUP-BEGIN && tar -czf - . | base64 | tr -d '\\n' && echo && echo OPENTAB-BACKUP-END`, [v]);
    const run: Runner = async (bin, argv) => (bin === 'tar' ? sh('tar -tzf "$1"', [argv[1] ?? '']) : { code: 0, stdout: withMarker.stdout, stderr: '' });
    await expect(executeBackup(backupPlan({ parts: ['volumes'], services: ['uptime'], environment: 'production', keysDir: '/k' }), { out, keysDir: '/k', run })).rejects.toThrow(/holds keyd-state\/generation\.json/);
  });
});
