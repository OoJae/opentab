/**
 * `opentab --version` prints the version of the `opentab` package, taken from package.json (inlined
 * at build time in the published bundle; build/build.test.ts runs that one). It needs no
 * configuration and builds no command environment.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { runCli, VERSION } from '../src/cli.js';
import type { CliIo } from '../src/io.js';

const manifest = JSON.parse(readFileSync(path.resolve(import.meta.dirname, '..', 'package.json'), 'utf8')) as { version: string };

function io(env: Record<string, string> = {}): { io: CliIo; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: {
      stdout: (t) => void out.push(t),
      stderr: (t) => void err.push(t),
      env,
      readFile: async () => {
        throw new Error('no files');
      },
      writeFile: async () => {
        throw new Error('no files');
      },
      fetch: async () => new Response('no network', { status: 599 }),
      now: () => 0,
      prompt: async () => '',
    },
  };
}

const noEnv = (): never => {
  throw new Error('--version must not build a command environment');
};

describe('opentab --version', () => {
  it('is the version in package.json', () => {
    expect(VERSION).toBe(manifest.version);
  });

  it('prints the version alone and exits 0', async () => {
    const c = io();
    expect(await runCli(['--version'], c.io, noEnv)).toBe(0);
    expect(c.out.join('')).toBe(`${manifest.version}\n`);
    expect(c.err).toEqual([]);
  });

  it('wins over a command and over bad configuration, which it never reads', async () => {
    const c = io({ OPENTAB_GRPC_PORT: 'not a port', INDEXER_URL: 'http://plain.example' });
    expect(await runCli(['verify', 'tx', '--version'], c.io, noEnv)).toBe(0);
    expect(c.out.join('')).toBe(`${manifest.version}\n`);
  });

  it('prints JSON with --json', async () => {
    const c = io();
    expect(await runCli(['--version', '--json'], c.io, noEnv)).toBe(0);
    expect(JSON.parse(c.out.join(''))).toEqual({ name: '@useopentab/cli', version: manifest.version });
  });

  it('is listed in the usage text', async () => {
    const c = io();
    expect(await runCli(['--help'], c.io, noEnv)).toBe(0);
    expect(c.out.join('')).toMatch(/--version/);
  });
});
