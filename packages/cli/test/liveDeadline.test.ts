/**
 * The live `verify demo` deadline wiring (src/live.ts): `liveEnv` must hand the command's deadline
 * (start + `--timeout`) to the gRPC verify chain it builds, so a slow node cannot keep the command
 * past it. The real environment runs here with only the gRPC client replaced: `createTestnetGrpcClient`
 * returns a node in a slow spell (no network). Without the wiring, each read keeps its own 60 s
 * budget and these tests time out.
 */
import { BlockHash } from '@concordium/web-sdk';
import { TESTNET_GENESIS_HEX, utf8 } from '@opentab/codec';
import { describe, expect, it, vi } from 'vitest';
import { runCli } from '../src/cli.js';
import type { CliIo } from '../src/io.js';
import { liveEnv } from '../src/live.js';
import { makeWorld } from './world.js';

const injected = vi.hoisted(() => ({ client: null as unknown, created: [] as unknown[] }));

vi.mock('@opentab/registry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@opentab/registry')>();
  return {
    ...actual,
    createTestnetGrpcClient: (opts: unknown) => {
      injected.created.push(opts);
      return injected.client;
    },
  };
});

/** A read that never answers (a node in a slow spell); counts the calls. */
function slowNode(answersGenesis: boolean): { calls: string[] } {
  const calls: string[] = [];
  const never = (name: string) => (): Promise<never> => {
    calls.push(name);
    return new Promise<never>(() => undefined);
  };
  injected.client = {
    getConsensusStatus: answersGenesis
      ? async () => {
          calls.push('getConsensusStatus');
          return { genesisBlock: BlockHash.fromHexString(TESTNET_GENESIS_HEX) };
        }
      : never('getConsensusStatus'),
    getBlockItemStatus: never('getBlockItemStatus'),
    getBlockInfo: never('getBlockInfo'),
    getInstanceInfo: never('getInstanceInfo'),
    invokeContract: never('invokeContract'),
  };
  return { calls };
}

/** The process I/O with a real clock and the bundle as the only file. */
function io(bundle: string): { io: CliIo; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: {
      stdout: (t) => void out.push(t),
      stderr: (t) => void err.push(t),
      env: {},
      readFile: async (p) => {
        if (p !== 'bundle.json') throw Object.assign(new Error(`ENOENT ${p}`), { code: 'ENOENT' });
        return utf8(bundle);
      },
      writeFile: async () => {
        throw new Error('no writes in this test');
      },
      fetch: (async () => {
        throw new Error('no network in this test');
      }) as typeof fetch,
      now: () => Date.now(),
      prompt: async () => '',
    },
  };
}

describe('liveEnv: verify demo ends at its deadline on a slow node', () => {
  it('fails the genesis check as node_unavailable once --timeout has passed', async () => {
    const node = slowNode(false);
    injected.created.length = 0;
    const c = io(JSON.stringify(makeWorld().bundle()));
    const started = Date.now();
    const code = await runCli(['verify', 'demo', '--bundle', 'bundle.json', '--timeout', '2'], c.io, liveEnv);
    const elapsed = Date.now() - started;
    expect(code).toBe(1);
    expect(c.err.join('')).toMatch(/^opentab: node_unavailable: getConsensusStatus: out of time after 1 attempt in 2\.\d s \(2(\.\d)? s allowed\); the last attempt got no answer\n$/);
    expect(elapsed).toBeGreaterThanOrEqual(1_900);
    expect(elapsed).toBeLessThan(4_000);
    // The live client of the testnet node, created once.
    expect(injected.created).toEqual([{ host: 'grpc.testnet.concordium.com', port: 20000, timeoutMs: 30_000 }]);
    expect(node.calls).toEqual(['getConsensusStatus']);
  }, 15_000);

  it('cuts every item read at the shared deadline and reports the bundle as not checked in time', async () => {
    const node = slowNode(true);
    const w = makeWorld();
    const bundle = w.bundle();
    const c = io(JSON.stringify(bundle));
    const started = Date.now();
    const code = await runCli(['verify', 'demo', '--bundle', 'bundle.json', '--timeout', '2', '--json'], c.io, liveEnv);
    const elapsed = Date.now() - started;
    expect(code).toBe(1);
    expect(elapsed).toBeLessThan(4_000);
    const report = JSON.parse(c.out.join('')) as { ok: boolean; checks: { name: string; ok: boolean }[]; children: { subject: string; ok: boolean; error?: string }[] };
    expect(report.ok).toBe(false);
    expect(report.checks.find((x) => x.name === 'checked in under 2 s')?.ok).toBe(false);
    // Every item was started, and every one of them ran out of time on the node.
    expect(report.children.length).toBeGreaterThan(0);
    expect(report.children.every((ch) => !ch.ok)).toBe(true);
    expect(node.calls.filter((n) => n !== 'getConsensusStatus').length).toBeGreaterThan(0);
  }, 15_000);
});
