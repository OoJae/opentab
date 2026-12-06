/**
 * `verify demo` and `verify agents` end by `--timeout` plus a second's grace whatever the node or a
 * host does, report what they could not check as "not checked", and leave nothing running:
 *
 * - the hard cut, on a fake clock: an item, a request or a step that never ends (runPool,
 *   retryHttp, the card fetch and the check-badge over it);
 * - real transports: the verify kit's reads over a web-sdk gRPC client against a local HTTP/2 node
 *   that never answers, stalls mid-message, answers after the deadline or resets every connection
 *   (every item not checked, every stream reset at the deadline, no attempt started after it); the
 *   live environment against a node whose TLS handshake never completes (its connection closed when
 *   the command ends); and the process entry (src/bin.ts) in a process of its own, which exits as
 *   soon as its output is out;
 * - a process that did not run for a while (a laptop that slept mid-run): the report says so, rather
 *   than only that the reads ran out of time.
 */
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { constants } from 'node:http2';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ConcordiumGRPCNodeClient, credentials } from '@concordium/web-sdk/nodejs';
import { utf8 } from '@opentab/codec';
import { closeGrpcClient, ReadRetryExhaustedError, testnetClientOptions } from '@opentab/registry';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runCli } from '../src/cli.js';
import type { CommandEnv, VerifyChainOptions } from '../src/commands/env.js';
import type { cliConfig } from '../src/config.js';
import { CliError } from '../src/errors.js';
import { type CliIo, watchStalls } from '../src/io.js';
import { fetchCard } from '../src/liveCards.js';
import { liveEnv } from '../src/live.js';
import type { Report } from '../src/report.js';
import { NodeAgentRegistry } from '../src/verify/agentReads.js';
import { verifyAgents } from '../src/verify/agents.js';
import { listedAgents } from '../src/verify/agentList.js';
import { DEADLINE_GRACE_MS, OutOfTimeError, ranOutOfTime } from '../src/verify/deadline.js';
import { verifyDemo } from '../src/verify/demo.js';
import { GrpcVerifyChain } from '../src/verify/grpc.js';
import { hostedCheckBadge } from '../src/verify/hostedBadge.js';
import { ATTEMPT_CUT_SLACK_MS, retryHttp } from '../src/verify/httpRetry.js';
import { type PoolTask, runPool } from '../src/verify/pool.js';
import { h2Node, type H2Mode, tcpBlackHole, waitFor } from './stuckNode.js';
import { makeWorld } from './world.js';

const CLI = path.resolve(import.meta.dirname, '..');
const TSX_CLI = createRequire(import.meta.url).resolve('tsx/cli');

const cleanups: (() => Promise<unknown> | unknown)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const c of cleanups.splice(0).reverse()) await c();
});

const passing = (subject: string): Report => ({ subject, ok: true, checks: [{ name: 'checked', ok: true, detail: '' }], facts: {}, children: [] });

/** What a node read cut at its deadline throws in the CLI (grpc.ts's verifyRead). */
const cutRead = (label: string): CliError => {
  const cause = new ReadRetryExhaustedError({ label, attempts: 1, elapsedMs: 2_000, budgetMs: 2_000, outOfTime: true, last: undefined, cutInFlight: true });
  return new CliError('node_unavailable', cause.message, { cause });
};

const detailOf = (r: Report): string | undefined => r.checks[0]?.detail;

describe('runPool: the hard cut', () => {
  it('abandons an item still running a second after the deadline, and reports what it could not check', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const startedAt = Date.now();
    const tasks: PoolTask[] = [
      { subject: 'quick', run: async () => passing('quick') },
      // Waits on something that ignores the deadline.
      { subject: 'stuck', run: () => new Promise<Report>(() => undefined) },
      // Its read is cut at the deadline (here a little after, as on a loaded machine).
      { subject: 'cut', run: () => new Promise<Report>((_resolve, reject) => setTimeout(() => reject(cutRead('getBlockInfo 0a1b…')), 2_100)) },
      { subject: 'late', run: async () => passing('late') },
    ];
    let done = false;
    const pool = runPool(tasks, { concurrency: 2, deadlineMs: 2_000, startedAt, now: Date.now }).then((r) => ((done = true), r));
    await vi.advanceTimersByTimeAsync(2_000 + DEADLINE_GRACE_MS - 1);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const { results, timedOut } = await pool;
    expect(results.map((r) => [r.subject, r.ok, detailOf(r)])).toEqual([
      ['quick', true, ''],
      ['stuck', false, 'not checked: still running at the 2 s limit, abandoned'],
      ['cut', false, 'not checked: getBlockInfo 0a1b…: out of time after 1 attempt in 2.0 s (2 s allowed); the last attempt got no answer'],
      ['late', false, 'not checked: over the 2 s limit'],
    ]);
    expect(timedOut).toBe(3);
  });

  it('still fails an item for what it read before the deadline', async () => {
    const { results, timedOut } = await runPool([{ subject: 'refused', run: () => Promise.reject(new CliError('chain_unreadable', 'tab_bureau.tabOf view failed')) }], {
      concurrency: 1,
      deadlineMs: 60_000,
      startedAt: Date.now(),
      now: Date.now,
    });
    expect(results.map(detailOf)).toEqual(['tab_bureau.tabOf view failed']);
    expect(timedOut).toBe(0);
  });

  it('fails an item for an answer that came after the deadline, and does not count it as not checked', async () => {
    let t = 0;
    const tasks: PoolTask[] = [
      { subject: 'cut', run: async () => Promise.reject(new OutOfTimeError('card at https://scout.opentab.example/card.json: no answer within 1.9 s; out of time after 1 attempt in 2.0 s')) },
      // The node's answer, read just after the deadline: an answer, not a read that ran out of time.
      { subject: 'refused late', run: async () => ((t = 2_100), Promise.reject(new CliError('chain_unreadable', 'tab_bureau.tabOf view failed'))) },
    ];
    const { results, timedOut } = await runPool(tasks, { concurrency: 2, deadlineMs: 2_000, startedAt: 0, now: () => t });
    expect(results.map(detailOf)).toEqual([
      'not checked: card at https://scout.opentab.example/card.json: no answer within 1.9 s; out of time after 1 attempt in 2.0 s',
      'tab_bureau.tabOf view failed',
    ]);
    expect(timedOut).toBe(1);
  });

  it('does not cut while the clock the command measures itself with has not reached the cut', async () => {
    // A test clock frozen at the deadline: the real timer fires, reads the clock, and waits on.
    const startedAt = 1_000_000;
    let release: (r: Report) => void = () => undefined;
    const pool = runPool([{ subject: 'slow', run: () => new Promise<Report>((resolve) => (release = resolve)) }], { concurrency: 1, deadlineMs: 2_000, startedAt, now: () => startedAt + 2_000, graceMs: 20 });
    await new Promise((r) => setTimeout(r, 100));
    release(passing('slow'));
    expect((await pool).results.map((r) => r.ok)).toEqual([true]);
  });
});

describe('retryHttp, the card fetch and the check-badge: the hard cut', () => {
  it('abandons an attempt that does not end at its time limit, aborting its signal, and stops at the deadline', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const startedAt = Date.now();
    const signals: AbortSignal[] = [];
    const limits: number[] = [];
    let outcome: unknown;
    void retryHttp<string>(
      (timeoutMs, signal) => {
        limits.push(timeoutMs);
        signals.push(signal);
        return new Promise(() => undefined);
      },
      { deadlineAt: startedAt + 10_000, attemptTimeoutMs: 4_000, random: () => 0 },
    ).then((r) => (outcome = r));
    await vi.advanceTimersByTimeAsync(4_000 + ATTEMPT_CUT_SLACK_MS - 1);
    expect(signals.map((s) => s.aborted)).toEqual([false]);
    await vi.advanceTimersByTimeAsync(1);
    expect(signals.map((s) => s.aborted)).toEqual([true]);
    await vi.advanceTimersByTimeAsync(20_000);
    // 4.25 s, a wait of 0.5 s, 4.25 s; the next wait would reach the deadline.
    expect(outcome).toEqual({ ok: false, attempts: 2, error: 'no answer within 4.0 s; out of time after 2 attempts in 9.0 s', outOfTime: true, unavailable: true });
    expect(limits).toEqual([4_000, 4_000]);
    expect(signals.every((s) => s.aborted)).toBe(true);
  });

  it('cuts an attempt given only the time left at the deadline plus the slack', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const startedAt = Date.now();
    let endedAt = 0;
    void retryHttp<string>(() => new Promise(() => undefined), { deadlineAt: startedAt + 3_000, attemptTimeoutMs: 15_000 }).then(() => (endedAt = Date.now()));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(endedAt - startedAt).toBe(3_000 + ATTEMPT_CUT_SLACK_MS);
    expect(ATTEMPT_CUT_SLACK_MS).toBeLessThan(DEADLINE_GRACE_MS);
  });

  it('the hosted check-badge ends by the deadline when fetch ignores its signal, and aborts the request', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const startedAt = Date.now();
    const signals: AbortSignal[] = [];
    const deaf = (async (_url: string | URL | Request, init?: RequestInit) => {
      if (init?.signal) signals.push(init.signal);
      return new Promise<Response>(() => undefined);
    }) as typeof fetch;
    let error: unknown;
    void hostedCheckBadge(deaf, 1492n, { deadlineAt: startedAt + 5_000, random: () => 0, timeoutSignal: () => new AbortController().signal }).catch((e: unknown) => (error = e));
    await vi.advanceTimersByTimeAsync(5_000 + ATTEMPT_CUT_SLACK_MS);
    // Named by its URL, and thrown as out of time: its agent is "not checked".
    expect(error).toBeInstanceOf(OutOfTimeError);
    expect(ranOutOfTime(error)).toBe(true);
    expect((error as Error).message).toMatch(/^https:\/\/[^ ]+\/v1\/check-badge\/[1-9A-HJ-NP-Za-km-z]+\?network=testnet: no answer within 5\.0 s; out of time after 1 attempt in 5\.3 s$/);
    expect(signals.length).toBe(1);
    expect(signals[0]?.aborted).toBe(true);
  });

  it('the card fetch ends by the deadline when the GET ignores its time limit, and aborts it', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const startedAt = Date.now();
    const signals: AbortSignal[] = [];
    let result: unknown;
    void fetchCard('https://scout.opentab.example/card.json', {
      deadlineAt: startedAt + 5_000,
      random: () => 0,
      get: (_url, _timeoutMs, signal) => (signals.push(signal), new Promise(() => undefined)),
    }).then((r) => (result = r));
    await vi.advanceTimersByTimeAsync(5_000 + ATTEMPT_CUT_SLACK_MS);
    expect(result).toEqual({ ok: false, error: 'no answer within 5.0 s; out of time after 1 attempt in 5.3 s', outOfTime: true });
    expect(signals.map((s) => s.aborted)).toEqual([true]);
  });
});

/** A web-sdk client with the live client's options over a local plaintext node. */
function localClient(port: number): ConcordiumGRPCNodeClient {
  const client = new ConcordiumGRPCNodeClient('127.0.0.1', port, credentials.createInsecure(), testnetClientOptions(30_000));
  cleanups.push(() => closeGrpcClient(client));
  return client;
}

async function localNode(mode: H2Mode) {
  const node = await h2Node(mode, 3_000);
  cleanups.push(() => node.close());
  return node;
}

describe('the verify kit over a real gRPC transport, against a node that does not answer properly', () => {
  const deadlineMs = 1_500;
  const STREAM_TRANSIT_MS = 50;

  it.each(['silent', 'stall', 'late'] as const)('%s: every item is not checked, the command ends by the deadline plus the grace, and every stream is reset at the deadline', async (mode) => {
    const node = await localNode(mode);
    const w = makeWorld();
    const startedAt = Date.now();
    const chain = new GrpcVerifyChain(localClient(node.port), w.ctx.bureau, { retry: { deadlineAt: startedAt + deadlineMs } });
    const r = await verifyDemo({ ...w.ctx, chain }, w.bundle(), { deadlineMs, startedAt });
    expect(Date.now() - startedAt).toBeLessThan(deadlineMs + DEADLINE_GRACE_MS);
    expect(r.ok).toBe(false);
    expect(r.children.length).toBeGreaterThan(0);
    for (const child of r.children) expect(detailOf(child)).toMatch(/^not checked: (over the 1\.5 s limit$|.*(out of time|no time left))/);
    expect(r.facts['not checked in time']).toBe(`${r.children.length} of ${r.children.length}`);
    expect(r.checks.find((c) => c.name === 'checked in under 1.5 s')?.detail).toMatch(/^\d+\.\d s; \d+ items not checked in time: the node or a host was slow; run it again, or allow more time with --timeout 3$/);
    // Every call the node took was reset by the client when its read was given up, not left open
    // until the client's 30 s deadline (or, for `late`, until the node's answer 3 s in).
    await waitFor(() => node.streams.every((s) => s.closedAt !== undefined), 2_000);
    expect(node.streams.length).toBeGreaterThan(0);
    for (const s of node.streams) {
      expect(s.rstCode).toBe(constants.NGHTTP2_CANCEL);
      expect(s.closedAt! - startedAt).toBeLessThan(deadlineMs + DEADLINE_GRACE_MS);
    }
  });

  it('reset: reads are retried until the deadline, never started after it', async () => {
    const node = await localNode('reset');
    const w = makeWorld();
    const startedAt = Date.now();
    const chain = new GrpcVerifyChain(localClient(node.port), w.ctx.bureau, { retry: { deadlineAt: startedAt + deadlineMs } });
    const r = await verifyDemo({ ...w.ctx, chain }, w.bundle(), { deadlineMs, startedAt });
    expect(Date.now() - startedAt).toBeLessThan(deadlineMs + DEADLINE_GRACE_MS);
    expect(r.ok).toBe(false);
    for (const child of r.children) expect(detailOf(child)).toMatch(/^not checked: (over the 1\.5 s limit$|.*(out of time|no time left))/);
    expect(chain.retries()).toBeGreaterThan(0);
    // The node records a stream when it arrives, a moment after the client started it (the retry
    // starts a read only while time is left), so allow the transit; a read started after a retry
    // wait (at least 250 ms) would still fail this.
    for (const s of node.streams) expect(s.openedAt - startedAt).toBeLessThanOrEqual(deadlineMs + STREAM_TRANSIT_MS);
  });

  it('verify agents: a registry that never answers leaves every agent not checked by the deadline', async () => {
    const node = await localNode('silent');
    const startedAt = Date.now();
    const registry = new NodeAgentRegistry(localClient(node.port), { retry: { deadlineAt: startedAt + deadlineMs } });
    const unused = (): never => {
      throw new Error('not reached');
    };
    const agents = listedAgents();
    const r = await verifyAgents({ registry, fetchCard: unused, checkBadge: unused }, agents, { deadlineMs, startedAt });
    expect(Date.now() - startedAt).toBeLessThan(deadlineMs + DEADLINE_GRACE_MS);
    expect(r.children.map((c) => detailOf(c)?.startsWith('not checked: '))).toEqual(agents.map(() => true));
    expect(r.facts['not checked in time']).toBe(`${agents.length} of ${agents.length}`);
    await waitFor(() => node.streams.every((s) => s.closedAt !== undefined), 2_000);
    expect(node.streams.every((s) => s.rstCode === constants.NGHTTP2_CANCEL)).toBe(true);
  });
});

/** The process I/O, with `bundle` as the only file; records when the command started (its first `now()`). */
function processLike(env: Record<string, string>, bundle?: string) {
  const out: string[] = [];
  const err: string[] = [];
  const clock = { startedAt: undefined as number | undefined };
  const io: CliIo = {
    stdout: (t) => void out.push(t),
    stderr: (t) => void err.push(t),
    env,
    readFile: async (p) => {
      if (p !== 'bundle.json' || bundle === undefined) throw Object.assign(new Error(`ENOENT ${p}`), { code: 'ENOENT' });
      return utf8(bundle);
    },
    writeFile: async () => {
      throw new Error('no writes in this test');
    },
    fetch: (async () => {
      throw new Error('no network in this test');
    }) as typeof fetch,
    now: () => {
      const t = Date.now();
      clock.startedAt ??= t;
      return t;
    },
    prompt: async () => '',
  };
  return { io, out, err, clock };
}

describe('the live environment against a node whose TLS handshake never completes', () => {
  it.each([
    ['verify demo', ['verify', 'demo', '--bundle', 'bundle.json']],
    ['verify agents', ['verify', 'agents']],
  ])('%s fails by --timeout plus the grace, naming the read', async (_name, argv) => {
    const hole = await tcpBlackHole();
    cleanups.push(() => hole.close());
    // `localhost`: grpc-js refuses to put an IP address in the TLS server name.
    const c = processLike({ OPENTAB_GRPC_HOST: 'localhost', OPENTAB_GRPC_PORT: String(hole.port) }, JSON.stringify(makeWorld().bundle()));
    const code = await runCli([...argv, '--timeout', '2'], c.io, liveEnv);
    expect(Date.now() - (c.clock.startedAt ?? 0)).toBeLessThan(2_000 + DEADLINE_GRACE_MS);
    expect(code).toBe(1);
    // The read's share of the 2 s depends on how long loading the node client took (load).
    expect(c.err.join('')).toMatch(/^opentab: node_unavailable: getConsensusStatus: out of time after 1 attempt in \d+\.\d s \(\d+(\.\d)? s allowed\); the last attempt got no answer\n$/);
    // The node took the connection. grpc-js does not end a TLS handshake in progress when its
    // channel closes (it has no handshake timeout), so this socket outlives the command in a
    // process that stays up; the process entry exits regardless (below).
    expect(hole.sockets.length).toBeGreaterThan(0);
  }, 30_000);
});

describe('the process entry', () => {
  it('exits as soon as its output is out, with a node that never answers', async () => {
    const hole = await tcpBlackHole();
    cleanups.push(() => hole.close());
    const dir = await mkdtemp(path.join(tmpdir(), 'opentab-deadline-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'bundle.json');
    await writeFile(file, JSON.stringify(makeWorld().bundle()));
    // How long tsx takes to start on a loaded machine is not under test (pipe.test.ts): the time
    // from the output to the exit is.
    const child = spawn(process.execPath, [TSX_CLI, 'src/bin.ts', 'verify', 'demo', '--bundle', file, '--timeout', '3'], {
      cwd: CLI,
      env: { PATH: process.env['PATH'] ?? '', HOME: process.env['HOME'] ?? '', OPENTAB_GRPC_HOST: 'localhost', OPENTAB_GRPC_PORT: String(hole.port) },
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 170_000,
      killSignal: 'SIGKILL',
    });
    let stderr = '';
    let outputAt: number | undefined;
    child.stdout.on('data', () => void (outputAt ??= Date.now()));
    child.stderr.on('data', (d: Buffer) => {
      outputAt ??= Date.now();
      stderr += d.toString();
    });
    const code = await new Promise<number | null>((resolve, reject) => {
      child.on('error', reject);
      child.on('exit', (c) => resolve(c));
    });
    const exitedAt = Date.now();
    expect(code, stderr).toBe(1);
    // Under load starting the command and loading the node client can take most of the 3 s, so the
    // read gets what is left (or none), or a step is still loading at the deadline: the code and
    // the exit are under test, not which of them it was.
    expect(stderr).toMatch(/^opentab: (node_unavailable: getConsensusStatus: |timeout: no result within the 3 s limit while )/);
    expect(exitedAt - outputAt!).toBeLessThan(2_000);
  }, 180_000);
});

describe('a process that did not run for a while (the machine slept)', () => {
  it('watchStalls measures the longest span its timer could not run', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    const watch = watchStalls();
    await vi.advanceTimersByTimeAsync(3_000);
    // Asleep: the wall clock moves on, no timer runs; the first tick after waking is late by it.
    vi.setSystemTime(Date.now() + 1_054_000);
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(watch.stop()).toBe(1_054_000);
    expect(watchStalls().stop()).toBe(0);
  });

  function stalledEnv(world: ReturnType<typeof makeWorld> | null, stalledMs: number) {
    const c = processLike({}, JSON.stringify(makeWorld().bundle()));
    const io: CliIo = { ...c.io, watchStalls: () => ({ stop: () => stalledMs }) };
    const makeEnv = (cio: CliIo, config: ReturnType<typeof cliConfig>): CommandEnv => ({
      io: cio,
      config: world === null ? config : { ...config, anchorAccount: world.ctx.anchorAccount, drpAnchorAccounts: [world.ctx.anchorAccount] },
      verifyChain: async (_opts?: VerifyChainOptions) => {
        if (world !== null) return world.chain;
        const cause = new ReadRetryExhaustedError({
          label: 'getConsensusStatus',
          attempts: 1,
          elapsedMs: 1_060_200,
          budgetMs: 60_000,
          outOfTime: true,
          last: Object.assign(new Error('read ECONNRESET'), { code: 'UNAVAILABLE' }),
        });
        throw new CliError('node_unavailable', cause.message, { cause });
      },
      agentRegistry: async () => {
        throw new Error('not used');
      },
      indexer: () => null,
      onboardChain: async () => {
        throw new Error('not used');
      },
      mcp: async () => null,
      settler: () => ({ settle: async () => null }),
      cardFetcher: () => ({ fetch: async () => ({ ok: false as const, error: 'not used' }) }),
      close: async () => undefined,
    });
    return { ...c, io, makeEnv };
  }

  const PAUSED = 'this process did not run for 1054 s during the check (the machine slept, or the process was suspended)';

  it('says in the report that the process did not run, when it did not for 5 s or more', async () => {
    const w = makeWorld();
    const slept = stalledEnv(w, 1_054_000);
    expect(await runCli(['verify', 'demo', '--bundle', 'bundle.json', '--json'], slept.io, slept.makeEnv)).toBe(0);
    // A run that passed: the pause is only said, nothing ran out of time.
    expect((JSON.parse(slept.out.join('')) as Report).facts['process paused']).toBe(PAUSED);
    const busy = stalledEnv(makeWorld(), 4_000);
    expect(await runCli(['verify', 'demo', '--bundle', 'bundle.json', '--json'], busy.io, busy.makeEnv)).toBe(0);
    expect((JSON.parse(busy.out.join('')) as Report).facts['process paused']).toBeUndefined();
  });

  it('says that the pause made items run out of time, when some were not checked', async () => {
    const w = makeWorld();
    const cut = cutRead('getBlockItemStatus 0a1b2c3d4e5f…');
    w.chain.transaction = () => Promise.reject(cut);
    const slept = stalledEnv(w, 1_054_000);
    expect(await runCli(['verify', 'demo', '--bundle', 'bundle.json', '--json'], slept.io, slept.makeEnv)).toBe(1);
    const report = JSON.parse(slept.out.join('')) as Report;
    expect(report.facts['not checked in time']).toBeDefined();
    expect(report.facts['process paused']).toBe(`${PAUSED}: what was in flight then ran out of time; run it again`);
  });

  it('adds the same note to the error of a command that failed before its items', async () => {
    const slept = stalledEnv(null, 1_054_000);
    expect(await runCli(['verify', 'demo', '--bundle', 'bundle.json'], slept.io, slept.makeEnv)).toBe(1);
    expect(slept.err.join('')).toBe(
      `opentab: node_unavailable: getConsensusStatus: out of time after 1 attempt in 1060.2 s (60 s allowed); last error: read ECONNRESET (UNAVAILABLE); ${PAUSED}: what was in flight then ran out of time; run it again\n`,
    );
  });
});
