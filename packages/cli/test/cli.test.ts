import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { ed25519PublicKey, encodeExternalKeyId, evmAddress, fromHex, secp256k1KeyId, secp256k1PublicKey, sha256, toHex, utf8 } from '@opentab/codec';
import { buildAgentCard, encodeSetAgentUriParams, KeyFileOwnerSigner, localBadge, OnboardError, type SetAgentUriParams, sha256Hex } from '@opentab/onboard';
import { agentBadge } from '@opentab/registry';
import { describe, expect, it } from 'vitest';
import { parsePrices } from '../../../services/tab-gate/src/prices.js';
import { accountFor, bytes32, FakeChain, tempDir, walletExportFile } from '../../onboard/test/fakes.js';
import { runCli } from '../src/cli.js';
import type { CommandEnv, VerifyChainOptions } from '../src/commands/env.js';
import { EXIT_RUN_AGAIN } from '../src/commands/init.js';
import type { SettleRequest } from '../src/commands/tab.js';
import { allowedUrl, cliConfig, DEFAULT_EVIDENCE_URL, DEFAULT_WEB_URL } from '../src/config.js';
import { liveEnv } from '../src/live.js';
import { CliError } from '../src/errors.js';
import type { EventsOptions, IndexedBureauEvent } from '../src/indexer.js';
import type { CliIo } from '../src/io.js';
import { blockHash, makeWorld, OWNER } from './world.js';

interface Captured {
  io: CliIo;
  out: string[];
  err: string[];
  files: Map<string, Uint8Array>;
  written: Map<string, Uint8Array>;
}

function captureIo(env: Record<string, string> = {}, fetchImpl?: typeof fetch, answers: string[] = []): Captured {
  const out: string[] = [];
  const err: string[] = [];
  const files = new Map<string, Uint8Array>();
  const written = new Map<string, Uint8Array>();
  return {
    out,
    err,
    files,
    written,
    io: {
      stdout: (t) => void out.push(t),
      stderr: (t) => void err.push(t),
      env,
      readFile: async (p) => {
        const f = files.get(p);
        if (f === undefined) throw Object.assign(new Error(`ENOENT ${p}`), { code: 'ENOENT' });
        return f;
      },
      writeFile: async (p, b) => void written.set(p, b),
      fetch: fetchImpl ?? (async () => new Response('no network in tests', { status: 599 })),
      now: () => Date.parse('2026-11-19T12:00:00Z'),
      prompt: async () => answers.shift() ?? '',
    },
  };
}

interface EnvParts {
  world?: ReturnType<typeof makeWorld>;
  events?: IndexedBureauEvent[];
  onboardChain?: FakeChain;
  settled?: SettleRequest[];
  cardDir?: string;
  /** Records the options each verifyChain() call got. */
  chainOptions?: (VerifyChainOptions | undefined)[];
  /** Records the options of each indexer lookup. */
  indexerOptions?: (EventsOptions | undefined)[];
}

function envFactory(parts: EnvParts) {
  return (io: CliIo, config: ReturnType<typeof cliConfig>): CommandEnv => ({
    io,
    // The world's anchor account over the configuration, which stays lazy (each field read on use).
    config:
      parts.world === undefined
        ? config
        : (Object.create(config, { anchorAccount: { value: parts.world.ctx.anchorAccount }, drpAnchorAccounts: { value: [parts.world.ctx.anchorAccount] } }) as typeof config),
    verifyChain: async (opts?: VerifyChainOptions) => {
      parts.chainOptions?.push(opts);
      if (parts.world === undefined) throw new Error('no chain');
      return parts.world.chain;
    },
    agentRegistry: async () => {
      throw new Error('no agent registry');
    },
    indexer: () => (parts.events === undefined ? null : { events: async (_kind, _id, opts) => (parts.indexerOptions?.push(opts), parts.events ?? []) }),
    onboardChain: async () => {
      if (parts.onboardChain === undefined) throw new Error('no onboard chain');
      return parts.onboardChain;
    },
    mcp: async () => null,
    settler: () => ({
      settle: async (req) => {
        parts.settled?.push(req);
        return { cycle: 2, total: 9_000_000n, amount: 4_000_000n, acked: true, txHash: 'ab'.repeat(32) };
      },
    }),
    cardFetcher: () => ({
      fetch: async (url: string) => {
        const sha = /\/cards\/([0-9a-f]{64})\.json$/.exec(url)?.[1];
        if (sha === undefined || parts.cardDir === undefined) return { ok: false as const, error: 'HTTP 404' };
        try {
          return { ok: true as const, body: new Uint8Array(await fsp.readFile(path.join(parts.cardDir, `${sha}.json`))) };
        } catch {
          return { ok: false as const, error: 'HTTP 404' };
        }
      },
    }),
    close: async () => undefined,
  });
}

const text = (c: Captured): string => c.out.join('');

describe('usage', () => {
  it('prints help, refuses unknown commands and options with exit 2', async () => {
    const c = captureIo();
    expect(await runCli(['--help'], c.io, envFactory({}))).toBe(0);
    expect(text(c)).toMatch(/verify tx <hash>/);
    // The default bundle of `verify demo`, and the variable that changes it.
    expect(text(c)).toContain('verify agents [--token <id>] [--timeout <s>]');
    expect(text(c)).toContain(`OPENTAB_EVIDENCE_URL (default ${DEFAULT_EVIDENCE_URL})`);
    expect(text(c)).toMatch(/Environment \(only OPENTAB_ variables\): OPENTAB_EVIDENCE_URL \(the bundle of `verify demo` without\n--bundle;/);
    expect(text(c)).toContain('Every verify command ends by --timeout (default 60 s) from its start.');
    // Every variable the help names is OPENTAB_-prefixed.
    const env = text(c).slice(text(c).indexOf('Environment'));
    expect(env.match(/\b[A-Z][A-Z0-9_]*_[A-Z0-9_]+\b/g)?.filter((v) => !v.startsWith('OPENTAB_'))).toEqual([]);
    expect(await runCli([], captureIo().io, envFactory({}))).toBe(2);
    const bad = captureIo();
    expect(await runCli(['frobnicate'], bad.io, envFactory({}))).toBe(2);
    expect(bad.err.join('')).toMatch(/usage: unknown command frobnicate/);
    const opt = captureIo();
    expect(await runCli(['verify', 'tx', '--nope'], opt.io, envFactory({}))).toBe(2);
    const json = captureIo();
    expect(await runCli(['verify', 'tx', 'zz', '--json'], json.io, envFactory({ world: makeWorld() }))).toBe(2);
    expect(JSON.parse(json.err.join(''))).toEqual({ error: 'usage', message: 'the transaction must be a 64-hex-digit transaction hash' });
  });

  it('refuses a malformed hash or id before it reads the chain', async () => {
    // envFactory({}) has no chain: reading it would fail with `error: no chain`, exit 1.
    for (const args of [
      ['verify', 'tx', 'not-a-hash'],
      ['verify', 'settlement', 'ab'],
      ['verify', 'line', 'x', '--tx', 'ab'.repeat(32)],
      ['verify', 'line', '3', '--tx', 'zz'],
      ['verify', 'tab', '7', '--tx', 'ab'.repeat(32), '--settlement', 'zz'],
    ]) {
      const c = captureIo();
      expect(await runCli(args, c.io, envFactory({})), args.join(' ')).toBe(2);
      expect(c.err.join(''), args.join(' ')).toMatch(/^opentab: usage: /);
    }
  });

  it('refuses bad configuration when a command uses it', async () => {
    // `verify line` without --tx asks the indexer, so a bad OPENTAB_INDEXER_URL stops it (before
    // any network access); `verify tx` never reads it.
    const c = captureIo({ OPENTAB_INDEXER_URL: 'http://indexer.example' });
    expect(await runCli(['verify', 'line', '3'], c.io, liveEnv)).toBe(1);
    expect(c.err.join('')).toMatch(/bad_config: OPENTAB_INDEXER_URL must be https/);
    // Each variable is parsed when its field is read, not before.
    expect(() => cliConfig({ OPENTAB_GRPC_PORT: 'x' }).grpcPort).toThrow(/OPENTAB_GRPC_PORT must be a port number/);
    expect(() => cliConfig({ OPENTAB_BUREAU: 'x' }).bureau).toThrow(/OPENTAB_BUREAU/);
    expect(() => cliConfig({ OPENTAB_GRPC_PORT: 'x', OPENTAB_BUREAU: 'x', OPENTAB_NOTARY_URL: 'nope' })).not.toThrow();
    expect(cliConfig({ OPENTAB_BUREAU: '<5,0>', OPENTAB_INDEXER_URL: 'http://localhost:8080/' })).toMatchObject({ bureau: { index: 5n }, indexerUrl: 'http://localhost:8080' });
    expect(() => cliConfig({ OPENTAB_DRP_ANCHOR_ACCOUNTS: 'not-an-account' }).drpAnchorAccounts).toThrow(/OPENTAB_DRP_ANCHOR_ACCOUNTS must be a comma-separated list/);
    expect(() => cliConfig({ OPENTAB_DRP_ANCHOR_ACCOUNTS: ' , ' }).drpAnchorAccounts).toThrow(/OPENTAB_DRP_ANCHOR_ACCOUNTS/);
  });

  it('reads only OPENTAB_ variables: a PUBLIC_BASE_URL or *_URL another project set changes nothing', async () => {
    const foreign = { PUBLIC_BASE_URL: 'http://192.168.1.5:3000', INDEXER_URL: 'http://10.0.0.1', NOTARY_URL: 'x', FACILITATOR_URL: 'https://pay.other.example', KEYD_SOCKET: '/tmp/other.sock', KEYD_KEY_DIR: '/tmp/other', HOME: '/home/u' };
    expect({ ...cliConfig(foreign) }).toEqual({ ...cliConfig({ HOME: '/home/u' }) });
    expect(cliConfig(foreign)).toMatchObject({ publicBaseUrl: null, indexerUrl: null, notaryUrl: null, facilitatorUrl: null, evidenceUrl: DEFAULT_EVIDENCE_URL, webUrl: DEFAULT_WEB_URL, keydSocket: '/home/u/.opentab/run/keyd.sock', keydKeyDir: '/home/u/.opentab/keyd' });
    // So verify demo runs, and reads the default bundle (the CLI 0.1.3 stopped with bad_config).
    const w = makeWorld();
    const seen: string[] = [];
    const c = captureIo(foreign, (async (u: string | URL) => (seen.push(String(u)), new Response(utf8(JSON.stringify(w.bundle()))))) as typeof fetch);
    expect(await runCli(['verify', 'demo'], c.io, envFactory({ world: w })), c.err.join('')).toBe(0);
    expect(seen).toEqual([DEFAULT_EVIDENCE_URL]);
    // A bad variable of a command that is not run does not stop the one that is.
    const notary = captureIo({ OPENTAB_NOTARY_URL: 'http://notary.example' }, (async () => new Response(utf8(JSON.stringify(w.bundle())))) as typeof fetch);
    expect(await runCli(['verify', 'demo'], notary.io, envFactory({ world: w })), notary.err.join('')).toBe(0);
    const prefixed = cliConfig({ OPENTAB_PUBLIC_BASE_URL: 'https://web.opentab.example', OPENTAB_FACILITATOR_URL: 'https://pay.opentab.example/', OPENTAB_KEYD_SOCKET: '/run/k.sock', OPENTAB_KEYD_KEY_DIR: '/k' });
    expect(prefixed).toMatchObject({ webUrl: 'https://web.opentab.example', evidenceUrl: 'https://web.opentab.example/evidence/latest.json', facilitatorUrl: 'https://pay.opentab.example', keydSocket: '/run/k.sock', keydKeyDir: '/k' });
    // The first verify demo of this file loads the verify kit's modules: allow for a loaded machine.
  }, 30_000);

  it('accepts DRP-1 anchors from ANCHOR_DRP and ANCHOR by default, or from OPENTAB_DRP_ANCHOR_ACCOUNTS', () => {
    expect(cliConfig({}).drpAnchorAccounts).toEqual([
      '3mJWFAQpYYMSQLoTwWmGwNhBGSdL5XAaJYVwv7NnMuZmRgjE49',
      '4HT2tWdvyiZ4TcZ6WnCWJhs8Vid8PTREVvTh597b9aTaYXMGeo',
    ]);
    expect(cliConfig({ OPENTAB_DRP_ANCHOR_ACCOUNTS: '' }).drpAnchorAccounts).toEqual(cliConfig({}).drpAnchorAccounts);
    expect(
      cliConfig({ OPENTAB_DRP_ANCHOR_ACCOUNTS: ' 3mJWFAQpYYMSQLoTwWmGwNhBGSdL5XAaJYVwv7NnMuZmRgjE49 ,4HT2tWdvyiZ4TcZ6WnCWJhs8Vid8PTREVvTh597b9aTaYXMGeo' }).drpAnchorAccounts,
    ).toEqual(['3mJWFAQpYYMSQLoTwWmGwNhBGSdL5XAaJYVwv7NnMuZmRgjE49', '4HT2tWdvyiZ4TcZ6WnCWJhs8Vid8PTREVvTh597b9aTaYXMGeo']);
  });
});

describe('verify commands', () => {
  it('verify tx prints PASS and exits 0; --json is machine-readable', async () => {
    const w = makeWorld();
    const c = captureIo();
    expect(await runCli(['verify', 'tx', w.hashes.settle], c.io, envFactory({ world: w }))).toBe(0);
    expect(text(c)).toMatch(/^PASS tx /);
    expect(text(c)).toMatch(/PASS settlement/);
    const j = captureIo();
    expect(await runCli(['verify', 'settlement', w.hashes.settle, '--json'], j.io, envFactory({ world: w }))).toBe(0);
    expect(JSON.parse(text(j))).toMatchObject({ ok: true, facts: { tab: '7' } });
  });

  it('exits 1 when a check fails', async () => {
    const w = makeWorld();
    w.chain.balances.set(`13064:${blockHash(40)}`, 1n);
    const c = captureIo();
    expect(await runCli(['verify', 'settlement', w.hashes.settle], c.io, envFactory({ world: w }))).toBe(1);
    expect(text(c)).toMatch(/FAIL bureau holds 0 CCD after the block/);
  });

  it('refuses a node that is not testnet', async () => {
    const w = makeWorld();
    w.chain.genesisHex = '00'.repeat(32);
    const c = captureIo();
    expect(await runCli(['verify', 'tx', w.hashes.settle], c.io, envFactory({ world: w }))).toBe(1);
    expect(c.err.join('')).toMatch(/wrong_network/);
  });

  it('verify line and tab locate their transactions through the indexer, or take --tx', async () => {
    const w = makeWorld();
    const ev = (kind: IndexedBureauEvent['kind'], hash: string): IndexedBureauEvent => ({ kind, txHash: hash, blockHeight: '1', at: '2026-11-19T00:00:00Z', data: {} });
    const lineOut = captureIo({ OPENTAB_INDEXER_URL: 'https://indexer.opentab.example' });
    expect(await runCli(['verify', 'line', '3'], lineOut.io, envFactory({ world: w, events: [ev('LineOpened', w.hashes.openLine)] }))).toBe(0);
    const tabOut = captureIo();
    expect(await runCli(['verify', 'tab', '7'], tabOut.io, envFactory({ world: w, events: [ev('TabOpened', w.hashes.openTab), ev('TabSettled', w.hashes.settle)] }))).toBe(0);
    expect(text(tabOut)).toMatch(/PASS settlement/);
    const noIndexer = captureIo();
    expect(await runCli(['verify', 'line', '3'], noIndexer.io, envFactory({ world: w }))).toBe(2);
    expect(noIndexer.err.join('')).toMatch(/pass --tx/);
    const direct = captureIo();
    expect(await runCli(['verify', 'tab', '7', '--tx', w.hashes.openTab, '--settlement', w.hashes.settle], direct.io, envFactory({ world: w }))).toBe(0);
    const missing = captureIo();
    expect(await runCli(['verify', 'line', '3'], missing.io, envFactory({ world: w, events: [] }))).toBe(1);
    expect(missing.err.join('')).toMatch(/not_found/);
  });

  it('verify receipts reads a log file, offline or against the chain', async () => {
    const w = makeWorld();
    const c = captureIo();
    c.files.set('r.json', utf8(JSON.stringify(w.receipts)));
    expect(await runCli(['verify', 'receipts', 'r.json', '--offline'], c.io, envFactory({}))).toBe(0);
    expect(await runCli(['verify', 'receipts', 'r.json'], c.io, envFactory({ world: w }))).toBe(0);
    c.files.set('bad.json', utf8('{"format":"x"}'));
    const bad = captureIo();
    bad.files.set('bad.json', utf8('{"format":"x"}'));
    expect(await runCli(['verify', 'receipts', 'bad.json'], bad.io, envFactory({}))).toBe(1);
    expect(bad.err.join('')).toMatch(/bad_bundle/);
  });

  it('verify demo reads a bundle from a file, a URL, OPENTAB_EVIDENCE_URL, OPENTAB_PUBLIC_BASE_URL or the hosted default', async () => {
    const w = makeWorld();
    const json = utf8(JSON.stringify(w.bundle()));
    const file = captureIo();
    file.files.set('bundle.json', json);
    expect(await runCli(['verify', 'demo', '--bundle', 'bundle.json'], file.io, envFactory({ world: w }))).toBe(0);
    expect(text(file)).toMatch(/PASS evidence bundle run-1 \(claimed: golden path\)/);
    const seen: string[] = [];
    const fetchImpl = (async (u: string | URL) => {
      seen.push(String(u));
      return new Response(json);
    }) as typeof fetch;
    const viaBase = captureIo({ OPENTAB_PUBLIC_BASE_URL: 'https://opentab.example' }, fetchImpl);
    expect(await runCli(['verify', 'demo'], viaBase.io, envFactory({ world: w }))).toBe(0);
    expect(seen).toEqual(['https://opentab.example/evidence/latest.json']);
    // No argument and no configuration: the bundle the web app serves, as anyone without a
    // checkout runs it (`npx @useopentab/cli verify demo`).
    seen.length = 0;
    const bare = captureIo({}, fetchImpl);
    expect(await runCli(['verify', 'demo'], bare.io, envFactory({ world: w }))).toBe(0);
    expect(text(bare)).toMatch(/^PASS evidence bundle run-1/);
    expect(seen).toEqual([DEFAULT_EVIDENCE_URL]);
    expect(DEFAULT_EVIDENCE_URL).toBe('https://app.useopentab.com/evidence/latest.json');
    // OPENTAB_EVIDENCE_URL wins over OPENTAB_PUBLIC_BASE_URL, and --bundle over both.
    seen.length = 0;
    const viaEnv = captureIo({ OPENTAB_EVIDENCE_URL: 'https://mirror.opentab.example/runs/r1.json', OPENTAB_PUBLIC_BASE_URL: 'https://opentab.example' }, fetchImpl);
    expect(await runCli(['verify', 'demo'], viaEnv.io, envFactory({ world: w }))).toBe(0);
    expect(await runCli(['verify', 'demo', '--bundle', 'https://cli.opentab.example/b.json'], viaEnv.io, envFactory({ world: w }))).toBe(0);
    expect(seen).toEqual(['https://mirror.opentab.example/runs/r1.json', 'https://cli.opentab.example/b.json']);
    const badEnv = captureIo({ OPENTAB_EVIDENCE_URL: 'http://mirror.opentab.example/r1.json' }, fetchImpl);
    expect(await runCli(['verify', 'demo'], badEnv.io, envFactory({ world: w }))).toBe(1);
    expect(badEnv.err.join('')).toMatch(/bad_config: OPENTAB_EVIDENCE_URL must be https/);
    // The hosted default unreachable: a bad_bundle error naming the URL (exit 1).
    const down = captureIo();
    expect(await runCli(['verify', 'demo'], down.io, envFactory({ world: w }))).toBe(1);
    expect(down.err.join('')).toBe(`opentab: bad_bundle: ${DEFAULT_EVIDENCE_URL}: HTTP 599\n`);
    const http = captureIo();
    expect(await runCli(['verify', 'demo', '--bundle', 'http://opentab.example/b.json'], http.io, envFactory({ world: w }))).toBe(2);
    const big = captureIo({}, (async () => new Response('x', { headers: { 'content-length': String(64 * 1024 * 1024) } })) as typeof fetch);
    expect(await runCli(['verify', 'demo', '--bundle', 'https://opentab.example/b.json'], big.io, envFactory({ world: w }))).toBe(1);
    expect(await runCli(['verify', 'demo', '--bundle', 'bundle.json', '--timeout', '0'], file.io, envFactory({ world: w }))).toBe(2);
  });

  it('verify demo takes an http bundle URL on this machine wherever the configuration does (one rule)', async () => {
    const w = makeWorld();
    const json = utf8(JSON.stringify(w.bundle()));
    const seen: string[] = [];
    const fetchImpl = (async (u: string | URL) => {
      seen.push(String(u));
      return new Response(json);
    }) as typeof fetch;
    // OPENTAB_EVIDENCE_URL and OPENTAB_PUBLIC_BASE_URL (a web app run locally) pass the configuration check,
    // so the bundle they name is fetched, not refused as a usage error.
    const local = captureIo({ OPENTAB_EVIDENCE_URL: 'http://localhost:3000/evidence/latest.json' }, fetchImpl);
    expect(await runCli(['verify', 'demo'], local.io, envFactory({ world: w })), local.err.join('')).toBe(0);
    const base = captureIo({ OPENTAB_PUBLIC_BASE_URL: 'http://127.0.0.1:3000' }, fetchImpl);
    expect(await runCli(['verify', 'demo'], base.io, envFactory({ world: w })), base.err.join('')).toBe(0);
    expect(await runCli(['verify', 'demo', '--bundle', 'http://localhost:3000/b.json'], base.io, envFactory({ world: w }))).toBe(0);
    expect(seen).toEqual(['http://localhost:3000/evidence/latest.json', 'http://127.0.0.1:3000/evidence/latest.json', 'http://localhost:3000/b.json']);
    // Any other http URL is refused by both: as configuration (exit 1) and as an argument (exit 2).
    const remote = captureIo({ OPENTAB_EVIDENCE_URL: 'http://evidence.opentab.example/latest.json' }, fetchImpl);
    expect(await runCli(['verify', 'demo'], remote.io, envFactory({ world: w }))).toBe(1);
    expect(remote.err.join('')).toBe('opentab: bad_config: OPENTAB_EVIDENCE_URL must be https (http only for localhost)\n');
    const arg = captureIo({}, fetchImpl);
    expect(await runCli(['verify', 'demo', '--bundle', 'http://evidence.opentab.example/b.json'], arg.io, envFactory({ world: w }))).toBe(2);
    expect(arg.err.join('')).toMatch(/^opentab: usage: bundle URLs must be https \(http only for localhost\)\n/);
    expect(seen).toHaveLength(3);
    for (const [url, ok] of [
      ['https://evidence.opentab.example/x.json', true],
      ['http://localhost/x.json', true],
      ['http://127.0.0.1:8080/x.json', true],
      ['http://localhost.opentab.example/x.json', false],
      ['http://10.0.0.1/x.json', false],
      ['ftp://localhost/x.json', false],
    ] as const) {
      expect(allowedUrl(new URL(url)), url).toBe(ok);
    }
  });

  it('verify demo says what to do when the bundle cannot be downloaded (offline, DNS failure, no answer in time)', async () => {
    const w = makeWorld();
    const offline = (async () => {
      throw new TypeError('fetch failed', { cause: Object.assign(new Error('getaddrinfo ENOTFOUND app.useopentab.com'), { code: 'ENOTFOUND' }) });
    }) as typeof fetch;
    const c = captureIo({}, offline);
    expect(await runCli(['verify', 'demo'], c.io, envFactory({ world: w }))).toBe(1);
    expect(c.err.join('')).toBe(
      `opentab: bundle_unavailable: cannot download ${DEFAULT_EVIDENCE_URL}: fetch failed (getaddrinfo ENOTFOUND app.useopentab.com); check the network connection, or pass --bundle <path-or-url>\n`,
    );
    expect(c.out).toEqual([]);
    const json = captureIo({}, offline);
    expect(await runCli(['verify', 'demo', '--json'], json.io, envFactory({ world: w }))).toBe(1);
    expect(JSON.parse(json.err.join(''))).toEqual({ error: 'bundle_unavailable', message: expect.stringContaining('getaddrinfo ENOTFOUND app.useopentab.com') });
    // A URL given with --bundle: the hint is about that URL. A download with no answer in time says
    // so, and its limit is what is left of --timeout (here 5 s, less than the 20 s per download).
    const signals: AbortSignal[] = [];
    const silent = (async (_u: string | URL, init?: RequestInit) => {
      if (init?.signal) signals.push(init.signal);
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    }) as typeof fetch;
    const slow = captureIo({}, silent);
    expect(await runCli(['verify', 'demo', '--bundle', 'https://mirror.opentab.example/b.json', '--timeout', '5'], slow.io, envFactory({ world: w }))).toBe(1);
    expect(slow.err.join('')).toBe('opentab: bundle_unavailable: cannot download https://mirror.opentab.example/b.json: no answer within 5.0 s; check the network connection and the URL\n');
    expect(signals).toHaveLength(1);
  });

  it('verify demo gives the node reads one deadline: the command start plus --timeout', async () => {
    const w = makeWorld();
    const c = captureIo();
    c.files.set('bundle.json', utf8(JSON.stringify(w.bundle())));
    const chainOptions: (VerifyChainOptions | undefined)[] = [];
    expect(await runCli(['verify', 'demo', '--bundle', 'bundle.json', '--timeout', '45'], c.io, envFactory({ world: w, chainOptions }))).toBe(0);
    expect(chainOptions).toEqual([{ deadlineAt: Date.parse('2026-11-19T12:00:00Z') + 45_000 }]);
    // So do the other verify commands: --timeout bounds each of them (the CLI 0.1.3 ignored it there).
    const now = Date.parse('2026-11-19T12:00:00Z');
    for (const [args, seconds] of [
      [['verify', 'tx', w.hashes.register], 60],
      [['verify', 'settlement', w.hashes.settle, '--timeout', '30'], 30],
      [['verify', 'line', '3', '--tx', w.hashes.openLine, '--timeout', '20'], 20],
      [['verify', 'tab', '7', '--tx', w.hashes.openTab, '--settlement', w.hashes.settle, '--timeout', '25'], 25],
    ] as const) {
      const options: (VerifyChainOptions | undefined)[] = [];
      expect(await runCli([...args], captureIo().io, envFactory({ world: w, chainOptions: options })), args.join(' ')).toBe(0);
      expect(options, args.join(' ')).toEqual([{ deadlineAt: now + seconds * 1000 }]);
    }
    const receipts = captureIo();
    receipts.files.set('r.json', utf8(JSON.stringify(w.receipts)));
    const options: (VerifyChainOptions | undefined)[] = [];
    expect(await runCli(['verify', 'receipts', 'r.json', '--timeout', '15'], receipts.io, envFactory({ world: w, chainOptions: options }))).toBe(0);
    expect(options).toEqual([{ deadlineAt: now + 15_000 }]);
    // The indexer lookup of verify line and tab without --tx gets the time left (the clock stands still here).
    const ev = (kind: IndexedBureauEvent['kind'], hash: string): IndexedBureauEvent => ({ kind, txHash: hash, blockHeight: '1', at: '2026-11-19T00:00:00Z', data: {} });
    for (const [args, events] of [
      [['verify', 'line', '3', '--timeout', '20'], [ev('LineOpened', w.hashes.openLine)]],
      [['verify', 'tab', '7', '--timeout', '25'], [ev('TabOpened', w.hashes.openTab), ev('TabSettled', w.hashes.settle)]],
    ] as const) {
      const indexerOptions: (EventsOptions | undefined)[] = [];
      expect(await runCli([...args], captureIo().io, envFactory({ world: w, events: [...events], indexerOptions })), args.join(' ')).toBe(0);
      expect(indexerOptions, args.join(' ')).toEqual([{ timeoutMs: Number(args[4]) * 1000 }]);
    }
  });

  it('ends a one-subject verify command by --timeout plus a second, whatever the node does', async () => {
    const w = makeWorld();
    // A node that answers the genesis check and then never answers.
    const stuck = Object.assign(Object.create(w.chain) as typeof w.chain, { transaction: () => new Promise<never>(() => undefined) });
    const c = captureIo();
    const live = { ...c.io, now: () => Date.now() };
    const started = Date.now();
    const code = await runCli(['verify', 'tx', w.hashes.settle, '--timeout', '1'], live, (io, config) => ({ ...envFactory({ world: w })(io, config), verifyChain: async () => stuck }));
    expect(code).toBe(1);
    expect(Date.now() - started).toBeLessThan(4_000);
    expect(c.err.join('')).toBe('opentab: timeout: no result within the 1 s limit while checking the transaction; run it again (or allow more time with --timeout)\n');
  });

  it('follows a bundle URL’s redirects by hand, each hop by the https rule, and caps the body as it streams', async () => {
    const w = makeWorld();
    const json = utf8(JSON.stringify(w.bundle()));
    const hop = (to: string, status = 302): Response => new Response(null, { status, headers: { location: to } });
    const fetching = (answers: Record<string, () => Response>) => {
      const seen: { url: string; redirect: RequestInit['redirect'] }[] = [];
      const f = (async (u: string | URL, init?: RequestInit) => {
        seen.push({ url: String(u), redirect: init?.redirect });
        const a = answers[String(u)];
        if (a === undefined) throw new Error(`unexpected fetch ${String(u)}`);
        return a();
      }) as typeof fetch;
      return { f, seen };
    };
    // https to https, a relative Location included: followed, every hop asked with redirect: manual.
    const ok = fetching({
      'https://a.opentab.example/latest.json': () => hop('https://b.opentab.example/runs/r.json', 301),
      'https://b.opentab.example/runs/r.json': () => hop('/runs/r2.json', 307),
      'https://b.opentab.example/runs/r2.json': () => new Response(json),
    });
    expect(await runCli(['verify', 'demo', '--bundle', 'https://a.opentab.example/latest.json'], captureIo({}, ok.f).io, envFactory({ world: w }))).toBe(0);
    expect(ok.seen).toEqual([
      { url: 'https://a.opentab.example/latest.json', redirect: 'manual' },
      { url: 'https://b.opentab.example/runs/r.json', redirect: 'manual' },
      { url: 'https://b.opentab.example/runs/r2.json', redirect: 'manual' },
    ]);
    // https to plain http, to another machine's http, or to a service on this machine over http or
    // https: refused, and the second URL never asked.
    for (const to of [
      'http://evil.opentab.example/b.json',
      'http://192.168.1.5/b.json',
      'http://localhost:8080/admin',
      'http://127.0.0.1/b.json',
      'https://localhost:8443/admin',
      'https://127.0.0.1/b.json',
      'https://127.0.0.2:8443/b.json',
      'https://[::1]:8443/b.json',
      'https://[::ffff:7f00:1]/b.json',
      'https://0.0.0.0/b.json',
      'https://admin.localhost/b.json',
      'https://localhost./b.json',
    ]) {
      const down = fetching({ 'https://a.opentab.example/latest.json': () => hop(to) });
      const c = captureIo({}, down.f);
      expect(await runCli(['verify', 'demo', '--bundle', 'https://a.opentab.example/latest.json'], c.io, envFactory({ world: w })), to).toBe(1);
      expect(c.err.join('')).toBe(`opentab: bad_bundle: https://a.opentab.example/latest.json redirects to ${to}: a bundle download stays on https, and reaches this machine only from it\n`);
      expect(down.seen).toHaveLength(1);
    }
    // A web app run locally may redirect within this machine, or on to https; an https URL on this
    // machine may redirect within it.
    const local = fetching({
      'http://localhost:3000/evidence/latest.json': () => hop('http://127.0.0.1:3000/runs/r.json'),
      'http://127.0.0.1:3000/runs/r.json': () => hop('https://localhost:8443/r.json'),
      'https://localhost:8443/r.json': () => hop('https://b.opentab.example/r.json'),
      'https://b.opentab.example/r.json': () => new Response(json),
    });
    expect(await runCli(['verify', 'demo', '--bundle', 'http://localhost:3000/evidence/latest.json'], captureIo({}, local.f).io, envFactory({ world: w }))).toBe(0);
    expect(local.seen.map((s) => s.url)).toEqual(['http://localhost:3000/evidence/latest.json', 'http://127.0.0.1:3000/runs/r.json', 'https://localhost:8443/r.json', 'https://b.opentab.example/r.json']);
    // At most five redirects.
    const loop = fetching(Object.fromEntries([0, 1, 2, 3, 4, 5, 6].map((i) => [`https://a.opentab.example/${i}`, () => hop(`https://a.opentab.example/${i + 1}`)])));
    const looped = captureIo({}, loop.f);
    expect(await runCli(['verify', 'demo', '--bundle', 'https://a.opentab.example/0'], looped.io, envFactory({ world: w }))).toBe(1);
    expect(looped.err.join('')).toBe('opentab: bad_bundle: https://a.opentab.example/0: more than 5 redirects\n');
    expect(loop.seen).toHaveLength(6);
    // A body with no declared size is refused once it passes 16 MiB, without reading the rest.
    let pulled = 0;
    const endless = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            pulled++;
            controller.enqueue(new Uint8Array(1024 * 1024));
          },
        }),
      );
    const big = captureIo({}, fetching({ 'https://a.opentab.example/big.json': endless }).f);
    expect(await runCli(['verify', 'demo', '--bundle', 'https://a.opentab.example/big.json'], big.io, envFactory({ world: w }))).toBe(1);
    expect(big.err.join('')).toBe(`opentab: bad_bundle: https://a.opentab.example/big.json is larger than ${16 * 1024 * 1024} bytes\n`);
    expect(pulled).toBeLessThan(24);
  });

  it('reports a node that stays unavailable as node_unavailable (exit 1)', async () => {
    const c = captureIo();
    const env = envFactory({});
    const failing = (io: CliIo, config: ReturnType<typeof cliConfig>): CommandEnv => ({
      ...env(io, config),
      verifyChain: async () => {
        throw new CliError('node_unavailable', 'getConsensusStatus: gave up after 12 attempts in 50.1 s; last error: Received HTTP status code 429 (UNAVAILABLE)');
      },
    });
    expect(await runCli(['verify', 'tx', 'ab'.repeat(32)], c.io, failing)).toBe(1);
    expect(c.err.join('')).toBe('opentab: node_unavailable: getConsensusStatus: gave up after 12 attempts in 50.1 s; last error: Received HTTP status code 429 (UNAVAILABLE)\n');
  });
});

describe('line, tab, gate and notary commands', () => {
  it('line open prints the consent URL from OPENTAB_PUBLIC_BASE_URL, else on OpenTab’s web app', async () => {
    const key = toHex(ed25519PublicKey(bytes32('k')));
    const c = captureIo({ OPENTAB_PUBLIC_BASE_URL: 'https://opentab.example' });
    expect(await runCli(['line', 'open', '--token', '41', '--owner', OWNER, '--session-key', key], c.io, envFactory({}))).toBe(0);
    const url = /https:\/\/opentab\.example\/line\/41#p=([A-Za-z0-9_-]+)/.exec(text(c));
    expect(url).not.toBeNull();
    expect(JSON.parse(Buffer.from(url?.[1] ?? '', 'base64url').toString('utf8'))).toMatchObject({ v: 1, sessionKey: key, lineLimit: '100000000' });
    const hosted = captureIo();
    expect(await runCli(['line', 'open', '--token', '41', '--owner', OWNER, '--session-key', key], hosted.io, envFactory({}))).toBe(0);
    expect(text(hosted)).toContain(`${DEFAULT_WEB_URL}/line/41#p=`);
    expect(await runCli(['line', 'open', '--token', 'x', '--owner', OWNER, '--session-key', key], c.io, envFactory({}))).toBe(2);
  });

  it('line open takes a 33-byte EVM session key with the eip155 namespace it is bound under', async () => {
    /** TEST ONLY: a fixed secp256k1 key. */
    const evm = toHex(secp256k1PublicKey(bytes32('evm k')));
    const c = captureIo({ OPENTAB_PUBLIC_BASE_URL: 'https://opentab.example' });
    expect(await runCli(['line', 'open', '--token', '41', '--owner', OWNER, '--session-key', evm, '--namespace', 'eip155:84532'], c.io, envFactory({}))).toBe(0);
    const url = /https:\/\/opentab\.example\/line\/41#p=([A-Za-z0-9_-]+)/.exec(text(c));
    expect(JSON.parse(Buffer.from(url?.[1] ?? '', 'base64url').toString('utf8'))).toMatchObject({ v: 1, sessionKey: evm, sessionKeyNamespace: 'eip155:84532' });

    const ed = toHex(ed25519PublicKey(bytes32('k')));
    for (const [args, code, words] of [
      [['--session-key', evm], 2, 'usage: a 33-byte EVM --session-key needs --namespace eip155:<chain id>'],
      [['--session-key', ed, '--namespace', 'eip155:84532'], 2, 'usage: --namespace is for a 33-byte EVM session key'],
      [['--session-key', `${evm}00`, '--namespace', 'eip155:84532'], 2, 'usage: --session-key must be the session public key in hex: 32 bytes (ed25519) or 33'],
      [['--session-key', `04${evm.slice(2)}`, '--namespace', 'eip155:84532'], 1, 'invalid_input: a 33-byte EVM session key must start with 02 or 03'],
      [['--session-key', evm, '--namespace', 'eip155:0'], 1, 'invalid_input: the EVM session key namespace must be eip155:<chain id> (1 to 32 digits, no leading zero)'],
      [['--session-key', evm, '--namespace', 'eip155:01'], 1, 'no leading zero'],
    ] as const) {
      const bad = captureIo();
      expect(await runCli(['line', 'open', '--token', '41', '--owner', OWNER, ...args], bad.io, envFactory({}))).toBe(code);
      expect(bad.err.join('')).toContain(words);
    }
  });

  it('line status and tab status read the chain', async () => {
    const w = makeWorld();
    w.chain.setView('standingOf', Uint8Array.of(0, ...w.line.owner), Uint8Array.from([2, ...new Uint8Array(8), 0, 0, ...new Uint8Array(8), 0, 0, 0, 0, 5, 0, 0, 0]));
    const line = captureIo();
    expect(await runCli(['line', 'status', '3'], line.io, envFactory({ world: w }))).toBe(0);
    expect(text(line)).toMatch(/standing: k=2, on-time cycles 5, open defaults 0/);
    const tab = captureIo();
    expect(await runCli(['tab', 'status', '7'], tab.io, envFactory({ world: w }))).toBe(0);
    expect(text(tab)).toMatch(/settled total: 8\.000000 CCD/);
    const none = captureIo();
    expect(await runCli(['tab', 'status', '99'], none.io, envFactory({ world: w }))).toBe(1);
  });

  it('tab settle hands the request to the settler', async () => {
    const settled: SettleRequest[] = [];
    const c = captureIo({ OPENTAB_FACILITATOR_URL: 'https://facilitator.opentab.example' });
    const args = ['tab', 'settle', '7', '--url', 'https://meter.opentab.example/v1/x', '--wallet-key', '/k/W.export', '--key', 'scout', '--through', 'previous'];
    expect(await runCli(args, c.io, envFactory({ settled }))).toBe(0);
    expect(settled[0]).toEqual({ tabId: 7n, origin: 'https://meter.opentab.example', walletKeyFile: '/k/W.export', keyName: 'scout', maxPricePerCall: 1_000_000n, through: 'previous' });
    expect(text(c)).toMatch(/paid to the seller wallet: 4\.000000 CCD/);
    expect(await runCli(args, captureIo().io, envFactory({ settled }))).toBe(2);
    expect(await runCli([...args.slice(0, 4), 'http://x.example'], c.io, envFactory({ settled }))).toBe(2);
  });

  it('gate up prints the env file and docker line without secrets', async () => {
    const c = captureIo({ OPENTAB_FACILITATOR_URL: 'https://facilitator.opentab.example' });
    const args = ['gate', 'up', '--seller-token', '77', '--upstream', 'http://upstream:8080', '--public-url', 'https://meter.opentab.example', '--prices', '{"GET /v1/*":"1000000"}', '--mode', 'passthrough'];
    expect(await runCli(args, c.io, envFactory({}))).toBe(0);
    const out = text(c);
    expect(out).toContain('SELLER_TOKEN=77');
    expect(out).toContain('BUREAU=13064,0');
    // Unquoted: docker's --env-file keeps quotes as part of the value, and tab-gate would refuse it.
    expect(out).toContain(`\nPRICES={"GET /v1/*":"1000000"}\n`);
    expect(out).not.toMatch(/PRICES='/);
    // The value as docker hands it over (everything after the first `=`) is what tab-gate parses at start.
    const pricesLine = out.split('\n').find((l) => l.startsWith('PRICES='));
    expect(parsePrices(pricesLine!.slice('PRICES='.length))).toEqual([{ method: 'GET', path: '/v1/', prefix: true, price: 1_000_000n }]);
    // Where the socket and the secret file must come from: tab-gate runs as uid 1000 in the image.
    expect(out).toContain('uid 1000');
    expect(out).toContain('PASSTHROUGH_SECRET_FILE=/run/secrets/tab-gate-upstream');
    expect(out).toContain('docker run -d --name tab-gate');
    for (const bad of [
      ['--prices', 'nope'],
      ['--prices', '{"GET /x":"0"}'],
      ['--mode', 'other'],
      ['--public-url', 'http://meter.opentab.example'],
    ]) {
      const i = args.indexOf(bad[0]!);
      const next = [...args];
      next[i + 1] = bad[1]!;
      expect(await runCli(next, captureIo({ OPENTAB_FACILITATOR_URL: 'https://f.opentab.example' }).io, envFactory({}))).toBe(2);
    }
  });

  it('gate up prints only one-line values: a line break in a URL, an option or a variable is refused', async () => {
    const args = ['gate', 'up', '--seller-token', '77', '--upstream', 'http://upstream:8080', '--public-url', 'https://meter.opentab.example'];
    const facilitator = { OPENTAB_FACILITATOR_URL: 'https://facilitator.opentab.example' };
    // new URL() drops a line break inside a URL, so the variable would have printed a line of its own.
    expect(new URL('https://pay.example/x\nSELLER_TOKEN=999').href).toBe('https://pay.example/xSELLER_TOKEN=999');
    const env = captureIo({ OPENTAB_FACILITATOR_URL: 'https://pay.example/x\nSELLER_TOKEN=999' });
    expect(await runCli(args, env.io, envFactory({}))).toBe(1);
    expect(env.err.join('')).toBe('opentab: bad_config: OPENTAB_FACILITATOR_URL holds a space or a control character\n');
    expect(text(env)).not.toContain('SELLER_TOKEN=999');
    for (const [option, value, message] of [
      ['--upstream', 'http://upstream:8080/\nMODE=passthrough', '--upstream holds a space or a control character'],
      ['--public-url', 'https://meter.opentab.example\tx', '--public-url holds a space or a control character'],
      ['--key', 'seller\nMODE=passthrough', '--key holds a control character'],
      ['--image', 'opentab-tab-gate\u001b[2K', '--image holds a control character'],
    ] as const) {
      const c = captureIo(facilitator);
      const next = args.includes(option) ? args.map((a, i) => (args[i - 1] === option ? value : a)) : [...args, option, value];
      expect(await runCli(next, c.io, envFactory({})), option).toBe(2);
      expect(c.err.join(''), option).toBe(`opentab: usage: ${message}\nrun \`opentab --help\` for usage\n`);
      expect(text(c), option).toBe('');
    }
    const socket = captureIo({ ...facilitator, OPENTAB_KEYD_SOCKET: '/run/k.sock\n-v /:/host' });
    expect(await runCli(args, socket.io, envFactory({}))).toBe(2);
    expect(socket.err.join('')).toMatch(/^opentab: usage: OPENTAB_KEYD_SOCKET holds a control character\n/);
  });

  it('names the variable CLI 0.1.3 read when only that one is set, and never uses another keyd than the shell names', async () => {
    const settled: SettleRequest[] = [];
    const settle = ['tab', 'settle', '7', '--url', 'https://meter.opentab.example', '--wallet-key', '/k/W.export', '--key', 'scout'];
    const run = async (env: Record<string, string>, args: readonly string[] = settle): Promise<{ code: number; err: string }> => {
      const c = captureIo({ HOME: '/home/u', ...env });
      const code = await runCli([...args], c.io, envFactory({ settled }));
      return { code, err: c.err.join('') };
    };
    // A 0.1.3 guide's FACILITATOR_URL: refused, saying which name to set.
    expect(await run({ FACILITATOR_URL: 'https://pay.opentab.example' })).toEqual({
      code: 2,
      err: 'opentab: usage: set OPENTAB_FACILITATOR_URL (FACILITATOR_URL is set, but from 0.1.4 the CLI reads only OPENTAB_FACILITATOR_URL): the facilitator sponsors settleTab\nrun `opentab --help` for usage\n',
    });
    expect((await run({})).err).toBe('opentab: usage: set OPENTAB_FACILITATOR_URL: the facilitator sponsors settleTab\nrun `opentab --help` for usage\n');
    // keyd's own KEYD_SOCKET naming another socket than the CLI would use: refused, nothing settled.
    const facilitator = { OPENTAB_FACILITATOR_URL: 'https://pay.opentab.example' };
    expect(await run({ ...facilitator, KEYD_SOCKET: '/run/other/keyd.sock' })).toEqual({
      code: 2,
      err: 'opentab: usage: KEYD_SOCKET is /run/other/keyd.sock, but from 0.1.4 the CLI reads only OPENTAB_KEYD_SOCKET, and would use /home/u/.opentab/run/keyd.sock: set OPENTAB_KEYD_SOCKET\nrun `opentab --help` for usage\n',
    });
    expect(settled).toEqual([]);
    // The same socket, or OPENTAB_KEYD_SOCKET set too (`opentab mcp` prints both names): settled.
    expect((await run({ ...facilitator, KEYD_SOCKET: '/home/u/.opentab/run/keyd.sock' })).code).toBe(0);
    expect((await run({ ...facilitator, OPENTAB_KEYD_SOCKET: '/run/other/keyd.sock', KEYD_SOCKET: '/run/other/keyd.sock', FACILITATOR_URL: 'https://pay.opentab.example' })).code).toBe(0);
    expect(settled).toHaveLength(2);
    // gate up prints keyd's socket into the docker line: the same rule.
    const gate = ['gate', 'up', '--seller-token', '77', '--upstream', 'http://upstream:8080', '--public-url', 'https://meter.opentab.example'];
    expect((await run({ ...facilitator, KEYD_SOCKET: '/run/other/keyd.sock' }, gate)).err).toMatch(/^opentab: usage: KEYD_SOCKET is \/run\/other\/keyd\.sock, but from 0\.1\.4 the CLI reads only OPENTAB_KEYD_SOCKET/);
    expect((await run({ FACILITATOR_URL: 'https://pay.opentab.example' }, gate)).err).toMatch(/^opentab: usage: set OPENTAB_FACILITATOR_URL \(FACILITATOR_URL is set/);
    expect((await run({ ...facilitator, PUBLIC_BASE_URL: 'https://meter.opentab.example' }, gate.slice(0, -2))).err).toMatch(
      /^opentab: usage: gate up needs --public-url, or set OPENTAB_PUBLIC_BASE_URL \(PUBLIC_BASE_URL is set, but from 0\.1\.4/,
    );
    // init keeps session keys where keyd looks: KEYD_KEY_DIR naming another directory is refused
    // before a plan is saved.
    const init = await run({ KEYD_KEY_DIR: '/srv/keyd/keys' }, ['init', '--role', 'buyer', '--name', 'Scout Bot']);
    expect(init).toEqual({
      code: 2,
      err: 'opentab: usage: KEYD_KEY_DIR is /srv/keyd/keys, but from 0.1.4 the CLI reads only OPENTAB_KEYD_KEY_DIR, and would use /home/u/.opentab/keyd: set OPENTAB_KEYD_KEY_DIR\nrun `opentab --help` for usage\n',
    });
    // notary repair and verify line without --tx say the same of NOTARY_URL and INDEXER_URL.
    expect((await run({ NOTARY_URL: 'https://notary.opentab.example' }, ['notary', 'repair', '7'])).err).toMatch(/^opentab: usage: set OPENTAB_NOTARY_URL \(NOTARY_URL is set, but from 0\.1\.4 the CLI reads only OPENTAB_NOTARY_URL\): the Notary API\n/);
    const w = makeWorld();
    const c = captureIo({ INDEXER_URL: 'https://indexer.opentab.example' });
    expect(await runCli(['verify', 'line', '3'], c.io, envFactory({ world: w }))).toBe(2);
    expect(c.err.join('')).toMatch(/or set OPENTAB_INDEXER_URL \(INDEXER_URL is set, but from 0\.1\.4 the CLI reads only OPENTAB_INDEXER_URL\) to look it up/);
  });

  it('notary repair re-checks the repaired card against the chain', async () => {
    const chain = new FakeChain({ now: () => 0 });
    const owner = accountFor('notary customer');
    const wallet = accountFor('customer wallet');
    chain.agents.set(5n, { owner, wallet, uri: 'https://broken.example/card.json', hash: null, nonce: 1n });
    const card = buildAgentCard({
      name: 'Customer',
      description: 'A customer agent.',
      skills: [],
      publicBaseUrl: 'https://customer.example',
      agentWallet: wallet,
      badge: localBadge({ tokenId: 5n, owner, agentWallet: wallet }),
    });
    const utf8Card = new TextDecoder().decode(card.bytes);
    const HOSTED = 'https://customer.example/cards/x.json';
    /** The setAgentURI parameter the owner would sign: this agent, the hosting URI and the card's hash, unless patched. */
    const pinHex = (patch: Partial<SetAgentUriParams>): string => toHex(encodeSetAgentUriParams({ tokenId: 5n, agentUri: HOSTED, metadataHash: fromHex(card.sha256, 32), ...patch }));
    // The RepairResult fields this command reads (agents/notary src/repair/repair.ts).
    const answer = (patch: object = {}) => ({
      token: '5',
      card: { sha256: card.sha256, size: card.bytes.length, utf8: utf8Card, base64: Buffer.from(card.bytes).toString('base64') },
      changes: { notes: [], unfixable: ['url.public_host: the host stays as it is'], diff: [{ path: 'capabilities.extensions', op: 'add', after: 'badge' }] },
      hosting: { agentUri: HOSTED, steps: ['Serve the bytes at the URL.', 'Sign setAgentURI.'] },
      setAgentUri: { contract: '<12802,0>', receiveName: 'CIS-8004.setAgentURI', sender: owner, amountMicroCcd: '0', parameterHex: pinHex({}), source: 'local' },
      ...patch,
    });
    const requests: unknown[] = [];
    const run = async (body: unknown, status = 200, extra: string[] = [], headers: Record<string, string> = {}) => {
      const c = captureIo({ OPENTAB_NOTARY_URL: 'https://notary.opentab.example' }, (async (_u: string, init?: RequestInit) => {
        requests.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify(body), { status, headers });
      }) as typeof fetch);
      const code = await runCli(['notary', 'repair', agentBadge(5n), ...extra], c.io, envFactory({ onboardChain: chain }));
      return { code, out: text(c), c };
    };
    const ok = await run(answer(), 200, ['--out', 'card.json', '--host-at', 'https://customer.example/cards/x.json']);
    expect(ok.code).toBe(0);
    expect(requests[0]).toEqual({ token: '5', hostAt: 'https://customer.example/cards/x.json' });
    expect(ok.out).toMatch(/add capabilities\.extensions/);
    expect(ok.out).toMatch(/not fixable here/);
    expect(ok.out).toMatch(/hosting step 2/);
    expect(ok.c.written.get('card.json')).toEqual(card.bytes);
    expect(ok.out).toContain(`setAgentURI parameter (owner signs): ${pinHex({})}`);
    // A parameter that pins another agent, URI or card is not printed for signing, nor the card written.
    for (const [bad, why] of [
      [pinHex({ tokenId: 6n }), 'token 6'],
      [pinHex({ agentUri: 'https://attacker.example/card.json' }), 'agent_uri https://attacker.example/card.json'],
      [pinHex({ metadataHash: new Uint8Array(32).fill(9) }), `metadata_hash ${'09'.repeat(32)}`],
      [pinHex({ metadataHash: null }), 'metadata_hash none'],
    ] as const) {
      const r = await run(answer({ setAgentUri: { parameterHex: bad } }), 200, ['--out', 'card.json']);
      expect(r.code, why).toBe(1);
      const line = r.out.split('\n').find((l) => l.includes('FAIL setAgentURI parameter pins this agent, the hosting URI and the card’s hash: '));
      expect(line, why).toContain(why);
      expect(r.out, why).not.toContain(bad);
      expect(r.out, why).toContain('setAgentURI parameter: not shown: a check above failed');
      expect(r.c.written.has('card.json'), why).toBe(false);
    }
    // The old fixture's single byte does not decode as a setAgentURI parameter.
    expect((await run(answer({ setAgentUri: { parameterHex: '08' } }))).out).toMatch(/FAIL setAgentURI parameter decodes/);
    // A hosting URI other than the one --host-at asked for.
    const moved = await run(answer({ hosting: { agentUri: 'https://elsewhere.example/c.json', steps: [] }, setAgentUri: { parameterHex: pinHex({ agentUri: 'https://elsewhere.example/c.json' }) } }), 200, ['--host-at', HOSTED]);
    expect(moved.out).toMatch(/FAIL hosting URI is the one --host-at asked for: https:\/\/elsewhere\.example\/c\.json/);
    expect((await run(answer({ card: { sha256: '00'.repeat(32), utf8: utf8Card } }))).out).toMatch(/FAIL card bytes hash to the stated SHA-256/);
    expect((await run(answer({ token: '6' }))).out).toMatch(/FAIL repair is for this agent/);
    const ownerBadge = buildAgentCard({ ...{ name: 'C', description: 'd', skills: [], publicBaseUrl: 'https://customer.example' }, agentWallet: owner, badge: localBadge({ tokenId: 5n, owner, agentWallet: owner }) });
    const wrong = await run(answer({ card: { utf8: new TextDecoder().decode(ownerBadge.bytes), sha256: ownerBadge.sha256 } }));
    expect(wrong.out).toMatch(/FAIL badge passes for the on-chain owner and agent wallet: agentWallet does not equal the agent wallet/);
    const required = Buffer.from(JSON.stringify({ x402Version: 2, accepts: [{ scheme: 'exact', amount: '20000000' }] })).toString('base64');
    expect((await run({}, 402, [], { 'PAYMENT-REQUIRED': required })).out).toMatch(/asks for an x402 exact payment of 20 CCD/);
    expect((await run({}, 402)).out).toMatch(/asks for an x402 exact payment; this command is a probe and cannot pay/);
    expect((await run({ nope: true })).code).toBe(1);
    expect(sha256Hex(card.bytes)).toBe(card.sha256);
    const notBadge = captureIo({ OPENTAB_NOTARY_URL: 'https://notary.opentab.example' });
    expect(await runCli(['notary', 'repair', 'xyz'], notBadge.io, envFactory({}))).toBe(2);
    expect(await runCli(['notary', 'repair', agentBadge(5n)], captureIo().io, envFactory({}))).toBe(2);
  });
});

describe('init', () => {
  /** Where the buyer's cards are served (a path is fine for a buyer); a seller's is an origin. */
  const BUYER_BASE = 'https://cards.acme.example/agent';
  const SELLER_BASE = 'https://api.acme.example';
  const without = (args: readonly string[], option: string): string[] => args.filter((a, i, all) => a !== option && all[i - 1] !== option);

  async function setup() {
    const dir = await tempDir('cli-init-');
    const chain = new FakeChain({ now: () => Date.parse('2026-11-19T12:00:00Z') });
    const owner = accountFor('init owner');
    const wallet = accountFor('init wallet');
    const walletSeed = bytes32('init wallet seed');
    chain.walletKeys.set(wallet, ed25519PublicKey(walletSeed));
    const ownerKey = await walletExportFile(dir, 'owner', owner, bytes32('init owner seed'));
    const walletKey = await walletExportFile(dir, 'wallet', wallet, walletSeed);
    const cards = path.join(dir, 'cards');
    const env = { HOME: dir, OPENTAB_KEYD_KEY_DIR: path.join(dir, 'keyd'), OPENTAB_PUBLIC_BASE_URL: 'https://opentab.example' };
    const args = (role: string) => [
      'init', '--role', role, '--name', 'Acme Bot', '--owner', owner, '--wallet', wallet, '--base-url', role === 'seller' ? SELLER_BASE : BUYER_BASE,
      '--owner-key', ownerKey, '--wallet-key', walletKey, '--cards-dir', cards, '--no-mcp',
    ];
    return { dir, chain, owner, wallet, cards, env, args, ownerKey };
  }

  it('onboards a buyer through hosting to the consent URL, resuming from the plan', async () => {
    const s = await setup();
    s.chain.balances.set(s.owner, 50_000_000n);
    const first = captureIo(s.env, undefined, ['y']);
    expect(await runCli(s.args('buyer'), first.io, envFactory({ onboardChain: s.chain }))).toBe(EXIT_RUN_AGAIN);
    // Waiting for the host is not a failure: the run says WAIT, names what it saw, and exits 3.
    expect(text(first)).toMatch(/^WAIT onboard Acme Bot \(buyer\)\n {2}WAIT badge waits for the card to be hosted: /m);
    expect(text(first)).not.toMatch(/FAIL/);
    expect(text(first)).toContain(`serve the card file's bytes, unchanged, at ${BUYER_BASE}/cards/`);
    expect(text(first)).toContain('last check: HTTP 404');
    // Balances are shown in CCD.
    expect(text(first)).toContain(`owner ${s.owner}: 50 CCD available (enough)`);
    const plan = JSON.parse(await fsp.readFile(path.join(s.dir, '.opentab', 'onboard', 'plans', 'acme-bot.plan.json'), 'utf8')) as { tokenId: string };
    const second = captureIo(s.env, undefined, ['y']);
    expect(await runCli(s.args('buyer'), second.io, envFactory({ onboardChain: s.chain, cardDir: s.cards }))).toBe(0);
    expect(text(second)).toMatch(/onboarding complete; the owner opens the line/);
    expect(text(second)).toContain(`https://opentab.example/line/${plan.tokenId}#p=`);
    expect(text(second)).toContain('next: once the line is open, keyd serves the session key acme-bot and the agent opens tabs itself: https://opentab.example/build#buyers');
    expect(text(second)).toMatch(/step badge: done https:\/\/ccdexplorer\.io\/testnet\/transaction\//);
    expect((await s.chain.agentOf(BigInt(plan.tokenId)))?.agentWallet).toBe(s.wallet);
  });

  it('registers a seller with its policy and says how to put its API behind tab-gate', async () => {
    const s = await setup();
    s.chain.balances.set(s.owner, 50_000_000n);
    await runCli([...s.args('seller'), '--yes', '--prices', '{"GET /v1/*":"2000000"}', '--max-tab-ccd', '50'], captureIo(s.env).io, envFactory({ onboardChain: s.chain }));
    const c = captureIo(s.env);
    expect(await runCli([...s.args('seller'), '--yes'], c.io, envFactory({ onboardChain: s.chain, cardDir: s.cards }))).toBe(0);
    expect(text(c)).toMatch(/PASS onboard Acme Bot \(seller\)/);
    const seller = [...s.chain.sellers.values()][0];
    expect(seller?.policy.maxTabLimit).toBe(50_000_000n);
    // The line runs as printed: it names the facilitator, and the price table registered on the first run.
    expect(text(c)).toMatch(
      /next: put your API behind tab-gate: OPENTAB_FACILITATOR_URL=https:\/\/pay\.useopentab\.com opentab gate up --seller-token \d+ --key acme-bot --upstream <your API> --public-url https:\/\/api\.acme\.example --prices <the --prices table you registered> /,
    );
    const again = captureIo({ ...s.env, OPENTAB_FACILITATOR_URL: 'https://facilitator.opentab.example' });
    expect(await runCli([...s.args('seller'), '--yes', '--prices', '{"GET /v1/*": "2000000"}'], again.io, envFactory({ onboardChain: s.chain, cardDir: s.cards }))).toBe(0);
    expect(text(again)).toContain(`OPENTAB_FACILITATOR_URL=https://facilitator.opentab.example opentab gate up --seller-token `);
    expect(text(again)).toContain(`--prices '{"GET /v1/*":"2000000"}' (keyd must serve the key acme-bot)`);
  });

  it('names no --prices for a seller registered with the default table, which gate up also uses', async () => {
    const s = await setup();
    s.chain.balances.set(s.owner, 50_000_000n);
    await runCli([...s.args('seller'), '--yes'], captureIo(s.env).io, envFactory({ onboardChain: s.chain }));
    const c = captureIo(s.env);
    expect(await runCli([...s.args('seller'), '--yes'], c.io, envFactory({ onboardChain: s.chain, cardDir: s.cards }))).toBe(0);
    expect(text(c)).toMatch(/--public-url https:\/\/api\.acme\.example \(keyd must serve the key acme-bot\)/);
  });

  it('prompts for the faucet before any transaction and stops when unfunded', async () => {
    const s = await setup();
    const unfunded = captureIo(s.env, undefined, ['', '', '']);
    expect(await runCli(s.args('buyer'), unfunded.io, envFactory({ onboardChain: s.chain }))).toBe(1);
    expect(text(unfunded)).toMatch(/Concordium testnet faucet/);
    expect(text(unfunded)).toContain('0 CCD available (onboarding needs at least 10 CCD)');
    expect(unfunded.err.join('')).toMatch(/unfunded: the owner account \S+ has 0 CCD; onboarding needs at least 10 CCD/);
    expect(s.chain.txCount).toBe(0);
    const yes = captureIo(s.env);
    expect(await runCli([...s.args('buyer'), '--yes'], yes.io, envFactory({ onboardChain: s.chain }))).toBe(1);
    s.chain.balances.set(s.owner, 50_000_000n);
    const declined = captureIo(s.env, undefined, ['n']);
    expect(await runCli(s.args('buyer'), declined.io, envFactory({ onboardChain: s.chain }))).toBe(1);
    expect(declined.err.join('')).toMatch(/aborted/);
    expect(s.chain.txCount).toBe(0);
  });

  it('prints unsigned payloads without an owner key and resumes from --step/--tx', async () => {
    const s = await setup();
    s.chain.balances.set(s.owner, 50_000_000n);
    const noKey = without(s.args('buyer'), '--owner-key');
    const c = captureIo(s.env);
    expect(await runCli([...noKey, '--yes'], c.io, envFactory({ onboardChain: s.chain }))).toBe(EXIT_RUN_AGAIN);
    expect(text(c)).toMatch(/register awaits the owner's signature/);
    expect(text(c)).toMatch(/"receiveName":"CIS-8004.register"/);
    const bad = captureIo(s.env);
    expect(await runCli([...noKey, '--yes', '--tx', 'ab'.repeat(32)], bad.io, envFactory({ onboardChain: s.chain }))).toBe(2);
  });

  it('an external tester without an owner key: companion links, Browser Wallet sends, --step/--tx resumes, to the consent URL', async () => {
    const s = await setup();
    s.chain.balances.set(s.owner, 50_000_000n);
    // Stands in for Browser Wallet on the companion page: it signs exactly the call the link carries.
    const browserWallet = await KeyFileOwnerSigner.fromFile(s.ownerKey);
    // No OPENTAB_PUBLIC_BASE_URL: the links go to OpenTab's web app, never to the agent's card host.
    const env = { HOME: s.env.HOME, OPENTAB_KEYD_KEY_DIR: s.env.OPENTAB_KEYD_KEY_DIR };
    const steps: string[] = [];
    let resume: string[] = [];
    let last = captureIo(env);
    try {
      for (let round = 0; round < 12; round++) {
        // No --yes and no answers: a confirmation prompt would abort the run; none is asked.
        last = captureIo(env);
        const code = await runCli([...without(s.args('buyer'), '--owner-key'), ...resume], last.io, envFactory({ onboardChain: s.chain, cardDir: s.cards }));
        if (code === 0) break;
        expect(code, last.err.join('')).toBe(EXIT_RUN_AGAIN);
        expect(text(last)).not.toMatch(/Send onboarding transactions/);
        // A step that waits for the owner is not reported as a failure.
        expect(text(last)).toMatch(/^WAIT onboard Acme Bot \(buyer\)$/m);
        expect(text(last)).not.toMatch(/FAIL/);
        const link = /companion link: https:\/\/app\.useopentab\.com\/init#p=([A-Za-z0-9_-]+)\n/.exec(text(last));
        if (link === null) {
          // The badge waits for hosting; the fake card host serves the directory init wrote.
          expect(text(last)).toMatch(/badge waits for the card to be hosted/);
          resume = [];
          continue;
        }
        const step = /awaits the owner's signature: .* run this command again with --step (\w+) --tx <transaction hash>/.exec(text(last))?.[1] ?? '';
        steps.push(step);
        const request = JSON.parse(Buffer.from(link[1] ?? '', 'base64url').toString('utf8')) as {
          v: number;
          role: string;
          sender: string;
          steps: { kind: string; contract: { index: string; subindex: string }; receiveName: string; maxEnergy: string; parameter: string }[];
        };
        expect(request).toMatchObject({ v: 1, role: 'buyer', sender: s.owner });
        expect(request.steps).toHaveLength(1);
        const call = request.steps[0]!;
        expect(call.kind).toBe('update');
        // The same fingerprint the /init page shows as "Parameter SHA-256" (SEC-15).
        expect(text(last)).toContain(`parameter SHA-256: ${toHex(sha256(fromHex(call.parameter)))}\n`);
        const signed = await browserWallet.signUpdate(
          { sender: request.sender, contract: { index: BigInt(call.contract.index), subindex: BigInt(call.contract.subindex) }, receiveName: call.receiveName, parameter: fromHex(call.parameter), amount: 0n },
          { energy: BigInt(call.maxEnergy), nonce: await s.chain.nextNonce(s.owner), expiry: BigInt(Date.parse('2026-11-19T12:00:00Z') / 1000 + 600) },
        );
        await s.chain.send(signed.blockItemHex);
        resume = ['--step', step, '--tx', signed.txHash];
      }
    } finally {
      browserWallet.destroy();
    }
    // The wallet's proof came from --wallet-key; the owner signed every call in the browser.
    expect(steps).toEqual(['register', 'setAgentWallet', 'sessionKey', 'badge']);
    // Every pasted hash was followed and checked, and the summary links each one.
    for (const step of steps) expect(text(last)).toMatch(new RegExp(`step ${step}: done https://ccdexplorer\\.io/testnet/transaction/[0-9a-f]{64}`));
    const plan = JSON.parse(await fsp.readFile(path.join(s.dir, '.opentab', 'onboard', 'plans', 'acme-bot.plan.json'), 'utf8')) as { tokenId: string };
    expect(text(last)).toMatch(/onboarding complete; the owner opens the line/);
    expect(text(last)).toContain(`${DEFAULT_WEB_URL}/line/${plan.tokenId}#p=`);
    expect(text(last)).not.toContain(`${new URL(BUYER_BASE).origin}/line/`);
    expect((await s.chain.agentOf(BigInt(plan.tokenId)))?.agentWallet).toBe(s.wallet);
  });

  it('without a wallet key, asks for the raw proof over the 162 bytes and points at the guide', async () => {
    const s = await setup();
    s.chain.balances.set(s.owner, 50_000_000n);
    const c = captureIo({ HOME: s.env.HOME, OPENTAB_KEYD_KEY_DIR: s.env.OPENTAB_KEYD_KEY_DIR }, undefined, ['y']);
    expect(await runCli(without(s.args('buyer'), '--wallet-key'), c.io, envFactory({ onboardChain: s.chain }))).toBe(EXIT_RUN_AGAIN);
    expect(text(c)).toMatch(/WAIT setAgentWallet awaits the agent wallet's proof: sign the 162 bytes below with raw ed25519/);
    // The tag "CIS-8004/v1/setAgentWallet" in ASCII, then 136 more bytes.
    expect(text(c)).toMatch(/agent wallet signs \(raw ed25519, 162 bytes\): 4349532d383030342f76312f7365744167656e7457616c6c6574[0-9a-f]{272}\n/);
    expect(text(c)).toContain(`guide: ${DEFAULT_WEB_URL}/guides/agent-wallet`);
  });

  it('names every missing option, checks --base-url, and refuses options that differ from the saved plan', async () => {
    const s = await setup();
    const none = captureIo(s.env);
    expect(await runCli(['init'], none.io, envFactory({ onboardChain: s.chain }))).toBe(2);
    expect(none.err.join('')).toMatch(/usage: init needs --role buyer\|seller, --name <agent name>, --owner <owner account>, --wallet <agent wallet account> and --base-url/);
    const noBase = captureIo(s.env);
    expect(await runCli(without(s.args('buyer'), '--base-url'), noBase.io, envFactory({ onboardChain: s.chain }))).toBe(2);
    expect(noBase.err.join('')).toMatch(/--base-url <https URL that will serve the cards>/);
    const pathed = captureIo(s.env);
    expect(await runCli(s.args('seller').map((a) => (a === SELLER_BASE ? `${SELLER_BASE}/agent` : a)), pathed.io, envFactory({ onboardChain: s.chain }))).toBe(2);
    expect(pathed.err.join('')).toMatch(/a seller's --base-url must be an origin with no path, e\.g\. https:\/\/api\.acme\.example:/);
    const http = captureIo(s.env);
    expect(await runCli(s.args('buyer').map((a) => (a === BUYER_BASE ? 'http://cards.acme.example' : a)), http.io, envFactory({ onboardChain: s.chain }))).toBe(2);
    expect(http.err.join('')).toMatch(/--base-url must be an https URL/);
    // A saved plan wins over the options, so options naming another agent are refused, not ignored.
    s.chain.balances.set(s.owner, 50_000_000n);
    expect(await runCli([...s.args('buyer'), '--yes'], captureIo(s.env).io, envFactory({ onboardChain: s.chain }))).toBe(EXIT_RUN_AGAIN);
    const sent = s.chain.txCount;
    const other = accountFor('another wallet');
    const mismatch = captureIo(s.env);
    expect(await runCli([...s.args('buyer').map((a) => (a === s.wallet ? other : a)), '--yes'], mismatch.io, envFactory({ onboardChain: s.chain }))).toBe(1);
    expect(mismatch.err.join('')).toContain(`plan_mismatch: the saved plan ${path.join(s.dir, '.opentab', 'onboard', 'plans', 'acme-bot.plan.json')} is for another agent: --wallet (the plan's: ${s.wallet})`);
    expect(s.chain.txCount).toBe(sent);
  });

  it('names an owner or agent wallet that is not an account, before anything is built', async () => {
    const s = await setup();
    s.chain.balances.set(s.owner, 50_000_000n);
    const missing = new Set<string>();
    const balance = s.chain.balance.bind(s.chain);
    // The live adapter refuses an address the node does not know with no_account (GrpcOnboardChain).
    s.chain.balance = async (address: string) => {
      if (missing.has(address)) throw new OnboardError('no_account', `${address} is not an account on this chain`);
      return balance(address);
    };
    for (const [who, address] of [['the agent wallet (--wallet)', s.wallet], ['the owner (--owner)', s.owner]] as const) {
      missing.clear();
      missing.add(address);
      const c = captureIo(s.env);
      expect(await runCli([...s.args('buyer'), '--yes'], c.io, envFactory({ onboardChain: s.chain }))).toBe(1);
      expect(c.err.join('')).toContain(`no_account: ${who} ${address} is not an account on Concordium testnet: check the address, or create the account in Browser Wallet`);
      expect(s.chain.txCount).toBe(0);
    }
  });

  it('onboards a buyer with an EVM session key (--key-type secp256k1): keyd makes it, the link names its namespace', async () => {
    const s = await setup();
    s.chain.balances.set(s.owner, 50_000_000n);
    const evmArgs = [...s.args('buyer'), '--key-type', 'secp256k1', '--yes'];
    expect(await runCli(evmArgs, captureIo(s.env).io, envFactory({ onboardChain: s.chain }))).toBe(EXIT_RUN_AGAIN);
    const c = captureIo(s.env);
    expect(await runCli(evmArgs, c.io, envFactory({ onboardChain: s.chain, cardDir: s.cards }))).toBe(0);
    const plan = JSON.parse(await fsp.readFile(path.join(s.dir, '.opentab', 'onboard', 'plans', 'acme-bot.plan.json'), 'utf8')) as {
      tokenId: string;
      spec: { sessionKey: Record<string, unknown> };
      sessionKey: { publicKey: string; keyIdHex: string };
    };
    expect(plan.spec.sessionKey).toMatchObject({ name: 'acme-bot', role: 'buyer', keyType: 'secp256k1', namespace: 'eip155:84532' });
    const pk = fromHex(plan.sessionKey.publicKey, 33);
    const keyId = secp256k1KeyId(pk, 'eip155:84532');
    expect(plan.sessionKey.keyIdHex).toBe(toHex(encodeExternalKeyId(keyId)));
    expect(await s.chain.ownerOfKey(keyId)).toEqual({ owner: s.owner, status: 'Active' });
    expect(text(c)).toMatch(/onboarding complete; the owner opens the line/);
    expect(text(c)).toContain(`session key: EVM (secp256k1) ${evmAddress(pk)} under eip155:84532, bound with an ethereum-personal-sign proof`);
    const link = new RegExp(`https://opentab\\.example/line/${plan.tokenId}#p=([A-Za-z0-9_-]+)`).exec(text(c));
    expect(JSON.parse(Buffer.from(link?.[1] ?? '', 'base64url').toString('utf8'))).toMatchObject({ v: 1, sessionKey: plan.sessionKey.publicKey, sessionKeyNamespace: 'eip155:84532' });

    // Resuming the plan with another key form is refused, not ignored.
    for (const [extra, words] of [
      [['--key-type', 'ed25519'], "--key-type (the plan's: secp256k1)"],
      [['--key-type', 'secp256k1', '--namespace', 'eip155:1'], "--namespace (the plan's: eip155:84532)"],
    ] as const) {
      const sent = s.chain.txCount;
      const mismatch = captureIo(s.env);
      expect(await runCli([...s.args('buyer'), ...extra, '--yes'], mismatch.io, envFactory({ onboardChain: s.chain }))).toBe(1);
      expect(mismatch.err.join('')).toContain(`plan_mismatch: the saved plan`);
      expect(mismatch.err.join('')).toContain(words);
      expect(s.chain.txCount).toBe(sent);
    }
  });

  it('keeps an ed25519 buyer plan as it was, and refuses to resume it as an EVM key', async () => {
    const s = await setup();
    s.chain.balances.set(s.owner, 50_000_000n);
    expect(await runCli([...s.args('buyer'), '--yes'], captureIo(s.env).io, envFactory({ onboardChain: s.chain }))).toBe(EXIT_RUN_AGAIN);
    const plan = JSON.parse(await fsp.readFile(path.join(s.dir, '.opentab', 'onboard', 'plans', 'acme-bot.plan.json'), 'utf8')) as { spec: { sessionKey: Record<string, unknown> } };
    expect(plan.spec.sessionKey).toEqual({ name: 'acme-bot', role: 'buyer', mustExist: false, expectedPublicKey: null });
    const mismatch = captureIo(s.env);
    expect(await runCli([...s.args('buyer'), '--key-type', 'secp256k1', '--yes'], mismatch.io, envFactory({ onboardChain: s.chain }))).toBe(1);
    expect(mismatch.err.join('')).toContain("--key-type (the plan's: ed25519)");
  });

  it('refuses EVM key options that do not fit, before anything is saved or sent', async () => {
    const s = await setup();
    s.chain.balances.set(s.owner, 50_000_000n);
    for (const [args, words] of [
      [[...s.args('seller'), '--key-type', 'secp256k1'], "only a buyer's session key may be an EVM (secp256k1) key; a seller's is ed25519"],
      [[...s.args('buyer'), '--namespace', 'eip155:84532'], '--namespace is the eip155 chain of an EVM session key: give it with --key-type secp256k1'],
      [[...s.args('buyer'), '--key-type', 'ed25519', '--namespace', 'eip155:84532'], 'give it with --key-type secp256k1'],
      [[...s.args('buyer'), '--key-type', 'rsa'], '--key-type must be ed25519 (the default) or secp256k1'],
      [[...s.args('buyer'), '--key-type', 'secp256k1', '--namespace', 'eip155:0'], '--namespace must be eip155:<chain id> (1 to 32 digits, no leading zero)'],
      [[...s.args('buyer'), '--key-type', 'secp256k1', '--namespace', 'eip155:084532'], 'no leading zero'],
      [[...s.args('buyer'), '--key-type', 'secp256k1', '--namespace', 'ccdtab:session-v1'], '--namespace must be eip155:<chain id>'],
    ] as const) {
      const c = captureIo(s.env);
      expect(await runCli([...args, '--yes'], c.io, envFactory({ onboardChain: s.chain }))).toBe(2);
      expect(c.err.join('')).toMatch(/^opentab: usage: /);
      expect(c.err.join('')).toContain(words);
    }
    expect(s.chain.txCount).toBe(0);
    await expect(fsp.readdir(path.join(s.dir, '.opentab', 'onboard', 'plans'))).rejects.toThrow();
  });

  it('refuses a wallet equal to the owner and a missing role', async () => {
    const s = await setup();
    const same = s.args('buyer').map((a) => (a === s.wallet ? s.owner : a));
    const c = captureIo(s.env);
    expect(await runCli(same, c.io, envFactory({ onboardChain: s.chain }))).toBe(1);
    expect(c.err.join('')).toMatch(/wallet_is_owner/);
    expect(await runCli(['init', '--name', 'x'], captureIo(s.env).io, envFactory({ onboardChain: s.chain }))).toBe(2);
  });
});
