/**
 * Each command's code is loaded only when that command runs. `opentab --help` and `--version` load
 * no command at all, and the verify kit (`opentab verify …`) does not load the code of the tab,
 * init, line, notary or gate commands, nor the buyer SDK (@opentab/client), onboarding
 * (@opentab/onboard, which holds the hosted-registry MCP adapter) or keyd's client. Every module
 * below is replaced by itself plus a record that it was loaded, so the tests see what each step
 * imports. build/build.test.ts checks the same for the published bundle, by the files Node loads.
 */
import { BlockHash } from '@concordium/web-sdk';
import { describe, expect, it, vi } from 'vitest';
import type { CliIo } from '../src/io.js';

const loaded = vi.hoisted(() => new Set<string>());

vi.mock('../src/commands/tab.js', async (real) => {
  loaded.add('commands/tab');
  return real();
});
vi.mock('../src/commands/init.js', async (real) => {
  loaded.add('commands/init');
  return real();
});
vi.mock('../src/commands/line.js', async (real) => {
  loaded.add('commands/line');
  return real();
});
vi.mock('../src/commands/notary.js', async (real) => {
  loaded.add('commands/notary');
  return real();
});
vi.mock('../src/commands/gate.js', async (real) => {
  loaded.add('commands/gate');
  return real();
});
vi.mock('../src/commands/mcp.js', async (real) => {
  loaded.add('commands/mcp');
  return real();
});
vi.mock('@opentab/mcp/live', async (real) => {
  loaded.add('@opentab/mcp');
  return real();
});
vi.mock('../src/commands/verify.js', async (real) => {
  loaded.add('commands/verify');
  return real();
});
vi.mock('@opentab/client', async (real) => {
  loaded.add('@opentab/client');
  return real();
});
vi.mock('@opentab/onboard', async (real) => {
  loaded.add('@opentab/onboard');
  return real();
});
vi.mock('@opentab/keyd', async (real) => {
  loaded.add('@opentab/keyd');
  return real();
});
// The live environment's node: a mainnet-looking genesis, so a verify command stops at the network
// check without any network.
vi.mock('@opentab/registry', async (real) => {
  loaded.add('@opentab/registry');
  const actual = await real<typeof import('@opentab/registry')>();
  return {
    ...actual,
    createTestnetGrpcClient: () => ({
      getConsensusStatus: async () => ({ genesisBlock: BlockHash.fromHexString('00'.repeat(32)) }),
    }),
  };
});

/** Not loaded by `opentab verify …`. */
const NOT_FOR_VERIFY = ['commands/tab', 'commands/init', 'commands/line', 'commands/notary', 'commands/gate', 'commands/mcp', '@opentab/client', '@opentab/onboard', '@opentab/keyd', '@opentab/mcp'];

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
      now: () => Date.parse('2026-11-20T12:00:00Z'),
      prompt: async () => '',
    },
  };
}

const loadedNow = (): string[] => [...loaded].sort();

// The tests run in order and share `loaded`: each one only adds what its step imports.
describe('lazy command loading', () => {
  it('loading the process entry modules loads no command', async () => {
    await import('../src/cli.js');
    await import('../src/live.js');
    await import('../src/io.js');
    expect(loadedNow()).toEqual([]);
  });

  it('--help and --version load no command and build no environment', async () => {
    const { runCli } = await import('../src/cli.js');
    const { liveEnv } = await import('../src/live.js');
    for (const flag of ['--help', '--version']) {
      const c = io();
      expect(await runCli([flag], c.io, liveEnv)).toBe(0);
    }
    expect(loadedNow()).toEqual([]);
  });

  it('importing the verify command does not import the tab module or any other command', async () => {
    await import('../src/commands/verify.js');
    // The verify kit reads registry records (@opentab/registry); nothing else on the list.
    expect(loadedNow()).toEqual(['@opentab/registry', 'commands/verify']);
    for (const m of NOT_FOR_VERIFY) expect(loaded.has(m), m).toBe(false);
  });

  it('a verify command in the live environment loads the verify kit and the node client only', async () => {
    const { runCli } = await import('../src/cli.js');
    const { liveEnv } = await import('../src/live.js');
    const c = io();
    expect(await runCli(['verify', 'tx', 'ab'.repeat(32)], c.io, liveEnv)).toBe(1);
    expect(c.err.join('')).toMatch(/^opentab: wrong_network: /);
    expect(loadedNow()).toEqual(['@opentab/registry', 'commands/verify']);
    for (const m of NOT_FOR_VERIFY) expect(loaded.has(m), m).toBe(false);
  });

  it('verify agents loads the verify kit and the registry reads only (no onboarding, no MCP client)', async () => {
    const { runCli } = await import('../src/cli.js');
    const { liveEnv } = await import('../src/live.js');
    const c = io();
    expect(await runCli(['verify', 'agents'], c.io, liveEnv)).toBe(1);
    expect(c.err.join('')).toMatch(/^opentab: wrong_network: /);
    expect(loadedNow()).toEqual(['@opentab/registry', 'commands/verify']);
    for (const m of NOT_FOR_VERIFY) expect(loaded.has(m), m).toBe(false);
  });

  it('the other commands load their own module when they run (the records above work)', async () => {
    const { runCli } = await import('../src/cli.js');
    const { liveEnv } = await import('../src/live.js');
    expect(await runCli(['tab', 'status', '7'], io().io, liveEnv)).toBe(1);
    expect(loaded.has('commands/tab')).toBe(true);
    expect(loaded.has('@opentab/client')).toBe(false);
    const gate = io({ OPENTAB_FACILITATOR_URL: 'https://facilitator.opentab.example' });
    expect(await runCli(['gate', 'up', '--seller-token', '7', '--upstream', 'http://upstream:8080', '--public-url', 'https://meter.opentab.example'], gate.io, liveEnv)).toBe(0);
    expect(loaded.has('commands/gate')).toBe(true);
    expect(await runCli(['line', 'open', '--token', 'x'], io().io, liveEnv)).toBe(2);
    expect(loaded.has('commands/line')).toBe(false);
    expect(await runCli(['line', 'status', '3'], io().io, liveEnv)).toBe(1);
    expect(loaded.has('commands/line')).toBe(true);
    expect(loaded.has('@opentab/onboard')).toBe(true);
    // `mcp` takes its own options (a usage error goes to stderr with code 2) and prints no report.
    const mcp = io();
    expect(await runCli(['mcp', '--seller', 'http://seller.opentab.example'], mcp.io, liveEnv)).toBe(2);
    expect(loaded.has('commands/mcp') && loaded.has('@opentab/mcp')).toBe(true);
    expect(mcp.out).toEqual([]);
  });
});
