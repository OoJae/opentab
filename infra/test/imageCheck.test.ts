/**
 * infra/image-check.mjs, which images.yml runs as the service of each built image: its reading of
 * /proc and `ps`, its refusals, and a whole run through the entrypoint with a TEST-ONLY keyd key on
 * this machine (as the current user: the image run checks keyd's own uid 1001 as root).
 */
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { keydUids, keydUidsFromPs } from '../image-check.mjs';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const CHECK = path.join(ROOT, 'infra', 'image-check.mjs');
const ENTRYPOINT = path.join(ROOT, 'infra', 'entrypoint.mjs');
const UID = typeof process.getuid === 'function' ? process.getuid() : -1;
const IS_ROOT = UID === 0;
const COMMIT = 'c0ffee'.repeat(6) + 'c0ff';

const dirs: string[] = [];
async function tempDir(): Promise<string> {
  const d = await mkdtemp(path.join(tmpdir(), 'otimg-'));
  dirs.push(d);
  return d;
}
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

function run(args: readonly string[], env: Record<string, string>, timeoutMs = 45_000): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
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

describe('image-check.mjs', () => {
  it("finds keyd's uid among the entrypoint's children in /proc, and in ps output", async () => {
    const proc = await tempDir();
    const pid = async (n: number, argv: readonly string[], uid: number, ppid: number) => {
      await mkdir(path.join(proc, String(n)));
      await writeFile(path.join(proc, String(n), 'cmdline'), `${argv.join('\0')}\0`);
      await writeFile(path.join(proc, String(n), 'status'), `Name:\tnode\nPPid:\t${ppid}\nUid:\t${uid}\t${uid}\t${uid}\t${uid}\n`);
    };
    await pid(1, ['node', '/repo/infra/entrypoint.mjs', 'tsx', 'src/main.ts'], 0, 0);
    await pid(7, ['/usr/local/bin/node', '/repo/packages/keyd/bin/opentab-keyd.mjs', 'serve'], 1001, 1);
    await pid(8, ['node', '/repo/infra/image-check.mjs', '--commit', COMMIT], 1000, 1);
    // Another keyd, not this entrypoint's, and a process merely named like one.
    await pid(9, ['node', '/elsewhere/opentab-keyd.mjs', 'serve'], 1000, 42);
    await pid(10, ['node', '/repo/packages/keyd/bin/opentab-keyd.mjs', 'status'], 1000, 1);
    await mkdir(path.join(proc, 'self'));
    expect(keydUids(proc, 1)).toEqual([1001]);
    expect(keydUids(proc, 42)).toEqual([1000]);
    const ps = ['  UID  PPID COMMAND', '    0     0 node /repo/infra/entrypoint.mjs tsx src/main.ts', ' 1001     1 /usr/local/bin/node /repo/packages/keyd/bin/opentab-keyd.mjs serve', ' 1000     1 node /repo/infra/image-check.mjs'].join('\n');
    expect(keydUidsFromPs(ps, 1)).toEqual([1001]);
    expect(keydUidsFromPs(ps, 2)).toEqual([]);
  });

  it('passes for the right user and commit, and names each check that fails', async () => {
    const ok = await run([CHECK, '--commit', COMMIT, '--uid', String(UID)], { OPENTAB_COMMIT: COMMIT });
    expect([ok.code, ok.stdout.trim()]).toEqual([0, `image check: ok (service uid ${UID}, commit ${COMMIT})`]);
    const wrong = await run([CHECK, '--commit', COMMIT, '--uid', String(UID + 1)], { OPENTAB_COMMIT: 'unknown' });
    expect(wrong.code).toBe(1);
    expect(wrong.stderr).toContain(`image check: the service runs as uid ${UID}, not ${UID + 1}`);
    expect(wrong.stderr).toContain(`image check: the service sees OPENTAB_COMMIT="unknown", not ${COMMIT}`);
    // Asked to check keyd without one: no socket.
    const noKeyd = await run([CHECK, '--commit', COMMIT, '--uid', String(UID), '--keyd-uid', String(UID)], { OPENTAB_COMMIT: COMMIT });
    expect([noKeyd.code, noKeyd.stderr.trim()]).toEqual([1, 'image check: the service got no KEYD_SOCKET: keyd did not start']);
    expect((await run([CHECK, '--uid', '1000'], {})).code).toBe(2);
  });

  // As images.yml runs it, but as this (non-root) user: keyd then shares the uid (the local-test
  // override), so the run checks keyd's process and socket, not the uid split.
  it.skipIf(IS_ROOT)('runs as the service of the entrypoint with a TEST-ONLY keyd key: keyd found, its socket answers', async () => {
    const keys = await tempDir();
    const keygen = await run([path.join(ROOT, 'packages/keyd/bin/opentab-keyd.mjs'), 'keygen', '--role', 'seller', '--name', 'image-check', '--key-dir', keys], {});
    expect(keygen.code).toBe(0);
    const key = (await readFile(path.join(keys, 'image-check.key.json'))).toString('base64');
    const state = path.join(await tempDir(), 'keyd-state');
    const r = await run([ENTRYPOINT, 'node', CHECK, '--commit', COMMIT, '--uid', String(UID), '--keyd-uid', String(UID), '--keyd-state', state], {
      KEYD_KEY__IMAGE_CHECK: key,
      KEYD_BUREAU: '<13064,0>',
      KEYD_STATE_DIR: state,
      KEYD_INIT: '1',
      OPENTAB_COMMIT: COMMIT,
      OPENTAB_KEYD_SHARED_UID: '1',
      // This machine's temporary directory may not be a tmpfs (/dev/shm is, in an image).
      OPENTAB_SECRETS_PARENT: await tempDir(),
      OPENTAB_SECRETS_ALLOW_DISK: '1',
    });
    expect(r.stderr).not.toMatch(/image check: /);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain(`image check: ok (service uid ${UID}, keyd uid ${UID}, commit ${COMMIT})`);
  }, 60_000);
});
