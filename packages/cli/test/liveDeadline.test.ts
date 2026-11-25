/**
 * The live `verify demo` deadline wiring (src/live.ts): `liveEnv` must hand the command's deadline
 * (start + `--timeout`) to the gRPC verify chain it builds, so a slow node cannot keep the command
 * past it. The real environment runs here with only the gRPC client replaced: `createTestnetGrpcClient`
 * returns a node in a slow spell (no network). Without the wiring, each read keeps only its own
 * budget (VERIFY_READ_RETRY in src/verify/grpc.ts, 60 s, over @opentab/registry's 30 s default),
 * which the fake clock below never reaches, so both tests fail with "the command did not end at
 * its deadline".
 */
import { BlockHash } from '@concordium/web-sdk';
import { TESTNET_GENESIS_HEX, utf8 } from '@opentab/codec';
import { afterEach, describe, expect, it, vi } from 'vitest';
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

/** The process I/O with the bundle as the only file. Its clock is Date.now, which the tests fake. */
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

/**
 * Runs the command on a fake clock (the command's `now`, the reads' budgets and their cut timers)
 * and returns its exit code once it ends: it must still be waiting on the node 1 ms before
 * start + `--timeout`, and must have ended at that instant. On the real clock this was a wall-clock
 * window, which a loaded machine overran.
 */
async function endsAtDeadline(argv: readonly string[], c: CliIo, inFlight: () => boolean, timeoutMs: number): Promise<number> {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  let code: number | undefined;
  let failure: unknown;
  void runCli([...argv], c, liveEnv).then(
    (x) => void (code = x),
    (e: unknown) => void (failure = e),
  );
  /** Real turns of the event loop (neither setImmediate nor performance is faked) until `done`, for at most `ms` of real time. */
  const settle = async (done: () => boolean, ms: number): Promise<void> => {
    const until = performance.now() + ms;
    while (!done() && performance.now() < until) await new Promise((resolve) => setImmediate(resolve));
  };
  const ended = (): boolean => code !== undefined || failure !== undefined;
  // The reads start once the bundle is parsed and the node client module is loaded (real I/O).
  await settle(inFlight, 30_000);
  expect(inFlight()).toBe(true);
  await vi.advanceTimersByTimeAsync(timeoutMs - 1);
  await settle(ended, 50);
  expect(code, 'ended before its deadline').toBeUndefined();
  await vi.advanceTimersByTimeAsync(1);
  // Without the deadline wiring each read keeps its own 60 s budget, so the command is still waiting
  // here; with it, the command ends within a few real event-loop turns (30 s only bounds a hang).
  await settle(ended, 30_000);
  if (failure !== undefined) throw failure;
  if (code === undefined) throw new Error('the command did not end at its deadline');
  return code;
}

describe('liveEnv: verify demo ends at its deadline on a slow node', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('fails the genesis check as node_unavailable once --timeout has passed', async () => {
    const node = slowNode(false);
    injected.created.length = 0;
    const c = io(JSON.stringify(makeWorld().bundle()));
    const code = await endsAtDeadline(['verify', 'demo', '--bundle', 'bundle.json', '--timeout', '2'], c.io, () => node.calls.length > 0, 2_000);
    expect(code).toBe(1);
    expect(c.err.join('')).toBe('opentab: node_unavailable: getConsensusStatus: out of time after 1 attempt in 2.0 s (2 s allowed); the last attempt got no answer\n');
    // The live client of the testnet node, created once.
    expect(injected.created).toEqual([{ host: 'grpc.testnet.concordium.com', port: 20000, timeoutMs: 30_000 }]);
    expect(node.calls).toEqual(['getConsensusStatus']);
  }, 90_000);

  it('cuts every item read at the shared deadline and reports the bundle as not checked in time', async () => {
    const node = slowNode(true);
    const w = makeWorld();
    const bundle = w.bundle();
    const c = io(JSON.stringify(bundle));
    const reading = (): boolean => node.calls.some((n) => n !== 'getConsensusStatus');
    const code = await endsAtDeadline(['verify', 'demo', '--bundle', 'bundle.json', '--timeout', '2', '--json'], c.io, reading, 2_000);
    expect(code).toBe(1);
    const report = JSON.parse(c.out.join('')) as { ok: boolean; checks: { name: string; ok: boolean }[]; children: { subject: string; ok: boolean; error?: string }[] };
    expect(report.ok).toBe(false);
    expect(report.checks.find((x) => x.name === 'checked in under 2 s')?.ok).toBe(false);
    // Every item was started, and every one of them ran out of time on the node.
    expect(report.children.length).toBeGreaterThan(0);
    expect(report.children.every((ch) => !ch.ok)).toBe(true);
    expect(node.calls.filter((n) => n !== 'getConsensusStatus').length).toBeGreaterThan(0);
  }, 90_000);
});
