/**
 * The process entry's chain reads before it serves (`src/main.ts`): the testnet genesis check and
 * the seller's registration wait out the public node's HTTP 429 and slow spells (startupRead from
 * @opentab/registry), and fail at once on another network or an unregistered seller. Importing the
 * module does not start the gate; started as the entry (`tsx src/main.ts`), it runs.
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SellerView } from '@opentab/codec';
import { ReadRetryExhaustedError, retryLogFields, TESTNET_GENESIS, WrongNetworkError } from '@opentab/registry';
import { afterEach, describe, expect, it } from 'vitest';
import { checkExactFloor, checkOwnCard, main, type MainDeps, startupChecks } from '../src/main.js';
import { EXACT_FLOOR_MICRO_EUR, exactFloorMicroCcd } from '../src/index.js';
import { type Fixture, fixture } from './helpers.js';

type Grpc = Parameters<typeof startupChecks>[0];
type Status = Awaited<ReturnType<Grpc['getConsensusStatus']>>;

/** How the public node's HTTP 429 reaches a gRPC client. */
const rateLimited = (): Error => Object.assign(new Error('14 UNAVAILABLE: Received HTTP status code 429'), { code: 'UNAVAILABLE' });

/** A node whose first `failures` answers are 429s, then its genesis. */
function node(failures: number, genesis = TESTNET_GENESIS): { client: Grpc; calls: () => number } {
  let calls = 0;
  return {
    calls: () => calls,
    client: {
      getConsensusStatus: async () => {
        calls++;
        if (calls <= failures) throw rateLimited();
        return { genesisBlock: { buffer: Uint8Array.from(Buffer.from(genesis, 'hex')) } } as unknown as Status;
      },
    },
  };
}

const SELLER = { wallet: new Uint8Array(32).fill(7) } as unknown as SellerView;

/** A bureau whose sellerOf fails `failures` times, then answers `seller`. */
function bureau(failures: number, seller: SellerView | null = SELLER) {
  let calls = 0;
  return {
    calls: () => calls,
    sellerOf: async (_token: bigint): Promise<SellerView | null> => {
      calls++;
      // GrpcBureauReader wraps a failed invocation in a BureauReadError carrying the node's message.
      if (calls <= failures) throw new Error('tab_bureau.sellerOf: invocation failed: 14 UNAVAILABLE: Received HTTP status code 429');
      return seller;
    },
  };
}

/** A fake clock for the retry waits. */
function clock() {
  let t = 0;
  return { now: () => t, sleep: async (ms: number) => void (t += ms) };
}

describe('tab-gate startup reads', () => {
  it('waits out 429s on the genesis check and the seller read, logging each retry', async () => {
    const c = clock();
    const n = node(2);
    const b = bureau(1);
    const logged: string[] = [];
    const seller = await startupChecks(n.client, b, 77n, (r) => logged.push(retryLogFields(r).read), { now: c.now, sleep: c.sleep, random: () => 0 });
    expect(seller).toBe(SELLER);
    expect([n.calls(), b.calls()]).toEqual([3, 2]);
    expect(logged).toEqual(['testnet genesis check', 'testnet genesis check', 'sellerOf 77']);
  });

  it('fails at once on another network, and gives up on a node that never answers', async () => {
    const c = clock();
    const wrong = node(0, '00'.repeat(32));
    await expect(startupChecks(wrong.client, bureau(0), 77n, undefined, { now: c.now, sleep: c.sleep })).rejects.toBeInstanceOf(WrongNetworkError);
    expect(wrong.calls()).toBe(1);
    const dead = node(1_000);
    const err = await startupChecks(dead.client, bureau(0), 77n, undefined, { now: c.now, sleep: c.sleep, random: () => 1 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ReadRetryExhaustedError);
    expect((err as Error).message).toMatch(/^testnet genesis check: /);
  });

  it('refuses to start for a seller token the bureau does not know, without retrying the answer', async () => {
    const c = clock();
    const b = bureau(0, null);
    await expect(startupChecks(node(0).client, b, 77n, undefined, { now: c.now, sleep: c.sleep })).rejects.toThrow(/seller token 77 is not registered/);
    expect(b.calls()).toBe(1);
  });
});

describe('the exact price floor (EUR 0.05 at the chain rate)', () => {
  // microGTUPerEuro read from the testnet node on 25 Nov 2026: about 418.37 CCD per EUR.
  const RATE_25_NOV = { numerator: 11_331_806_909_088_137_216n, denominator: 27_085_609_807n };

  it('converts EUR 0.05 to microCCD at the chain rate, rounding up', () => {
    expect(EXACT_FLOOR_MICRO_EUR).toBe(50_000n);
    expect(exactFloorMicroCcd(RATE_25_NOV)).toBe(20_918_501n);
    expect(exactFloorMicroCcd({ numerator: 400_000_000n, denominator: 1n })).toBe(20_000_000n);
    expect(exactFloorMicroCcd({ numerator: 400_000_001n, denominator: 1n })).toBe(20_000_001n);
    expect(() => exactFloorMicroCcd({ numerator: 1n, denominator: 0n })).toThrow(RangeError);
  });

  it('warns about a price under the floor, never refuses to start, and says when the rate cannot be read', async () => {
    const lines: { level: string; msg: string; fields?: Record<string, unknown> }[] = [];
    const log = (level: 'info' | 'warn' | 'error', msg: string, fields?: Record<string, unknown>) => void lines.push({ level, msg, ...(fields === undefined ? {} : { fields }) });
    const chain = { getBlockChainParameters: async () => ({ microGTUPerEuro: RATE_25_NOV }) };
    await checkExactFloor(chain, 20_000_000n, log);
    await checkExactFloor(chain, 25_000_000n, log);
    await checkExactFloor({ getBlockChainParameters: async () => Promise.reject(new Error('14 UNAVAILABLE')) }, 25_000_000n, log);
    expect(lines.map((l) => [l.level, l.fields?.['floorMicroCcd'] ?? null])).toEqual([
      ['warn', '20918501'],
      ['info', '20918501'],
      ['warn', null],
    ]);
    expect(lines[0]?.msg).toMatch(/under the EUR 0.05 floor/);
    expect(lines[2]?.msg).toMatch(/could not be read/);
  });

  it('warns about 25 CCD and passes 30 CCD at the 6 Dec 2026 rate', async () => {
    // microGTUPerEuro read from the testnet node on 6 Dec 2026: about 525.74 CCD per EUR.
    const rate = { numerator: 10_749_997_986_781_069_312n, denominator: 20_447_514_283n };
    expect(exactFloorMicroCcd(rate)).toBe(26_286_809n);
    const levels: string[] = [];
    const log = (level: 'info' | 'warn' | 'error') => void levels.push(level);
    const chain = { getBlockChainParameters: async () => ({ microGTUPerEuro: rate }) };
    await checkExactFloor(chain, 25_000_000n, log);
    await checkExactFloor(chain, 30_000_000n, log);
    expect(levels).toEqual(['warn', 'info']);
  });
});

describe('the own card check at start', () => {
  const URL_ = 'https://api.seller.example/.well-known/ccd-tab/handshake';
  const card = (json: unknown) => ({ verifiedCard: async (tokenId: bigint) => ({ tokenId, json }) });

  it('says at start whether handshakes will be refused for the card, without refusing to start', async () => {
    const lines: { level: string; msg: string }[] = [];
    const log = (level: 'info' | 'warn' | 'error', msg: string) => void lines.push({ level, msg });
    await checkOwnCard(card({ supportedInterfaces: [{ url: 'https://api.seller.example/a2a/v1' }] }), 77n, URL_, log);
    await checkOwnCard(card({ url: 'https://clone.example/a2a/v1' }), 77n, URL_, log);
    await checkOwnCard({ verifiedCard: async () => null }, 77n, URL_, log);
    await checkOwnCard({ verifiedCard: async () => Promise.reject(new Error('DNS_FAILED')) }, 77n, URL_, log);
    const signedBadly = { supportedInterfaces: [{ url: 'https://api.seller.example/a2a/v1' }] };
    await checkOwnCard({ verifiedCard: async (tokenId) => ({ tokenId, json: signedBadly, signature: { status: 'invalid', reason: 'signature 0: key_revoked' } }) }, 77n, URL_, log);
    expect(lines.map((l) => l.level)).toEqual(['info', 'error', 'error', 'warn', 'error']);
    expect(lines[1]?.msg).toMatch(/url_not_in_card/);
    expect(lines[2]?.msg).toMatch(/card_unavailable/);
    expect(lines[4]?.msg).toMatch(/card_signature_invalid/);
  });
});

describe('tab-gate process entry', () => {
  it('runs when started as the container does (`tsx src/main.ts`): with no configuration it fails at once', async () => {
    // Importing the module (above) starts nothing; started as the entry, it reads the environment.
    const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    // tsx is a devDependency of the workspace root only (the image runs it from there too), so a
    // clean install has no services/tab-gate/node_modules/.bin/tsx.
    const tsx = path.resolve(dir, '..', '..', 'node_modules', '.bin', 'tsx');
    // The exit status and the message prove it: no configuration fails before any I/O. How long tsx
    // takes to start is not under test (a loaded machine can take a minute to compile the imports),
    // so the kill only guards against a hang, just inside the test's own timeout, and the child runs
    // without blocking this worker (spawnSync stalled it for as long as the start took).
    const child = spawn(tsx, ['src/main.ts'], {
      cwd: dir,
      env: { PATH: process.env['PATH'] ?? '', HOME: process.env['HOME'] ?? '' },
      stdio: ['ignore', 'ignore', 'pipe'],
      timeout: 170_000,
      killSignal: 'SIGKILL',
    });
    const err: Buffer[] = [];
    child.stderr.on('data', (d: Buffer) => void err.push(d));
    const [code, signal] = await new Promise<[number | null, NodeJS.Signals | null]>((resolve, reject) => {
      child.on('error', reject);
      child.on('close', (c, s) => resolve([c, s]));
    });
    expect(signal).toBeNull();
    expect(code).toBe(1);
    expect(Buffer.concat(err).toString('utf8')).toMatch(/^tab-gate failed to start: invalid configuration: /);
  }, 180_000);
});

describe('tab-gate main()', () => {
  const ENV = {
    PUBLIC_URL: 'https://api.seller.example',
    UPSTREAM_URL: 'http://127.0.0.1:9',
    SELLER_TOKEN: '77',
    BUREAU: '<5150,0>',
    PRICES: '{"GET /v1/quote": "1000"}',
    FACILITATOR_URL: 'http://127.0.0.1:9',
    HOST: '127.0.0.1',
    PORT: '8403',
  };

  let f: Fixture | undefined;
  afterEach(async () => {
    await f?.close();
    f = undefined;
  });

  /** main() over the fixture's gate; every outside effect is recorded in `events` instead of happening. */
  async function run(recover: () => Promise<{ epoch: bigint; released: number }>) {
    f = await fixture();
    const gate = f.gate;
    const events: string[] = [];
    const logs: { level: string; msg: string; fields: Record<string, unknown> }[] = [];
    const signals = new Map<string, () => void>();
    let served: ((request: Request) => Response | Promise<Response>) | undefined;
    gate.engine.recover = async () => {
      events.push('recover');
      const r = await recover();
      events.push('recovered');
      return r;
    };
    gate.start = () => void events.push('start reporter');
    const deps: MainDeps = {
      env: ENV,
      log: (level, msg, fields = {}) => logs.push({ level, msg, fields }),
      build: async (env) => {
        events.push(`build ${env.sellerToken}`);
        return { gate, close: () => void events.push('close stores') };
      },
      serve: (options, listening) => {
        events.push(`serve ${options.hostname}:${options.port}`);
        served = options.fetch;
        listening({ port: options.port });
        return { close: (done) => void (events.push('server closed'), done?.()) };
      },
      onSignal: (signal, handler) => void signals.set(signal, handler),
      exit: (code) => void events.push(`exit ${code}`),
    };
    return { running: main(deps), events, logs, signals, served: () => served, gate };
  }

  it('recovers the receipt store before the server accepts requests', async () => {
    let finish!: () => void;
    const held = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const real = async () => {
      await held;
      return { epoch: 1n, released: 0 };
    };
    const r = await run(real);
    for (let i = 0; i < 50 && !r.events.includes('recover'); i++) await new Promise((resolve) => setTimeout(resolve, 1));
    // Recovery is running: nothing is served and the reporter has not started.
    expect(r.events).toEqual(['build 77', 'recover']);
    finish();
    await r.running;
    expect(r.events).toEqual(['build 77', 'recover', 'recovered', 'start reporter', 'serve 127.0.0.1:8403']);
    expect(r.served()).toBe(r.gate.app.fetch);
    expect(r.logs.map((l) => l.msg)).toEqual(['tab-gate listening']);
    // SIGTERM stops the gate, then closes the server, the stores and the process.
    r.signals.get('SIGTERM')?.();
    expect(r.events.slice(5)).toEqual(['server closed', 'close stores', 'exit 0']);
    expect([...r.signals.keys()].sort()).toEqual(['SIGINT', 'SIGTERM']);
  });

  it('logs the calls a previous process left in flight', async () => {
    const r = await run(async () => ({ epoch: 3n, released: 2 }));
    await r.running;
    expect(r.logs[0]).toEqual({ level: 'warn', msg: 'released calls a previous process left in flight', fields: { released: 2, epoch: '3' } });
  });

  it('does not serve when recovery fails', async () => {
    const r = await run(async () => {
      throw new Error('store unreadable');
    });
    await expect(r.running).rejects.toThrow('store unreadable');
    expect(r.events).toEqual(['build 77', 'recover']);
  });
});
