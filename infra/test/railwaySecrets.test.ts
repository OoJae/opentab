import { spawn } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { afterSetMessage, apply, describe as describePrepared, prepare, type RailwayRunner, setArgs } from '../../scripts/deploy/railway-secrets.js';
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
    expect(optional).toEqual({ secrets: [], manual: ['indexer.REVIEW_WEBHOOK_URL (optional)'], problems: [], optedOut: ['indexer.SECRET_FILE__ANCHOR_KEY_FILE'] });
  });

  it("never sets an opt-in secret unless it is named: the indexer's daily anchor from ANCHOR_INDEX", async () => {
    // The indexer sends a RegisterData transaction a day once it has an anchor key, so its key is
    // set only on request, even though ANCHOR_INDEX.export exists on the operator's machine.
    const keys = await fakeKeys();
    const plain = await prepare(indexer, keys);
    expect(plain.secrets).toEqual([]);
    expect(plain.optedOut).toEqual(['indexer.SECRET_FILE__ANCHOR_KEY_FILE']);
    expect(describePrepared(plain)).toMatch(/indexer\.SECRET_FILE__ANCHOR_KEY_FILE: opt-in, not set \(--opt-in indexer\.SECRET_FILE__ANCHOR_KEY_FILE\)/);
    const opted = await prepare(indexer, keys, new Set(['indexer.SECRET_FILE__ANCHOR_KEY_FILE']));
    expect(opted.secrets.map((x) => `${x.service}.${x.name}`)).toEqual(['indexer.SECRET_FILE__ANCHOR_KEY_FILE']);
    expect(opted.secrets[0]?.file).toMatch(/ANCHOR_INDEX\.export$/);
    expect(opted.optedOut).toEqual([]);
  });

  it('gives the Bureau its own DRP-1 anchor account, not the ANCHOR account cvs sends from', async () => {
    const p = await prepare(SERVICES.filter((s) => s.name === 'bureau'), await fakeKeys());
    const drp = p.secrets.find((x) => x.name === 'SECRET_FILE__DRP_ANCHOR_KEY_FILE');
    expect(drp?.file).toMatch(/ANCHOR_DRP\.export$/);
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

describe('the message after setting variables', () => {
  it('says the variables are already set (CLI 5.54.x applies --skip-deploys at once) and each service needs a redeploy', () => {
    const text = afterSetMessage(['verifier', 'scout']);
    expect(text).not.toMatch(/staged|dashboard/i);
    expect(text).toMatch(/already set/);
    expect(text).toContain('railway redeploy --service verifier --yes');
    expect(text).toContain('railway redeploy --service scout --yes');
  });
});

/** A stand-in `railway` binary that records its arguments (never stdin, where the values are) and exits 0. */
async function fakeRailway(): Promise<{ bin: string; log: string }> {
  const root = await mkdtemp(path.join(tmpdir(), 'otrw-'));
  dirs.push(root);
  const bin = path.join(root, 'railway');
  const log = path.join(root, 'args.log');
  await writeFile(bin, `#!/bin/sh\ncat > /dev/null\necho "$@" >> '${log}'\nexit 0\n`, { mode: 0o755 });
  return { bin, log };
}

describe('the script', () => {
  it('sets one service with a stand-in railway CLI and ends with the redeploy it needs', async () => {
    const { keysDir, keydDir } = await fakeKeys();
    const { bin, log } = await fakeRailway();
    const out = await new Promise<{ code: number | null; stdout: string }>((resolve) => {
      const c = spawn(process.execPath, ['--import', 'tsx', path.join(ROOT, 'scripts/deploy/railway-secrets.ts'), '--execute', '--service', 'bureau', '--keys-dir', keysDir, '--keyd-dir', keydDir], {
        cwd: ROOT,
        env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', RAILWAY_BIN: bin },
        stdio: ['ignore', 'pipe', 'inherit'],
      });
      let stdout = '';
      c.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
      c.on('exit', (code) => resolve({ code, stdout }));
    });
    expect(out.code).toBe(0);
    expect(out.stdout).toContain('set    bureau.SECRET_FILE__DRP_ANCHOR_KEY_FILE');
    expect(out.stdout).not.toMatch(/staged/i);
    expect(out.stdout).toContain('railway redeploy --service bureau --yes');
    const args = await readFile(log, 'utf8');
    expect(args).toContain('variable set SECRET_FILE__DRP_ANCHOR_KEY_FILE --stdin --service bureau --environment production --skip-deploys');
    expect(args).not.toContain('TEST-ONLY');
  });
});

describe('the script with an opt-in secret', () => {
  /** Runs the script for the indexer with a stand-in railway CLI; returns its output and the CLI's arguments. */
  async function setIndexer(extra: readonly string[]): Promise<{ code: number | null; stdout: string; stderr: string; args: string }> {
    const { keysDir, keydDir } = await fakeKeys();
    const { bin, log } = await fakeRailway();
    const out = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
      const c = spawn(
        process.execPath,
        ['--import', 'tsx', path.join(ROOT, 'scripts/deploy/railway-secrets.ts'), '--execute', '--service', 'indexer', '--keys-dir', keysDir, '--keyd-dir', keydDir, ...extra],
        { cwd: ROOT, env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', RAILWAY_BIN: bin }, stdio: ['ignore', 'pipe', 'pipe'] },
      );
      let stdout = '';
      let stderr = '';
      c.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
      c.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
      c.on('exit', (code) => resolve({ code, stdout, stderr }));
    });
    return { ...out, args: await readFile(log, 'utf8').catch(() => '') };
  }

  it('sets the indexer’s anchor key only when --opt-in names it', async () => {
    const plain = await setIndexer([]);
    expect(plain.code, plain.stderr).toBe(0);
    expect(plain.stdout).toContain('opt-in indexer.SECRET_FILE__ANCHOR_KEY_FILE: not set');
    expect(plain.args).not.toContain('SECRET_FILE__ANCHOR_KEY_FILE');
    const opted = await setIndexer(['--opt-in', 'indexer.SECRET_FILE__ANCHOR_KEY_FILE']);
    expect(opted.code, opted.stderr).toBe(0);
    expect(opted.stdout).toContain('railway redeploy --service indexer --yes');
    expect(opted.args).toContain('variable set SECRET_FILE__ANCHOR_KEY_FILE --stdin --service indexer --environment production --skip-deploys');
    expect(opted.args).not.toContain('TEST-ONLY');
  });

  it('refuses an --opt-in that names no opt-in secret, and sets nothing', async () => {
    const out = await setIndexer(['--opt-in', 'indexer.SECRET_FILE__RELAY_KEY_FILE']);
    expect(out.code).toBe(2);
    expect(out.stderr).toMatch(/^--opt-in indexer\.SECRET_FILE__RELAY_KEY_FILE: not an opt-in secret; known: indexer\.SECRET_FILE__ANCHOR_KEY_FILE/);
    expect(out.args).toBe('');
  });
});

describe('the script without --execute, and --execute in production without --service (OPS-26)', () => {
  async function runScript(args: readonly string[]): Promise<{ code: number | null; stdout: string; stderr: string; args: string }> {
    const { keysDir, keydDir } = await fakeKeys();
    const { bin, log } = await fakeRailway();
    const out = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
      const c = spawn(process.execPath, ['--import', 'tsx', path.join(ROOT, 'scripts/deploy/railway-secrets.ts'), '--keys-dir', keysDir, '--keyd-dir', keydDir, ...args], {
        cwd: ROOT,
        env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', RAILWAY_BIN: bin },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      c.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
      c.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
      c.on('exit', (code) => resolve({ code, stdout, stderr }));
    });
    return { ...out, args: await readFile(log, 'utf8').catch(() => '') };
  }

  it('is a dry run unless --execute is given: nothing is set', async () => {
    const out = await runScript(['--service', 'bureau']);
    expect(out.code).toBe(0);
    expect(out.stdout).toMatch(/dry run: nothing was set/);
    expect(out.args).toBe('');
  });

  it('refuses --execute in production without --service, and sets nothing', async () => {
    const out = await runScript(['--execute']);
    expect(out.code).toBe(2);
    expect(out.stderr).toMatch(/^--execute in production sets only the services named with --service; known: facilitator, /);
    expect(out.args).toBe('');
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
    expect(out.stdout).toMatch(/dry run: nothing was set/);
    expect(out.stdout).toMatch(/tab-gate-notary\.KEYD_KEY__NOTARY: \d+ bytes/);
    expect(out.stdout).not.toContain('TEST-ONLY');
  });
});
