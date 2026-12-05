/**
 * The nightly workflow's golden-path step runs `node infra/entrypoint.mjs ...` on a GitHub-hosted
 * runner, as the non-root `runner` user, with keyd keys (`KEYD_KEY__*`). These tests start the
 * entrypoint the same way, with the step's own variables (every secret replaced by a TEST-ONLY
 * value), so a change to the entrypoint that the workflow does not follow fails here, not at night.
 *
 * The seven secrets are environment secrets of `testnet-nightly`, which admits deployments from
 * main only; a job sees them only when it declares that environment. The gate job's shell check is
 * run here with the secrets present and absent (TEST-ONLY values).
 */
import { spawn, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const ENTRYPOINT = path.join(ROOT, 'infra', 'entrypoint.mjs');
const WORKFLOW = path.join(ROOT, '.github', 'workflows', 'nightly-testnet.yml');
const IS_ROOT = typeof process.getuid === 'function' && process.getuid() === 0;

const dirs: string[] = [];
async function tempDir(): Promise<string> {
  const d = await mkdtemp(path.join(tmpdir(), 'otnight-'));
  dirs.push(d);
  return d;
}
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

interface Step {
  readonly env: Record<string, string>;
  readonly run: string;
}

/**
 * The `env:` and `run:` of the step whose first line is `- <header>` (`name: …` or `id: …`), in the
 * workflow's own two-space YAML layout. A `run: |` block comes back as its lines, de-indented.
 */
function step(yaml: string, header: string): Step {
  const lines = yaml.split('\n');
  const start = lines.findIndex((l) => l.trim() === `- ${header}`);
  if (start < 0) throw new Error(`no step with ${header}`);
  const indent = lines[start]!.indexOf('-') + 2;
  const env: Record<string, string> = {};
  let run = '';
  const block: string[] = [];
  let section: 'env' | 'run' | null = null;
  for (const line of lines.slice(start + 1)) {
    if (line.trim() === '') continue;
    const depth = line.length - line.trimStart().length;
    if (depth < indent || (depth === indent - 2 && line.trimStart().startsWith('- '))) break;
    if (depth === indent) {
      section = line.trim() === 'env:' ? 'env' : line.trim() === 'run: |' ? 'run' : null;
      if (line.trim().startsWith('run: ') && section !== 'run') run = line.trim().slice('run: '.length);
      continue;
    }
    if (section === 'run') block.push(line.slice(indent + 2));
    if (section === 'env') {
      const m = /^([A-Z][A-Z0-9_]*):\s*(.*)$/.exec(line.trim());
      if (m !== null) env[m[1]!] = m[2]!.replace(/^'(.*)'$/, '$1');
    }
  }
  return { env, run: block.length > 0 ? `${block.join('\n')}\n` : run };
}

function stepNamed(yaml: string, name: string): Step {
  return step(yaml, `name: ${name}`);
}

/** The workflow's jobs: id → the job's lines (job keys at four spaces). */
function jobs(yaml: string): Map<string, string[]> {
  const lines = yaml.split('\n');
  const start = lines.indexOf('jobs:');
  if (start < 0) throw new Error('no jobs');
  const out = new Map<string, string[]>();
  let current: string[] | undefined;
  for (const line of lines.slice(start + 1)) {
    if (/^\S/.test(line)) break;
    const id = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(line);
    if (id !== null) out.set(id[1]!, (current = []));
    else current?.push(line);
  }
  return out;
}

/** Names of the secrets a piece of the workflow reads (`${{ secrets.NAME }}`), comments excluded. */
function secretsRead(lines: readonly string[]): Set<string> {
  const names = new Set<string>();
  for (const line of lines) {
    if (line.trimStart().startsWith('#')) continue;
    for (const m of line.matchAll(/\$\{\{\s*secrets\.([A-Za-z0-9_]+)\s*\}\}/g)) names.add(m[1]!);
  }
  return names;
}

/** A fresh TEST-ONLY keyd key file (keyd keygen into a temporary directory), base64-encoded. */
async function keydKey(name: string): Promise<string> {
  const keys = await tempDir();
  const code = await new Promise<number | null>((resolve) => {
    const c = spawn(process.execPath, [path.join(ROOT, 'packages/keyd/bin/opentab-keyd.mjs'), 'keygen', '--role', 'seller', '--name', name, '--key-dir', keys], { stdio: 'ignore' });
    c.on('exit', resolve);
  });
  expect(code).toBe(0);
  return (await readFile(path.join(keys, `${name}.key.json`))).toString('base64');
}

describe('the nightly golden-path step', () => {
  it('runs through the entrypoint with keyd keys', async () => {
    const step = stepNamed(await readFile(WORKFLOW, 'utf8'), 'Golden path on testnet');
    expect(step.run.startsWith('node infra/entrypoint.mjs ')).toBe(true);
    expect(Object.keys(step.env).some((k) => k.startsWith('KEYD_KEY__'))).toBe(true);
  });

  // GitHub-hosted runners run steps as the non-root `runner` user, which this test process also is.
  it.skipIf(IS_ROOT)('starts keyd and the command as the runner (non-root) user with the step’s variables', async () => {
    const step = stepNamed(await readFile(WORKFLOW, 'utf8'), 'Golden path on testnet');
    const parent = await tempDir();
    const runnerTemp = await tempDir();
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? '',
      HOME: process.env.HOME ?? '',
      // The runner's /dev/shm is a tmpfs; this machine's temporary directory may not be.
      OPENTAB_SECRETS_PARENT: parent,
      OPENTAB_SECRETS_ALLOW_DISK: '1',
    };
    for (const [name, value] of Object.entries(step.env)) {
      if (name.startsWith('KEYD_KEY__')) env[name] = await keydKey(name.slice('KEYD_KEY__'.length).toLowerCase().replace(/_/g, '-'));
      else if (name.startsWith('SECRET_FILE__')) env[name] = Buffer.from(`TEST-ONLY ${name}`).toString('base64');
      else env[name] = value.replace('${{ runner.temp }}', runnerTemp);
    }
    expect(Object.values(env).some((v) => v.includes('${{'))).toBe(false);
    const probe = "process.stdout.write(JSON.stringify({ socket: require('fs').existsSync(process.env.KEYD_SOCKET ?? ''), wallet: require('fs').existsSync(process.env.CI_WALLET_KEY_FILE ?? '') }))";
    const r = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(process.execPath, [ENTRYPOINT, 'node', '-e', probe], { env, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
      child.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
      const timer = setTimeout(() => child.kill('SIGKILL'), 45_000);
      child.on('error', reject);
      child.on('exit', (code) => {
        clearTimeout(timer);
        resolve({ code, stdout, stderr });
      });
    });
    expect(r.stderr).not.toMatch(/keyd runs only when the entrypoint starts as root/);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout.slice(r.stdout.lastIndexOf('{"socket"')))).toEqual({ socket: true, wallet: true });
  }, 60_000);
});

describe('the nightly secrets', () => {
  const ENVIRONMENT = 'testnet-nightly';

  it('are read only in jobs that declare the testnet-nightly environment', async () => {
    const yaml = await readFile(WORKFLOW, 'utf8');
    const lines = yaml.split('\n');
    // Nothing above `jobs:` (workflow-level env, for one) may read a secret.
    expect([...secretsRead(lines.slice(0, lines.indexOf('jobs:')))]).toEqual([]);
    const readers = [...jobs(yaml)].filter(([, body]) => secretsRead(body).size > 0);
    expect(readers.map(([id]) => id)).toEqual(['gate', 'golden-path']);
    for (const [id, body] of readers) {
      expect(body.filter((l) => /^ {4}environment:/.test(l)), id).toEqual([`    environment: ${ENVIRONMENT}`]);
    }
  });

  it('are all seven checked by the gate, and the golden path runs only when the gate enabled it', async () => {
    const yaml = await readFile(WORKFLOW, 'utf8');
    const all = secretsRead(yaml.split('\n'));
    const gate = secretsRead(jobs(yaml).get('gate') ?? []);
    expect(all.size).toBe(7);
    expect([...gate].sort()).toEqual([...all].sort());
    const golden = jobs(yaml).get('golden-path') ?? [];
    expect(golden).toContain('    needs: gate');
    expect(golden).toContain("    if: needs.gate.outputs.enabled == 'true'");
  });

  it("never reads CI_OWNER's export: a run on a set-up chain does not use it, so the job that holds the keys does not get it", async () => {
    const yaml = await readFile(WORKFLOW, 'utf8');
    expect(secretsRead(yaml.split('\n')).has('CI_OWNER_EXPORT_B64')).toBe(false);
    expect(Object.keys(stepNamed(yaml, 'Golden path on testnet').env)).not.toContain('SECRET_FILE__CI_OWNER_KEY_FILE');
  });

  /** The gate's check's variables that hold secrets (it also reads the event name). */
  const secretVars = (check: Step): string[] => Object.keys(check.env).filter((k) => k !== 'EVENT');

  /** Runs the gate's check with the given variables set (TEST-ONLY values); returns its outputs. */
  async function gateCheck(set: readonly string[], extra: Record<string, string> = {}): Promise<{ status: number | null; output: string; stdout: string }> {
    const check = step(await readFile(WORKFLOW, 'utf8'), 'id: check');
    const out = path.join(await tempDir(), 'github-output');
    const env: Record<string, string> = { PATH: process.env.PATH ?? '', GITHUB_OUTPUT: out, ...extra };
    for (const name of set) env[name] = Buffer.from(`TEST-ONLY ${name}`).toString('base64');
    const r = spawnSync('bash', ['-e', '-c', check.run], { env, encoding: 'utf8' });
    return { status: r.status, output: await readFile(out, 'utf8').catch(() => ''), stdout: r.stdout };
  }

  it('pause the scheduled run from 8 to 11 Dec 2026, so it cannot race a drill for SPONSOR2, but not a run started by hand', async () => {
    const check = step(await readFile(WORKFLOW, 'utf8'), 'id: check');
    expect(check.env.EVENT).toBe('${{ github.event_name }}');
    const vars = secretVars(check);
    for (const [today, event, enabled] of [
      ['2026-12-07', 'schedule', true],
      ['2026-12-08', 'schedule', false],
      ['2026-12-09', 'schedule', false],
      ['2026-12-11', 'schedule', false],
      ['2026-12-12', 'schedule', true],
      ['2026-12-09', 'workflow_dispatch', true],
    ] as const) {
      const r = await gateCheck(vars, { EVENT: event, NIGHTLY_TODAY: today });
      expect([r.status, r.output], `${event} ${today}`).toEqual([0, `enabled=${enabled}\n`]);
      if (!enabled) expect(r.stdout).toMatch(/^::notice::scheduled nightly testnet run paused from 8 to 11 Dec 2026/);
    }
  });

  it('enable the run only when all seven are set (the gate keeps working under the environment)', async () => {
    const check = step(await readFile(WORKFLOW, 'utf8'), 'id: check');
    const vars = secretVars(check);
    expect(vars).toHaveLength(7);
    for (const name of vars) expect(check.env[name]).toMatch(/^\$\{\{ secrets\.[A-Z0-9_]+ \}\}$/);

    const all = await gateCheck(vars);
    expect(all.status).toBe(0);
    expect(all.output).toBe('enabled=true\n');

    for (const missing of vars) {
      const r = await gateCheck(vars.filter((v) => v !== missing));
      expect(r.status, missing).toBe(0);
      expect(r.output, missing).toBe('enabled=false\n');
      expect(r.stdout, missing).toMatch(/^::notice::nightly testnet run disabled: /);
    }
    const none = await gateCheck([]);
    expect(none.output).toBe('enabled=false\n');
    expect(none.stdout).toContain(ENVIRONMENT);
  });
});

describe('the nightly jobs', () => {
  /** The `- name:`/`- id:`/`- uses:` header of each step of a job, in order. */
  const stepHeads = (body: readonly string[]): string[] => body.filter((l) => /^ {6}- /.test(l)).map((l) => l.trim().slice(2));

  it('run the test suites in a job without the environment, and nothing but the install before the golden path in the job with the keys', async () => {
    const yaml = await readFile(WORKFLOW, 'utf8');
    const checks = jobs(yaml).get('checks') ?? [];
    expect(checks.length).toBeGreaterThan(0);
    expect(checks.some((l) => /^ {4}environment:/.test(l))).toBe(false);
    expect(secretsRead(checks).size).toBe(0);
    const runs = checks.filter((l) => l.trim().startsWith('run: ')).map((l) => l.trim());
    for (const suite of [
      'LIVE=1 pnpm --dir packages/registry exec vitest run test/live.test.ts',
      'LIVE=1 pnpm --dir services/indexer exec vitest run test/live.test.ts',
      'LIVE=1 pnpm --dir packages/cli exec vitest run test/live.test.ts',
      'LIVE=1 pnpm --dir e2e/testnet exec vitest run test/rejections.live.test.ts',
      'LIVE=1 pnpm --dir apps/web exec vitest run test/nodeChecks.live.test.ts',
      'pnpm --dir e2e/agents test',
      'node scripts/ci/ci-line-validity.ts',
    ]) {
      expect(runs, suite).toContain(`run: ${suite}`);
    }
    // Each suite runs whatever the others did (they do not stop at the first failure).
    const conditions = checks.filter((l) => l.trim().startsWith('if: '));
    expect(conditions.length).toBe(runs.length - 1);
    for (const c of conditions) expect(c.trim()).toBe("if: ${{ !cancelled() && steps.install.outcome == 'success' }}");

    const golden = jobs(yaml).get('golden-path') ?? [];
    // The golden path waits for the gate only: the live suites never hold it back.
    expect(golden.filter((l) => /^ {4}needs:/.test(l))).toEqual(['    needs: gate']);
    const heads = stepHeads(golden);
    expect(heads.slice(0, heads.indexOf('name: Golden path on testnet'))).toEqual([
      'uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1',
      'uses: pnpm/action-setup@73e46992e05b19abd31f2f3c20e0e7370d762115 # v6.1.1',
      'uses: actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1 # v7.1.0',
      'name: Install (frozen lockfile only)',
    ]);
    // And that install runs no dependency's install script: nothing runs under the runner's uid
    // before the step that writes the keys.
    expect(golden).toContain('        run: pnpm install --frozen-lockfile --ignore-scripts');
    expect(golden.filter((l) => /pnpm install/.test(l) && !l.trimStart().startsWith('#'))).toEqual(['        run: pnpm install --frozen-lockfile --ignore-scripts']);
    expect(golden.some((l) => /vitest|pnpm( --dir \S+)? test\b/.test(l))).toBe(false);
  });

  it('keep the run state as an artifact when the golden path fails or is cancelled, without keys or sockets', async () => {
    const yaml = await readFile(WORKFLOW, 'utf8');
    expect(stepNamed(yaml, 'Golden path on testnet').env.GP_STATE_DIR).toBe('${{ runner.temp }}/golden-path');
    const golden = (jobs(yaml).get('golden-path') ?? []).join('\n');
    const keep = golden.slice(golden.indexOf('- name: Keep the run state'));
    expect(keep).toMatch(/^- name: Keep the run state.*\n {8}if: failure\(\) \|\| cancelled\(\)\n/);
    expect(keep).toContain('name: golden-path-state');
    expect(keep).toContain('${{ runner.temp }}/golden-path/stores');
    expect(keep).toContain('${{ runner.temp }}/keyd-state');
    // Absolute: upload-artifact resolves a relative exclusion against the workspace, where it would
    // exclude nothing of runner.temp.
    const exclusions = [...keep.matchAll(/^ {12}(!.+)$/gm)].map((m) => m[1]);
    expect(exclusions).toEqual(['!${{ runner.temp }}/**/*.sock', '!${{ runner.temp }}/**/*.key.json', '!${{ runner.temp }}/**/*.export']);
    // Every included path is under runner.temp, so the exclusions cover all of it.
    const included = [...keep.matchAll(/^ {12}([^!\s].*)$/gm)].map((m) => m[1]!);
    expect(included.length).toBeGreaterThan(0);
    for (const p of included) expect(p.startsWith('${{ runner.temp }}/'), p).toBe(true);
    expect(keep).toContain('retention-days: 7');
  });
});

describe('the nightly verify step', () => {
  /** Runs the step's script in a directory holding `records` under e2e/runs, with a `pnpm` that only echoes. */
  async function verifyStep(records: readonly string[]): Promise<{ status: number | null; stdout: string; cwd: string }> {
    const verify = stepNamed(await readFile(WORKFLOW, 'utf8'), 'Verify the newest run record');
    const cwd = await realpath(await tempDir());
    await mkdir(path.join(cwd, 'e2e', 'runs'), { recursive: true });
    for (const f of records) await writeFile(path.join(cwd, 'e2e', 'runs', f), '{}');
    const bin = await tempDir();
    await writeFile(path.join(bin, 'pnpm'), '#!/bin/sh\necho "pnpm $*"\n', { mode: 0o755 });
    const r = spawnSync('bash', ['-e', '-c', verify.run], { cwd, env: { PATH: `${bin}:${process.env.PATH ?? ''}` }, encoding: 'utf8' });
    return { status: r.status, stdout: r.stdout, cwd };
  }

  it('verifies the newest default-path record, not a same-day record with optional legs or a hosted one', async () => {
    const r = await verifyStep([
      '2026-11-19-golden-path-235959Z.json',
      '2026-11-20-golden-path-083936Z.json',
      '2026-11-20-golden-path-083936Z.md',
      // Sorts after the default-path record of the same day.
      '2026-11-20-golden-path-extended-082242Z.json',
      // A record the runner is still writing (record.ts writes `.<name>.tmp`, then renames it).
      '.2026-11-20-golden-path-100000Z.json.tmp',
      // The hosted agents' record (scripts/evidence/hosted-bundle.ts) is not the CI run's own.
      '2026-11-25-hosted-203920Z.json',
    ]);
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe(`pnpm --dir packages/cli opentab verify demo --bundle ${r.cwd}/e2e/runs/2026-11-20-golden-path-083936Z.json`);
  });

  it('says so when there is no default-path record yet', async () => {
    const r = await verifyStep(['2026-11-20-golden-path-extended-082242Z.json']);
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe('no run record yet');
  });
});
