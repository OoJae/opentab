/**
 * The nightly workflow's golden-path step runs `node infra/entrypoint.mjs ...` on a GitHub-hosted
 * runner, as the non-root `runner` user, with keyd keys (`KEYD_KEY__*`). These tests start the
 * entrypoint the same way, with the step's own variables (every secret replaced by a TEST-ONLY
 * value), so a change to the entrypoint that the workflow does not follow fails here, not at night.
 */
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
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

/** The `env:` and `run:` of the step named `name` (the workflow's own two-space YAML layout). */
function stepNamed(yaml: string, name: string): Step {
  const lines = yaml.split('\n');
  const start = lines.findIndex((l) => l.trim() === `- name: ${name}`);
  if (start < 0) throw new Error(`no step named ${name}`);
  const indent = lines[start]!.indexOf('-') + 2;
  const env: Record<string, string> = {};
  let run = '';
  let inEnv = false;
  for (const line of lines.slice(start + 1)) {
    if (line.trim() === '') continue;
    const depth = line.length - line.trimStart().length;
    if (depth < indent || (depth === indent - 2 && line.trimStart().startsWith('- '))) break;
    if (depth === indent) {
      inEnv = line.trim() === 'env:';
      if (line.trim().startsWith('run: ')) run = line.trim().slice('run: '.length);
      continue;
    }
    if (inEnv) {
      const m = /^([A-Z][A-Z0-9_]*):\s*(.*)$/.exec(line.trim());
      if (m !== null) env[m[1]!] = m[2]!.replace(/^'(.*)'$/, '$1');
    }
  }
  return { env, run };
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
