/**
 * The process entry (src/bin.ts) ends with `process.exit` (gRPC channels keep the event loop alive).
 * Started with its output on a pipe, it must still deliver output longer than a pipe buffer
 * (64 KiB) whole: it exits only once stdout and stderr are flushed (`exitAfterFlush`). Exiting at
 * once cut long reports where Node writes to pipes asynchronously (macOS; seen on the 55-item
 * `verify demo` report of e2e/runs/2026-11-20-golden-path-extended-082242Z). A receipt log with
 * one unknown key of 300 000 characters gives a long message without any network: the CLI names
 * the key in its `bad_bundle` error, written as JSON with `--json`.
 */
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { TESTNET_GENESIS_HEX } from '@opentab/codec';
import { afterEach, describe, expect, it } from 'vitest';

const CLI = path.resolve(import.meta.dirname, '..');
// tsx is the workspace root's devDependency, not this package's: a fresh install links no
// node_modules/.bin/tsx here, so resolve its CLI the way Node finds the package.
const TSX_CLI = createRequire(import.meta.url).resolve('tsx/cli');

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

describe('the opentab process entry', () => {
  it('delivers output longer than a pipe buffer whole before it exits', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'opentab-pipe-'));
    dirs.push(dir);
    const file = path.join(dir, 'receipts.json');
    const key = `unknown_${'k'.repeat(300_000)}`;
    const log = {
      format: 'opentab-receipts/v1',
      genesis: TESTNET_GENESIS_HEX,
      bureau: '<13064,0>',
      tabId: '7',
      buyerKey: '11'.repeat(32),
      sellerKey: '22'.repeat(32),
      calls: [],
      [key]: 1,
    };
    await writeFile(file, JSON.stringify(log));
    // What is under test is that the output arrives whole, not how fast tsx starts (a loaded
    // machine can take a minute to compile the imports), so the kill only guards against a hang,
    // just inside the test's own timeout.
    const child = spawn(process.execPath, [TSX_CLI, 'src/bin.ts', 'verify', 'receipts', file, '--offline', '--json'], {
      cwd: CLI,
      env: { PATH: process.env['PATH'] ?? '', HOME: process.env['HOME'] ?? '' },
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 170_000,
      killSignal: 'SIGKILL',
    });
    let stdout = '';
    const err: Buffer[] = [];
    child.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
    child.stderr.on('data', (d: Buffer) => void err.push(d));
    const [code, signal] = await new Promise<[number | null, NodeJS.Signals | null]>((resolve, reject) => {
      child.on('error', reject);
      child.on('close', (c, s) => resolve([c, s]));
    });
    const stderr = Buffer.concat(err).toString('utf8');
    expect(signal).toBeNull();
    expect(stdout).toBe('');
    expect(code).toBe(1);
    expect(stderr.length).toBeGreaterThan(4 * 64 * 1024);
    // The whole message arrived: it parses as JSON and names the whole key.
    const parsed = JSON.parse(stderr) as { error: string; message: string };
    expect(parsed.error).toBe('bad_bundle');
    expect(parsed.message).toContain(key);
  }, 180_000);
});
