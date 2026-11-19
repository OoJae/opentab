import { spawn } from 'node:child_process';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { apply, describe as describePrepared, prepare, type RailwayRunner, setArgs } from '../../scripts/deploy/railway-secrets.js';
import { SERVICES } from '../railway/topology.js';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

/** A fake key layout with TEST-ONLY contents (no real key anywhere). */
async function fakeKeys(opts: { readonly mode?: number; readonly keydName?: (name: string) => string } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'otsec-'));
  dirs.push(root);
  const keysDir = path.join(root, 'opentab-keys');
  const keydDir = path.join(root, 'keyd');
  await mkdir(path.join(keysDir, 'verifier'), { recursive: true, mode: 0o700 });
  await mkdir(keydDir, { mode: 0o700 });
  for (const s of SERVICES) {
    for (const v of s.secrets) {
      if (v.source.kind === 'keys-file') {
        const file = path.join(keysDir, v.source.path);
        await writeFile(file, `TEST-ONLY contents of ${v.source.path}`, { mode: opts.mode ?? 0o600 });
        await chmod(file, opts.mode ?? 0o600);
      } else if (v.source.kind === 'keyd-key') {
        const name = opts.keydName?.(v.source.name) ?? v.source.name;
        await writeFile(path.join(keydDir, `${v.source.name}.key.json`), JSON.stringify({ format: 'opentab-keyd-key/v1', name, role: 'seller', seed: 'TEST-ONLY' }), { mode: 0o600 });
      }
    }
  }
  return { keysDir, keydDir };
}

const facilitator = SERVICES.filter((s) => s.name === 'facilitator');
const indexer = SERVICES.filter((s) => s.name === 'indexer');

describe('prepare', () => {
  it('reads every secret of every service, base64-encoded, and lists the manual ones', async () => {
    const p = await prepare(SERVICES, await fakeKeys());
    expect(p.problems).toEqual([]);
    const names = p.secrets.map((s) => `${s.service}.${s.name}`);
    expect(names).toContain('facilitator.SECRET_FILE__SPONSOR_KEY_FILE');
    expect(names).toContain('tab-gate-meter.KEYD_KEY__METER');
    expect(names).toContain('cvs.SECRET_FILE__CREDENTIAL_VERIFICATION_SERVICE_ACCOUNT');
    const sponsor = p.secrets.find((s) => s.name === 'SECRET_FILE__SPONSOR_KEY_FILE');
    expect(Buffer.from(sponsor?.value ?? '', 'base64').toString()).toBe('TEST-ONLY contents of SPONSOR.export');
    expect(p.manual).toContain('meter.ANTHROPIC_API_KEY (optional)');
    expect(p.manual.some((m) => m.startsWith('scout.ANTHROPIC_API_KEY'))).toBe(true);
  });

  it('refuses group- or world-readable files and keyd keys with another name', async () => {
    expect((await prepare(facilitator, await fakeKeys({ mode: 0o644 }))).problems[0]).toMatch(/mode 644/);
    const wrong = await prepare(SERVICES.filter((s) => s.name === 'scout'), await fakeKeys({ keydName: () => 'other' }));
    expect(wrong.problems).toEqual([expect.stringMatching(/scout\.KEYD_KEY__SCOUT: .*not the keyd key named scout/)]);
  });

  it('reports a missing required file, and skips a missing optional one', async () => {
    const empty = await mkdtemp(path.join(tmpdir(), 'otsec-'));
    dirs.push(empty);
    const none = { keysDir: empty, keydDir: empty };
    expect((await prepare(facilitator, none)).problems).toEqual([
      expect.stringMatching(/facilitator\.SECRET_FILE__SPONSOR_KEY_FILE: .*: missing/),
      expect.stringMatching(/facilitator\.SECRET_FILE__RELAY_KEY_FILE: .*: missing/),
    ]);
    const optional = await prepare(indexer, none);
    expect(optional).toEqual({ secrets: [], manual: [], problems: [] });
  });

  it('describes names and sizes only, never a value', async () => {
    const p = await prepare(SERVICES, await fakeKeys());
    const text = describePrepared(p);
    expect(text).toMatch(/facilitator\.SECRET_FILE__SPONSOR_KEY_FILE: 36 bytes from .*SPONSOR\.export \(48 base64 characters\)/);
    expect(text).not.toContain('TEST-ONLY');
    for (const s of p.secrets) expect(text).not.toContain(s.value);
  });
});

describe('apply', () => {
  it('passes each value on stdin and only names in the arguments', async () => {
    const p = await prepare(SERVICES, await fakeKeys());
    const calls: { args: readonly string[]; stdin: string }[] = [];
    const runner: RailwayRunner = async (args, stdin) => {
      calls.push({ args, stdin });
      return args.includes('KEYD_KEY__LAPSE1') ? 1 : 0;
    };
    const lines: string[] = [];
    const failed = await apply(p.secrets, 'production', runner, (l) => void lines.push(l));
    expect(failed).toEqual(['lapse.KEYD_KEY__LAPSE1']);
    expect(lines).toContain('FAILED lapse.KEYD_KEY__LAPSE1\n');
    for (const s of p.secrets) expect(lines.join('')).not.toContain(s.value);
    expect(calls).toHaveLength(p.secrets.length);
    for (const [i, c] of calls.entries()) {
      const s = p.secrets[i];
      expect(c.args).toEqual(setArgs({ service: s?.service ?? '', name: s?.name ?? '' }, 'production'));
      expect(c.args).toEqual(['variable', 'set', s?.name, '--stdin', '--service', s?.service, '--environment', 'production', '--skip-deploys']);
      expect(c.stdin).toBe(s?.value);
      expect(c.args.join(' ')).not.toContain(s?.value ?? '');
    }
  });
});

describe('the script in --dry-run', () => {
  it('prints names and sizes from a fake key directory and sets nothing', async () => {
    const { keysDir, keydDir } = await fakeKeys();
    const out = await new Promise<{ code: number | null; stdout: string }>((resolve) => {
      const c = spawn(process.execPath, ['--import', 'tsx', path.join(ROOT, 'scripts/deploy/railway-secrets.ts'), '--dry-run', '--keys-dir', keysDir, '--keyd-dir', keydDir], {
        cwd: ROOT,
        env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', RAILWAY_BIN: '/nonexistent/railway' },
        stdio: ['ignore', 'pipe', 'inherit'],
      });
      let stdout = '';
      c.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
      c.on('exit', (code) => resolve({ code, stdout }));
    });
    expect(out.code).toBe(0);
    expect(out.stdout).toMatch(/dry run: nothing was set\./);
    expect(out.stdout).toMatch(/tab-gate-notary\.KEYD_KEY__NOTARY: \d+ bytes/);
    expect(out.stdout).not.toContain('TEST-ONLY');
  });
});
