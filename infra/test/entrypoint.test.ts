import { execFileSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { commitFor, decodeBase64, EntrypointError, handedOverDir, isMountPoint, keydEnv, keydMode, materialize, onTmpfs, planSecrets, prepareVolume, runIds } from '../entrypoint.mjs';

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

/** A fresh TEST-ONLY keyd seller key file (keyd keygen into a temporary directory), base64-encoded. */
async function sellerKeyFile(name: string): Promise<string> {
  const keys = await tempDir();
  const keygen = await new Promise<number | null>((resolve) => {
    const c = spawn(process.execPath, [path.join(ROOT, 'packages/keyd/bin/opentab-keyd.mjs'), 'keygen', '--role', 'seller', '--name', name, '--key-dir', keys], { stdio: 'ignore' });
    c.on('exit', resolve);
  });
  expect(keygen).toBe(0);
  return (await readFile(path.join(keys, `${name}.key.json`))).toString('base64');
}

/**
 * The environment a process was started with, as the kernel shows it to other processes of the same
 * user: /proc/<pid>/environ on Linux, `ps eww` on macOS. Null elsewhere.
 */
function environOf(pid: number): string | null {
  if (process.platform === 'linux') return execFileSync('cat', [`/proc/${pid}/environ`]).toString('utf8').split('\0').join('\n');
  if (process.platform === 'darwin') return execFileSync('ps', ['eww', '-p', String(pid)]).toString('utf8');
  return null;
}

/** Whether this test process is root (the keyd uid split then applies). */
const IS_ROOT = typeof process.getuid === 'function' && process.getuid() === 0;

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
    ["the entrypoint's own settings", { SECRET_FILE__OPENTAB_SECRETS_DIR: b64('x') }],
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

describe('runIds and keydMode', () => {
  it('runs everything as the current user when not root', () => {
    expect(runIds({}, false)).toBeNull();
  });

  it('as root, runs the service as node (1000) and keyd as its own user (1001)', () => {
    expect(runIds({}, true)).toEqual({ service: { uid: 1000, gid: 1000 }, keyd: { uid: 1001, gid: 1001 } });
    expect(runIds({ OPENTAB_RUN_UID: '2000', OPENTAB_RUN_GID: '2000', OPENTAB_KEYD_UID: '2001', OPENTAB_KEYD_GID: '2002' }, true)).toEqual({
      service: { uid: 2000, gid: 2000 },
      keyd: { uid: 2001, gid: 2002 },
    });
  });

  it.each([
    ['keyd as the service user', { OPENTAB_KEYD_UID: '1000' }],
    ['keyd in the service group', { OPENTAB_KEYD_GID: '1000' }],
    ['root', { OPENTAB_RUN_UID: '0' }],
    ['not a number', { OPENTAB_KEYD_UID: 'keyd' }],
  ])('refuses %s', (_n, env) => {
    expect(() => runIds(env, true)).toThrow(EntrypointError);
  });

  it('lets keyd start only with its own uid, or with the explicit local-test override', () => {
    const ids = runIds({}, true);
    expect(keydMode(ids, {})).toBe('separate');
    expect(() => keydMode(null, {})).toThrow(/root/);
    expect(() => keydMode(null, { OPENTAB_KEYD_SHARED_UID: 'yes' })).toThrow(/root/);
    expect(keydMode(null, { OPENTAB_KEYD_SHARED_UID: '1' })).toBe('shared');
  });
});

describe('prepareVolume (root: keyd\'s lane state)', () => {
  // keyd's lane state decides which voucher sequence numbers keyd still signs. A KEYD_STATE_DIR that
  // already exists but that keyd did not make (a link the service planted, or a directory of the
  // service's own with lane state it wrote, e.g. at a new KEYD_STATE_DIR name or from an older
  // layout where the service owned the volume) must not be adopted and handed to keyd.
  const me = typeof process.getuid === 'function' ? process.getuid() : 1000;
  const ids = { service: { uid: me, gid: 4242 }, keyd: { uid: me + 1, gid: 4243 } };

  it('refuses a KEYD_STATE_DIR that is a link', async () => {
    const volume = await tempDir();
    const elsewhere = await tempDir();
    const state = path.join(volume, 'keyd-state');
    await symlink(elsewhere, state);
    expect(() => prepareVolume({ KEYD_STATE_DIR: state }, ids, true)).toThrow(/KEYD_STATE_DIR already exists and is not keyd/);
  });

  it('refuses to start keyd when the volume is not mounted (COR-12), and only then', async () => {
    const volume = await tempDir();
    const state = path.join(volume, 'keyd-state');
    const unmounted = `overlay / overlay rw 0 0\ntmpfs /dev/shm tmpfs rw 0 0\n`;
    expect(() => prepareVolume({ OPENTAB_VOLUME: volume, KEYD_STATE_DIR: state }, ids, true, unmounted)).toThrow(/not a mounted volume/);
    // Without keyd the service starts: nothing signs from the missing state.
    expect(() => prepareVolume({ OPENTAB_VOLUME: path.join(volume, 'absent') }, ids, false, unmounted)).not.toThrow();
  });

  it('isMountPoint: the directory itself, not one inside a mount', () => {
    const mounts = 'overlay / overlay rw 0 0\n/dev/vdb /data ext4 rw 0 0\n/dev/vdc /my\\040vol ext4 rw 0 0\n';
    expect(isMountPoint('/data', mounts)).toBe(true);
    expect(isMountPoint('/data/', mounts)).toBe(true);
    expect(isMountPoint('/my vol', mounts)).toBe(true);
    expect(isMountPoint('/data/keyd-state', mounts)).toBe(false);
    expect(isMountPoint('/srv', mounts)).toBe(false);
  });

  it('refuses a KEYD_STATE_DIR directory that belongs to another user than keyd (or root)', async () => {
    const volume = await tempDir();
    const state = path.join(volume, 'keyd-state');
    await mkdir(state);
    expect(() => prepareVolume({ KEYD_STATE_DIR: state }, ids, true)).toThrow(/KEYD_STATE_DIR already exists and is not keyd/);
  });
});

describe('handedOverDir', () => {
  it('accepts only a directory named like its own, directly in the secrets parent', async () => {
    const parent = await tempDir();
    const dir = path.join(parent, 'opentab-Ab12Cd');
    await mkdir(dir);
    expect(handedOverDir({}, parent, false)).toBeNull();
    expect(handedOverDir({ OPENTAB_SECRETS_DIR: dir }, parent, false)).toBe(dir);
    await symlink(dir, path.join(parent, 'opentab-Link00'));
    await mkdir(path.join(parent, 'other'));
    await mkdir(path.join(dir, 'opentab-Nested'));
    for (const bad of [path.join(parent, 'opentab-Link00'), path.join(parent, 'other'), path.join(parent, 'opentab-Gone00'), path.join(dir, 'opentab-Nested'), 'opentab-Ab12Cd', '/']) {
      expect(() => handedOverDir({ OPENTAB_SECRETS_DIR: bad }, parent, false), bad).toThrow(EntrypointError);
    }
    // As root it must also be root's (the first run made it as root); this one is the test user's.
    if (!IS_ROOT) expect(() => handedOverDir({ OPENTAB_SECRETS_DIR: dir }, parent, true)).toThrow(EntrypointError);
  });
});

// Each test starts the entrypoint (and keyd) as processes: under a parallel test run that takes
// longer than vitest's 5 s default, so the suite waits up to 30 s (a test that sets its own waits longer).
describe('the entrypoint process', { timeout: 30_000 }, () => {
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

  it('fails closed when a secret variable comes with OPENTAB_SECRETS_DIR already set', async () => {
    const parent = await tempDir();
    const r = await run(probe('1'), { OPENTAB_SECRETS_PARENT: parent, OPENTAB_SECRETS_ALLOW_DISK: '1', OPENTAB_SECRETS_DIR: path.join(parent, 'opentab-Ab12Cd'), SECRET_FILE__X_FILE: b64('secret value') });
    expect(r.code).toBe(1);
    expect(r.stdout).toBe('');
    expect(r.stderr).toMatch(/OPENTAB_SECRETS_DIR is set only by the entrypoint itself/);
    expect(await readdir(parent)).toEqual([]);
  });

  it('gives the service the commit its image was built from, else the one git archive wrote into infra/commit.txt', async () => {
    const dir = await tempDir();
    const file = path.join(dir, 'commit.txt');
    const SHA = 'c0ffee'.repeat(7).slice(0, 40);
    // A checkout's file names no commit (git substitutes it only in an archive).
    expect(await readFile(path.join(ROOT, 'infra', 'commit.txt'), 'utf8')).toBe('$Format:%H$\n');
    expect(await readFile(path.join(ROOT, 'infra', '.gitattributes'), 'utf8')).toMatch(/^commit\.txt export-subst$/m);
    expect(commitFor({}, path.join(ROOT, 'infra', 'commit.txt'))).toBeNull();
    await writeFile(file, `${SHA}\n`);
    expect(commitFor({}, file)).toBe(SHA);
    expect(commitFor({ OPENTAB_COMMIT: '' }, file)).toBe(SHA);
    expect(commitFor({ OPENTAB_COMMIT: 'abc1234' }, file)).toBe('abc1234');
    expect(commitFor({}, path.join(dir, 'missing'))).toBeNull();
    const r = await run(probe('{ commit: process.env.OPENTAB_COMMIT ?? null, file: process.env.OPENTAB_COMMIT_FILE ?? null }'), { OPENTAB_COMMIT: '', OPENTAB_COMMIT_FILE: file });
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({ commit: SHA, file: null });
  });

  it("exits with the service's status", async () => {
    expect((await run(['node', '-e', 'process.exit(3)'], {})).code).toBe(3);
    expect((await run(['/nonexistent/command'], {})).code).toBe(127);
    expect((await run([], {})).code).toBe(1);
  });

  it('on SIGTERM stops the service first and keeps keyd serving it until it has exited, then exits with its status', async () => {
    // A normal stop (Railway redeploy, `docker stop` signal PID 1 only): the service takes a moment
    // to finish the calls in flight, and a seller's tab-gate signs their receipts through keyd. So
    // keyd must still answer on its socket during the service's shutdown, and stop only after it.
    const keyFile = await sellerKeyFile('meter');
    const parent = await tempDir();
    const state = await tempDir();
    const marker = path.join(state, 'service-shut-down-cleanly');
    // On SIGTERM, 1.5 s later (a slow last request), the service dials keyd and records the outcome.
    const service = [
      'node',
      '-e',
      "process.on('SIGTERM', () => setTimeout(() => { const s = require('net').connect(process.env.KEYD_SOCKET); const done = (what) => { require('fs').writeFileSync(process.env.MARKER, what); s.destroy(); process.exit(0); }; s.on('connect', () => done('keyd reachable')); s.on('error', (e) => done(`keyd unreachable: ${e.code}`)); }, 1500)); setInterval(() => {}, 1000); process.stdout.write('ready\\n');",
    ];
    const child = spawn(process.execPath, [ENTRYPOINT, ...service], {
      env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', OPENTAB_SECRETS_PARENT: parent, OPENTAB_SECRETS_ALLOW_DISK: '1', OPENTAB_KEYD_SHARED_UID: '1', KEYD_KEY__METER: keyFile, KEYD_STATE_DIR: path.join(state, 'keyd-state'), BUREAU: '<13064,0>', MARKER: marker },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
    const exited = new Promise<{ code: number | null; markerAtExit: boolean }>((resolve) => {
      child.on('exit', (code) => resolve({ code, markerAtExit: existsSync(marker) }));
    });
    await new Promise<void>((resolve) => child.stdout.on('data', (d: Buffer) => d.toString().includes('ready') && resolve()));
    child.kill('SIGTERM');
    const timer = setTimeout(() => child.kill('SIGKILL'), 20_000);
    const { code, markerAtExit } = await exited;
    clearTimeout(timer);
    expect(markerAtExit).toBe(true);
    expect(await readFile(marker, 'utf8')).toBe('keyd reachable');
    expect(code).toBe(0);
    expect(stderr).not.toMatch(/"level":"error"/);
    expect(await readdir(parent)).toEqual([]);
  }, 30_000);

  it('treats keyd exiting on its own as a failure: exits 1 and removes the secrets', async () => {
    const keyFile = await sellerKeyFile('meter');
    const parent = await tempDir();
    const state = await tempDir();
    const r = await run(probe('1'), { OPENTAB_SECRETS_PARENT: parent, OPENTAB_SECRETS_ALLOW_DISK: '1', OPENTAB_KEYD_SHARED_UID: '1', KEYD_KEY__METER: keyFile, KEYD_STATE_DIR: path.join(state, 'keyd-state'), BUREAU: 'not-a-contract' });
    expect(r.code).toBe(1);
    expect(r.stdout).toBe('');
    expect(r.stderr).toMatch(/"level":"error"/);
    expect(await readdir(parent)).toEqual([]);
  });

  it('starts keyd beside the service on a private socket and deletes the key files once it is up', async () => {
    const keyFile = await sellerKeyFile('meter');
    const parent = await tempDir();
    const state = await tempDir();
    const r = await run(
      probe(
        "{ socket: process.env.KEYD_SOCKET, up: require('fs').existsSync(process.env.KEYD_SOCKET), keyDirGone: !require('fs').existsSync(require('path').join(require('path').dirname(require('path').dirname(process.env.KEYD_SOCKET)), 'keyd')), stateDir: process.env.KEYD_STATE_DIR ?? null, raw: process.env.KEYD_KEY__METER ?? null, seller: process.env.KEYD_SELLER_KEY }",
      ),
      {
        OPENTAB_SECRETS_PARENT: parent,
        OPENTAB_SECRETS_ALLOW_DISK: '1',
        OPENTAB_KEYD_SHARED_UID: '1',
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

  it.skipIf(IS_ROOT)('refuses to start keyd when it is not root: keyd and the service would share a uid', async () => {
    const keyFile = await sellerKeyFile('meter');
    const parent = await tempDir();
    const state = await tempDir();
    const r = await run(probe('1'), { OPENTAB_SECRETS_PARENT: parent, OPENTAB_SECRETS_ALLOW_DISK: '1', KEYD_KEY__METER: keyFile, KEYD_STATE_DIR: path.join(state, 'keyd-state'), BUREAU: '<13064,0>' });
    expect(r.code).toBe(1);
    expect(r.stdout).toBe('');
    expect(r.stderr).toMatch(/keyd runs only when the entrypoint starts as root/);
    expect(r.stdout + r.stderr).not.toContain(keyFile);
    expect(await readdir(parent)).toEqual([]);
    expect(existsSync(path.join(state, 'keyd-state'))).toBe(false);
  });

  it('keeps no secret variable in its own environment while the service runs (it re-executes itself without them)', async ({ skip }) => {
    if (environOf(process.pid) === null) skip('no way to read another process environment on this platform');
    const keyFile = await sellerKeyFile('meter');
    const parent = await tempDir();
    const state = await tempDir();
    const secret = b64('secret value');
    const service = ['node', '-e', "process.on('SIGTERM', () => process.exit(0)); setInterval(() => {}, 1000); process.stdout.write('ready\\n');"];
    const child = spawn(process.execPath, [ENTRYPOINT, ...service], {
      env: {
        PATH: process.env.PATH ?? '',
        HOME: process.env.HOME ?? '',
        OPENTAB_PROBE_MARKER: 'visible-marker',
        OPENTAB_SECRETS_PARENT: parent,
        OPENTAB_SECRETS_ALLOW_DISK: '1',
        OPENTAB_KEYD_SHARED_UID: '1',
        SECRET_FILE__X_FILE: secret,
        KEYD_KEY__METER: keyFile,
        KEYD_STATE_DIR: path.join(state, 'keyd-state'),
        BUREAU: '<13064,0>',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
    const exited = new Promise<number | null>((resolve) => child.on('exit', resolve));
    const timer = setTimeout(() => child.kill('SIGKILL'), 30_000);
    await new Promise<void>((resolve) => child.stdout.on('data', (d: Buffer) => d.toString().includes('ready') && resolve()));
    if (child.pid === undefined) throw new Error('no pid');
    const environ = environOf(child.pid) ?? '';
    child.kill('SIGTERM');
    const code = await exited;
    clearTimeout(timer);
    // The reading works (a plain variable is visible) and finds no secret variable or value.
    expect(environ).toContain('OPENTAB_PROBE_MARKER=visible-marker');
    expect(environ).not.toContain('SECRET_FILE__');
    expect(environ).not.toContain('KEYD_KEY__');
    expect(environ).not.toContain(secret);
    expect(environ).not.toContain(keyFile.slice(0, 64));
    expect(code).toBe(0);
    expect(stderr).not.toMatch(/"level":"error"/);
    expect(await readdir(parent)).toEqual([]);
  }, 40_000);
});
