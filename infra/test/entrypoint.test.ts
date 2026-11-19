import { spawn } from 'node:child_process';
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { decodeBase64, EntrypointError, keydEnv, materialize, onTmpfs, planSecrets } from '../entrypoint.mjs';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const ENTRYPOINT = path.join(ROOT, 'infra', 'entrypoint.mjs');
const b64 = (s: string): string => Buffer.from(s, 'utf8').toString('base64');

const dirs: string[] = [];
async function tempDir(): Promise<string> {
  const d = await mkdtemp(path.join(tmpdir(), 'otent-'));
  dirs.push(d);
  return d;
}
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

interface Run {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

function run(args: string[], env: Record<string, string>, timeoutMs = 60_000): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [ENTRYPOINT, ...args], { env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
    child.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.on('error', reject);
    child.on('exit', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

describe('decodeBase64', () => {
  it('decodes canonical base64 and ignores whitespace', () => {
    expect(decodeBase64('X', `${b64('hello world')}\n`).toString()).toBe('hello world');
  });

  it.each([
    ['empty', ''],
    ['not base64', 'not base64!'],
    ['bad length', 'abc'],
    ['url-safe alphabet', '-_-_'],
    ['non-canonical padding bits', 'aGk='.replace('k', 'l')],
  ])('refuses %s', (_n, value) => {
    expect(() => decodeBase64('X', value)).toThrow(EntrypointError);
  });

  it('refuses more than 1 MiB', () => {
    expect(() => decodeBase64('X', Buffer.alloc(1024 * 1024 + 3).toString('base64'))).toThrow(/more than/);
  });
});

describe('onTmpfs', () => {
  const mounts = ['overlay / overlay rw 0 0', 'tmpfs /dev/shm tmpfs rw,nosuid,nodev 0 0', '/dev/vda /data ext4 rw 0 0', 'tmpfs /data/tmp tmpfs rw 0 0'].join('\n');

  it('uses the longest mount point that contains the directory', () => {
    expect(onTmpfs('/dev/shm', mounts)).toBe(true);
    expect(onTmpfs('/dev/shm/opentab-x', mounts)).toBe(true);
    expect(onTmpfs('/data', mounts)).toBe(false);
    expect(onTmpfs('/data/tmp/x', mounts)).toBe(true);
    expect(onTmpfs('/tmp', mounts)).toBe(false);
    expect(onTmpfs('/dev/shmx', mounts)).toBe(false);
  });
});

describe('planSecrets', () => {
  const key = (name: string): string => b64(JSON.stringify({ format: 'opentab-keyd-key/v1', name, role: 'seller' }));

  it('splits secret files and keyd keys out of the environment', () => {
    const plan = planSecrets({ PORT: '8080', SECRET_FILE__SPONSOR_KEY_FILE: b64('{"a":1}'), KEYD_KEY__METER: key('meter') });
    expect(plan.childEnv).toEqual({ PORT: '8080' });
    expect(plan.files.map((f: { target: string }) => f.target)).toEqual(['SPONSOR_KEY_FILE']);
    expect(plan.keys.map((k: { keyName: string }) => k.keyName)).toEqual(['meter']);
  });

  it.each([
    ['a protected target', { SECRET_FILE__NODE_OPTIONS: b64('x') }],
    ['PATH', { SECRET_FILE__PATH: b64('x') }],
    ['a lower-case target', { SECRET_FILE__sponsor: b64('x') }],
    ['a target that is already set', { SECRET_FILE__WALLET_KEY_FILE: b64('x'), WALLET_KEY_FILE: '/elsewhere' }],
    ['a key that is not JSON', { KEYD_KEY__A: b64('nope') }],
    ['a key without a valid name', { KEYD_KEY__A: b64('{"name":"../x"}') }],
    ['the same key twice', { KEYD_KEY__A: key('scout'), KEYD_KEY__B: key('scout') }],
    ['a bad label', { 'KEYD_KEY__a-b': key('scout') }],
    ['bad base64', { SECRET_FILE__X_FILE: '***' }],
  ])('fails closed on %s', (_n, env) => {
    expect(() => planSecrets(env)).toThrow(EntrypointError);
  });
});

describe('materialize and keydEnv', () => {
  it('writes 0600 files in a fresh 0700 directory and points the variables at them', async () => {
    const parent = await tempDir();
    const plan = planSecrets({ SECRET_FILE__AUDIT_KEY_FILE: b64('audit'), KEYD_KEY__SCOUT: b64('{"name":"scout"}'), OTHER: 'kept' });
    const out = materialize(plan, parent, null);
    if (out.dir === null || out.keyDir === null || out.env.AUDIT_KEY_FILE === undefined) throw new Error('expected a secrets directory');
    expect(out.env.OTHER).toBe('kept');
    expect(out.env.SECRET_FILE__AUDIT_KEY_FILE).toBeUndefined();
    expect(out.env.AUDIT_KEY_FILE).toBe(path.join(out.dir, 'audit_key_file'));
    expect((await stat(out.dir)).mode & 0o777).toBe(0o700);
    expect((await stat(out.env.AUDIT_KEY_FILE)).mode & 0o777).toBe(0o600);
    expect(await readdir(out.keyDir)).toEqual(['scout.key.json']);
    expect((await stat(path.join(out.keyDir, 'scout.key.json'))).mode & 0o777).toBe(0o600);
    expect(plan.files[0]?.bytes.every((b: number) => b === 0)).toBe(true);

    const k = keydEnv({ PATH: '/bin', BUREAU: '<13064,0>', KEYD_STATE_DIR: '/data/k', ANTHROPIC_API_KEY: 'sk-ant-x', AUDIT_KEY_FILE: '/x' }, out.dir, out.keyDir);
    expect(k).toEqual({ PATH: '/bin', KEYD_STATE_DIR: '/data/k', KEYD_BUREAU: '<13064,0>', KEYD_KEY_DIR: out.keyDir, KEYD_SOCKET: path.join(out.dir, 'run', 'keyd.sock') });
  });

  it('creates nothing when there are no secrets', () => {
    expect(materialize(planSecrets({ A: '1' }), '/nonexistent', null)).toEqual({ dir: null, env: { A: '1' }, keyDir: null });
  });
});

describe('the entrypoint process', () => {
  const probe = (expr: string): string[] => ['node', '-e', `process.stdout.write(JSON.stringify(${expr}))`];

  it('refuses a parent that is not a tmpfs unless allowed, and starts nothing', async ({ skip }) => {
    const parent = await tempDir();
    let tmpfs = false;
    try {
      tmpfs = onTmpfs(parent);
    } catch {
      tmpfs = false;
    }
    if (tmpfs) skip('the temporary directory is itself on a tmpfs here');
    const r = await run(probe('1'), { OPENTAB_SECRETS_PARENT: parent, SECRET_FILE__X_FILE: b64('secret value') });
    expect(r.code).toBe(1);
    expect(r.stdout).toBe('');
    expect(r.stderr).toMatch(/not a tmpfs/);
    expect(r.stderr).not.toContain('secret value');
  });

  it('gives the service the file, not the variable, and removes the directory on exit', async () => {
    const parent = await tempDir();
    const r = await run(
      probe("{ file: process.env.X_FILE, raw: process.env.SECRET_FILE__X_FILE ?? null, text: require('fs').readFileSync(process.env.X_FILE, 'utf8') }"),
      { OPENTAB_SECRETS_PARENT: parent, OPENTAB_SECRETS_ALLOW_DISK: '1', SECRET_FILE__X_FILE: b64('secret value') },
    );
    expect(r.code).toBe(0);
    const seen = JSON.parse(r.stdout) as { file: string; raw: string | null; text: string };
    expect(seen.raw).toBeNull();
    expect(seen.text).toBe('secret value');
    expect(seen.file.startsWith(parent)).toBe(true);
    expect(await readdir(parent)).toEqual([]);
    expect(r.stderr).toMatch(/"variable":"SECRET_FILE__X_FILE"/);
    expect(r.stderr).not.toContain('secret value');
    expect(r.stderr).not.toContain(b64('secret value'));
  });

  it("exits with the service's status", async () => {
    expect((await run(['node', '-e', 'process.exit(3)'], {})).code).toBe(3);
    expect((await run(['/nonexistent/command'], {})).code).toBe(127);
    expect((await run([], {})).code).toBe(1);
  });

  it('starts keyd beside the service on a private socket and deletes the key files once it is up', async () => {
    const keys = await tempDir();
    const keygen = await new Promise<number | null>((resolve) => {
      const c = spawn(process.execPath, [path.join(ROOT, 'packages/keyd/bin/opentab-keyd.mjs'), 'keygen', '--role', 'seller', '--name', 'meter', '--key-dir', keys], { stdio: 'ignore' });
      c.on('exit', resolve);
    });
    expect(keygen).toBe(0);
    const { readFile } = await import('node:fs/promises');
    const keyFile = (await readFile(path.join(keys, 'meter.key.json'))).toString('base64');
    const parent = await tempDir();
    const state = await tempDir();
    const r = await run(
      probe(
        "{ socket: process.env.KEYD_SOCKET, up: require('fs').existsSync(process.env.KEYD_SOCKET), keyDirGone: !require('fs').existsSync(require('path').join(require('path').dirname(require('path').dirname(process.env.KEYD_SOCKET)), 'keyd')), stateDir: process.env.KEYD_STATE_DIR ?? null, raw: process.env.KEYD_KEY__METER ?? null, seller: process.env.KEYD_SELLER_KEY }",
      ),
      {
        OPENTAB_SECRETS_PARENT: parent,
        OPENTAB_SECRETS_ALLOW_DISK: '1',
        KEYD_KEY__METER: keyFile,
        KEYD_STATE_DIR: path.join(state, 'keyd-state'),
        KEYD_SELLER_KEY: 'meter',
        BUREAU: '<13064,0>',
      },
    );
    expect(r.code).toBe(0);
    const seen = JSON.parse(r.stdout.slice(r.stdout.lastIndexOf('{"socket"'))) as Record<string, unknown>;
    expect(seen).toMatchObject({ up: true, keyDirGone: true, stateDir: null, raw: null, seller: 'meter' });
    expect(String(seen.socket).startsWith(parent)).toBe(true);
    expect(r.stderr).toMatch(/keyd ready; key files removed/);
    expect(r.stdout + r.stderr).not.toContain(keyFile);
    expect(await readdir(parent)).toEqual([]);
  });
});
