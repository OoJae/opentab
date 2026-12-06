/**
 * scripts/ops/railway-drift.ts: the names-only comparison of Railway's variables with
 * infra/railway/services.json, and a run against a stand-in `railway` binary that prints TEST-ONLY
 * values (none of which may reach the output). No real Railway command runs here.
 */
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { declaredNames, driftLines, namesFile, railwayProvided, serviceNotFound, variableDrift } from '../../scripts/ops/railway-drift.js';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const SCRIPT = path.join(ROOT, 'scripts', 'ops', 'railway-drift.ts');
const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});
const temp = async (): Promise<string> => {
  const d = await mkdtemp(path.join(tmpdir(), 'railway-drift-'));
  dirs.push(d);
  return d;
};
const declared = async () => declaredNames(await readFile(path.join(ROOT, 'infra', 'railway', 'services.json'), 'utf8'));

/** Scout's variable names on Railway on 29 Nov 2026 that were set by hand (names only). */
const SCOUT_LIVE_BY_HAND = [
  'ANCHOR_REPORTS',
  'MAX_AGENTS',
  'MAX_PAID_CALLS',
  'PLANNER_MAX_TURNS',
  'RUN_EVERY_MS',
  'TAB_CYCLE_MS',
  'TAB_LIMIT_MICROCCD',
  'SETTLE_EVERY_MS',
  'RUN_ON_START',
  'HANDSHAKE_BINDING',
  'OUTPUT_DIR',
  'KEYD_STATE_DIR',
  'LINE_ID',
  'SELLERS',
];

/** The names set by hand on Lapse-1's and Lapse-3's services on 28 Nov 2026 (names only). */
const LAPSE_LIVE_BY_HAND = ['DRILL_ID', 'SWITCH_AFTER_CALLS', 'TAB_LIMIT_MICROCCD'];
const LAPSE3_LIVE_BY_HAND = ['TAB_LIMIT_MICROCCD'];

function runScript(args: readonly string[], env: Record<string, string> = {}): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const c = spawn(process.execPath, ['--import', 'tsx', SCRIPT, ...args], { cwd: ROOT, env: { PATH: process.env.PATH ?? '', HOME: '/nonexistent', ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    c.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
    c.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
    c.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

describe('railway-drift.ts', () => {
  it("declares every variable production Scout was given by hand, so none of them is drift", async () => {
    const d = await declared();
    const scout = d.get('scout');
    expect(scout).toBeDefined();
    const live = new Set([...(scout?.required ?? []), ...(scout?.optional ?? []), ...SCOUT_LIVE_BY_HAND, 'RAILWAY_PUBLIC_DOMAIN', 'RAILWAY_VOLUME_MOUNT_PATH']);
    const [drift] = variableDrift(d, new Map([['scout', live]]));
    expect(drift).toEqual({ service: 'scout', absent: false, missing: [], extra: [], optionalUnset: [], operatorSet: [] });
    // The uptime monitor's alert webhook is optional: unset is reported, not drift.
    const [uptime] = variableDrift(d, new Map([['uptime', new Set(d.get('uptime')?.required ?? [])]]));
    expect(uptime?.optionalUnset).toEqual(['ALERT_WEBHOOK']);
    expect(driftLines([uptime!])).toEqual(['uptime: ok (optional, not set: ALERT_WEBHOOK)', 'no drift in 1 service(s) (names only; values are not compared)']);
  });

  it("declares Lapse-1's and Lapse-3's drill settings, and takes DRILL_ID as a drill variable set by hand", async () => {
    const d = await declared();
    const all = (name: string, extra: readonly string[]) => new Set([...(d.get(name)?.required ?? []), ...(d.get(name)?.optional ?? []), ...extra, 'RAILWAY_VOLUME_MOUNT_PATH']);
    const drift = variableDrift(d, new Map([['lapse', all('lapse', LAPSE_LIVE_BY_HAND)], ['lapse-3', all('lapse-3', LAPSE3_LIVE_BY_HAND)]]));
    expect(drift.map((x) => [x.service, x.missing, x.extra, x.operatorSet])).toEqual([
      ['lapse', [], [], ['DRILL_ID']],
      ['lapse-3', [], [], []],
    ]);
    expect(driftLines(drift)[0]).toBe('lapse: ok (set by hand for a drill: DRILL_ID)');
    // A drill variable is never required: a lapse rebuilt before its first drill has none.
    const [fresh] = variableDrift(d, new Map([['lapse', all('lapse', [])]]));
    expect([fresh?.missing, fresh?.operatorSet]).toEqual([[], []]);
    // Lapse-3's Notary-drill variables are removed after the drill (lapse-drill.md): left set, they are drift.
    const [left] = variableDrift(d, new Map([['lapse-3', all('lapse-3', ['PROBE_WAIT_MS', 'METER_QUERIES'])]]));
    expect(left?.extra).toEqual(['METER_QUERIES', 'PROBE_WAIT_MS']);
  });

  it('reports a name set by hand, a declared name missing, and a service Railway does not have', async () => {
    const d = await declared();
    const scout = new Set([...(d.get('scout')?.required ?? []), ...(d.get('scout')?.optional ?? [])].filter((n) => n !== 'RUN_EVERY_MS'));
    scout.add('SET_BY_HAND');
    const drift = variableDrift(d, new Map<string, Set<string> | null>([['scout', scout], ['lapse-3', null]]));
    expect(drift.map((x) => [x.service, x.absent, x.missing, x.extra])).toEqual([
      ['scout', false, ['RUN_EVERY_MS'], ['SET_BY_HAND']],
      ['lapse-3', true, [], []],
    ]);
    expect(driftLines(drift)).toEqual(['scout: DRIFT: missing RUN_EVERY_MS; extra SET_BY_HAND', 'lapse-3: DRIFT: not a service on Railway', '2 of 2 service(s) drift from infra/railway/services.json']);
    expect([railwayProvided('RAILWAY_PRIVATE_DOMAIN'), railwayProvided('RAILWAY_DOCKERFILE_PATH')]).toEqual([true, false]);
    expect(() => namesFile('{"scout":"RUN_EVERY_MS"}')).toThrow(/list of variable names/);
  });

  it('runs the Railway CLI per service, keeps only the names, and prints no value', async () => {
    const dir = await temp();
    const bin = path.join(dir, 'railway');
    const log = path.join(dir, 'args.log');
    const d = await declared();
    const live = Object.fromEntries([...(d.get('uptime')?.required ?? [])].map((n) => [n, `TEST-ONLY-VALUE-${n}`]));
    live.HAND_SET = 'TEST-ONLY-SECRET-VALUE';
    live.RAILWAY_PUBLIC_DOMAIN = 'TEST-ONLY.up.railway.app';
    await writeFile(path.join(dir, 'vars.json'), JSON.stringify(live));
    await writeFile(bin, `#!/bin/sh\necho "$@" >> '${log}'\ncat '${path.join(dir, 'vars.json')}'\n`, { mode: 0o755 });
    const r = await runScript(['--service', 'uptime'], { RAILWAY_BIN: bin });
    expect(r.code).toBe(1);
    expect(r.stdout).toBe('uptime: DRIFT: extra HAND_SET (optional, not set: ALERT_WEBHOOK)\n1 of 1 service(s) drift from infra/railway/services.json\n');
    expect(`${r.stdout}${r.stderr}`).not.toMatch(/TEST-ONLY/);
    expect(await readFile(log, 'utf8')).toBe('variables --service uptime --environment production --json\n');
  });

  it("takes only the CLI's service-not-found answer as an absent service; any other failure is an error", async () => {
    expect(serviceNotFound(`Service 'lapse-3' not found. Available services: scout, meter`, 'lapse-3')).toBe(true);
    expect(serviceNotFound('Service "lapse-3" not found', 'lapse-3')).toBe(true);
    expect(serviceNotFound('Service not found in the selected environment.', 'lapse-3')).toBe(true);
    for (const other of [
      'Project not found. Run `railway link` to connect to a project.',
      'Environment not found: production',
      'sh: railway: command not found',
      "Service 'scout' not found",
      'Unauthorized. Please login with `railway login`',
    ]) {
      expect(serviceNotFound(other, 'lapse-3'), other).toBe(false);
    }
    const dir = await temp();
    const bin = path.join(dir, 'railway');
    const answer = path.join(dir, 'answer.txt');
    await writeFile(bin, `#!/bin/sh\ncat '${answer}' >&2\nexit 1\n`, { mode: 0o755 });
    await writeFile(answer, 'Project not found. Run `railway link` to connect to a project.\n');
    const error = await runScript(['--service', 'uptime'], { RAILWAY_BIN: bin });
    expect([error.code, error.stdout]).toEqual([2, '']);
    expect(error.stderr).toMatch(/railway variables --service uptime exited 1: Project not found/);
    await writeFile(answer, "Service 'uptime' not found. Available services: scout\n");
    const absent = await runScript(['--service', 'uptime'], { RAILWAY_BIN: bin });
    expect([absent.code, absent.stdout]).toEqual([1, 'uptime: DRIFT: not a service on Railway\n1 of 1 service(s) drift from infra/railway/services.json\n']);
  });

  it('reads a names file instead, with no CLI, and refuses an unknown service', async () => {
    const dir = await temp();
    const d = await declared();
    const file = path.join(dir, 'names.json');
    await writeFile(file, JSON.stringify({ uptime: [...(d.get('uptime')?.required ?? []), 'ALERT_WEBHOOK'] }));
    const r = await runScript(['--names', file], { RAILWAY_BIN: '/nonexistent/railway' });
    expect([r.code, r.stdout]).toEqual([0, 'uptime: ok\nno drift in 1 service(s) (names only; values are not compared)\n']);
    expect((await runScript(['--service', 'nope', '--names', file])).code).toBe(2);
  });
});
