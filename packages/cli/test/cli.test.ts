import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { ed25519PublicKey, fromHex, toHex, utf8 } from '@opentab/codec';
import { buildAgentCard, KeyFileOwnerSigner, localBadge, OnboardError, sha256Hex } from '@opentab/onboard';
import { agentBadge } from '@opentab/registry';
import { describe, expect, it } from 'vitest';
import { parsePrices } from '../../../services/tab-gate/src/prices.js';
import { accountFor, bytes32, FakeChain, tempDir, walletExportFile } from '../../onboard/test/fakes.js';
import { runCli } from '../src/cli.js';
import type { CommandEnv, VerifyChainOptions } from '../src/commands/env.js';
import { EXIT_RUN_AGAIN } from '../src/commands/init.js';
import type { SettleRequest } from '../src/commands/tab.js';
import { allowedUrl, cliConfig, DEFAULT_EVIDENCE_URL, DEFAULT_WEB_URL } from '../src/config.js';
import { CliError } from '../src/errors.js';
import type { IndexedBureauEvent } from '../src/indexer.js';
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
}

function envFactory(parts: EnvParts) {
  return (io: CliIo, config: ReturnType<typeof cliConfig>): CommandEnv => ({
    io,
    config:
      parts.world === undefined
        ? config
        : { ...config, anchorAccount: parts.world.ctx.anchorAccount, drpAnchorAccounts: [parts.world.ctx.anchorAccount] },
    verifyChain: async (opts?: VerifyChainOptions) => {
      parts.chainOptions?.push(opts);
      if (parts.world === undefined) throw new Error('no chain');
      return parts.world.chain;
    },
    agentRegistry: async () => {
      throw new Error('no agent registry');
    },
    indexer: () => (parts.events === undefined ? null : { events: async () => parts.events ?? [] }),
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
    expect(text(c)).toMatch(/Environment: OPENTAB_EVIDENCE_URL \(the bundle of `verify demo` without --bundle;/);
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

  it('refuses bad configuration', async () => {
    const c = captureIo({ INDEXER_URL: 'http://indexer.example' });
    expect(await runCli(['verify', 'tx', 'ab'.repeat(32)], c.io, envFactory({}))).toBe(1);
    expect(c.err.join('')).toMatch(/bad_config: INDEXER_URL must be https/);
    expect(() => cliConfig({ OPENTAB_GRPC_PORT: 'x' })).toThrow();
    expect(() => cliConfig({ OPENTAB_BUREAU: 'x' })).toThrow();
    expect(cliConfig({ OPENTAB_BUREAU: '<5,0>', INDEXER_URL: 'http://localhost:8080/' })).toMatchObject({ bureau: { index: 5n }, indexerUrl: 'http://localhost:8080' });
    expect(() => cliConfig({ OPENTAB_DRP_ANCHOR_ACCOUNTS: 'not-an-account' })).toThrow(/OPENTAB_DRP_ANCHOR_ACCOUNTS must be a comma-separated list/);
    expect(() => cliConfig({ OPENTAB_DRP_ANCHOR_ACCOUNTS: ' , ' })).toThrow(/OPENTAB_DRP_ANCHOR_ACCOUNTS/);
  });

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
    const lineOut = captureIo({ INDEXER_URL: 'https://indexer.opentab.example' });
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

  it('verify demo reads a bundle from a file, a URL, OPENTAB_EVIDENCE_URL, PUBLIC_BASE_URL or the hosted default', async () => {
    const w = makeWorld();
    const json = utf8(JSON.stringify(w.bundle()));
    const file = captureIo();
    file.files.set('bundle.json', json);
    expect(await runCli(['verify', 'demo', '--bundle', 'bundle.json'], file.io, envFactory({ world: w }))).toBe(0);
    expect(text(file)).toMatch(/PASS evidence bundle run-1 \(golden path\)/);
    const seen: string[] = [];
    const fetchImpl = (async (u: string | URL) => {
      seen.push(String(u));
      return new Response(json);
    }) as typeof fetch;
    const viaBase = captureIo({ PUBLIC_BASE_URL: 'https://opentab.example' }, fetchImpl);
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
    // OPENTAB_EVIDENCE_URL wins over PUBLIC_BASE_URL, and --bundle over both.
    seen.length = 0;
    const viaEnv = captureIo({ OPENTAB_EVIDENCE_URL: 'https://mirror.opentab.example/runs/r1.json', PUBLIC_BASE_URL: 'https://opentab.example' }, fetchImpl);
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
    // OPENTAB_EVIDENCE_URL and PUBLIC_BASE_URL (a web app run locally) pass the configuration check,
    // so the bundle they name is fetched, not refused as a usage error.
    const local = captureIo({ OPENTAB_EVIDENCE_URL: 'http://localhost:3000/evidence/latest.json' }, fetchImpl);
    expect(await runCli(['verify', 'demo'], local.io, envFactory({ world: w })), local.err.join('')).toBe(0);
    const base = captureIo({ PUBLIC_BASE_URL: 'http://127.0.0.1:3000' }, fetchImpl);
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
    // Other verify commands keep the per-read retry budget only.
    const tx = captureIo();
    const txOptions: (VerifyChainOptions | undefined)[] = [];
    await runCli(['verify', 'tx', w.hashes.register], tx.io, envFactory({ world: w, chainOptions: txOptions }));
    expect(txOptions).toEqual([{}]);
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
  it('line open prints the consent URL from PUBLIC_BASE_URL, else on OpenTab’s web app', async () => {
    const key = toHex(ed25519PublicKey(bytes32('k')));
    const c = captureIo({ PUBLIC_BASE_URL: 'https://opentab.example' });
    expect(await runCli(['line', 'open', '--token', '41', '--owner', OWNER, '--session-key', key], c.io, envFactory({}))).toBe(0);
    const url = /https:\/\/opentab\.example\/line\/41#p=([A-Za-z0-9_-]+)/.exec(text(c));
    expect(url).not.toBeNull();
    expect(JSON.parse(Buffer.from(url?.[1] ?? '', 'base64url').toString('utf8'))).toMatchObject({ v: 1, sessionKey: key, lineLimit: '100000000' });
    const hosted = captureIo();
    expect(await runCli(['line', 'open', '--token', '41', '--owner', OWNER, '--session-key', key], hosted.io, envFactory({}))).toBe(0);
    expect(text(hosted)).toContain(`${DEFAULT_WEB_URL}/line/41#p=`);
    expect(await runCli(['line', 'open', '--token', 'x', '--owner', OWNER, '--session-key', key], c.io, envFactory({}))).toBe(2);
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
    const c = captureIo({ FACILITATOR_URL: 'https://facilitator.opentab.example' });
    const args = ['tab', 'settle', '7', '--url', 'https://meter.opentab.example/v1/x', '--wallet-key', '/k/W.export', '--key', 'scout', '--through', 'previous'];
    expect(await runCli(args, c.io, envFactory({ settled }))).toBe(0);
    expect(settled[0]).toEqual({ tabId: 7n, origin: 'https://meter.opentab.example', walletKeyFile: '/k/W.export', keyName: 'scout', maxPricePerCall: 1_000_000n, through: 'previous' });
    expect(text(c)).toMatch(/paid to the seller wallet: 4\.000000 CCD/);
    expect(await runCli(args, captureIo().io, envFactory({ settled }))).toBe(2);
    expect(await runCli([...args.slice(0, 4), 'http://x.example'], c.io, envFactory({ settled }))).toBe(2);
  });

  it('gate up prints the env file and docker line without secrets', async () => {
    const c = captureIo({ FACILITATOR_URL: 'https://facilitator.opentab.example' });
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
      expect(await runCli(next, captureIo({ FACILITATOR_URL: 'https://f.opentab.example' }).io, envFactory({}))).toBe(2);
    }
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
    // The RepairResult fields this command reads (agents/notary src/repair/repair.ts).
    const answer = (patch: object = {}) => ({
      token: '5',
      card: { sha256: card.sha256, size: card.bytes.length, utf8: utf8Card, base64: Buffer.from(card.bytes).toString('base64') },
      changes: { notes: [], unfixable: ['url.public_host: the host stays as it is'], diff: [{ path: 'capabilities.extensions', op: 'add', after: 'badge' }] },
      hosting: { agentUri: 'https://customer.example/cards/x.json', steps: ['Serve the bytes at the URL.', 'Sign setAgentURI.'] },
      setAgentUri: { contract: '<12802,0>', receiveName: 'CIS-8004.setAgentURI', sender: owner, amountMicroCcd: '0', parameterHex: '08', source: 'local' },
      ...patch,
    });
    const requests: unknown[] = [];
    const run = async (body: unknown, status = 200, extra: string[] = [], headers: Record<string, string> = {}) => {
      const c = captureIo({ NOTARY_URL: 'https://notary.opentab.example' }, (async (_u: string, init?: RequestInit) => {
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
    expect((await run(answer({ card: { sha256: '00'.repeat(32), utf8: utf8Card } }))).out).toMatch(/FAIL card bytes hash to the stated SHA-256/);
    expect((await run(answer({ token: '6' }))).out).toMatch(/FAIL repair is for this agent/);
    const ownerBadge = buildAgentCard({ ...{ name: 'C', description: 'd', skills: [], publicBaseUrl: 'https://customer.example' }, agentWallet: owner, badge: localBadge({ tokenId: 5n, owner, agentWallet: owner }) });
    const wrong = await run(answer({ card: { utf8: new TextDecoder().decode(ownerBadge.bytes), sha256: ownerBadge.sha256 } }));
    expect(wrong.out).toMatch(/FAIL badge passes for the on-chain owner and agent wallet: agentWallet does not equal the agent wallet/);
    const required = Buffer.from(JSON.stringify({ x402Version: 2, accepts: [{ scheme: 'exact', amount: '20000000' }] })).toString('base64');
    expect((await run({}, 402, [], { 'PAYMENT-REQUIRED': required })).out).toMatch(/asks for an x402 exact payment of 20 CCD/);
    expect((await run({}, 402)).out).toMatch(/asks for an x402 exact payment;/);
    expect((await run({ nope: true })).code).toBe(1);
    expect(sha256Hex(card.bytes)).toBe(card.sha256);
    const notBadge = captureIo({ NOTARY_URL: 'https://notary.opentab.example' });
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
    const env = { HOME: dir, KEYD_KEY_DIR: path.join(dir, 'keyd'), PUBLIC_BASE_URL: 'https://opentab.example' };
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
      /next: put your API behind tab-gate: FACILITATOR_URL=https:\/\/pay\.useopentab\.com opentab gate up --seller-token \d+ --key acme-bot --upstream <your API> --public-url https:\/\/api\.acme\.example --prices <the --prices table you registered> /,
    );
    const again = captureIo({ ...s.env, FACILITATOR_URL: 'https://facilitator.opentab.example' });
    expect(await runCli([...s.args('seller'), '--yes', '--prices', '{"GET /v1/*": "2000000"}'], again.io, envFactory({ onboardChain: s.chain, cardDir: s.cards }))).toBe(0);
    expect(text(again)).toContain(`FACILITATOR_URL=https://facilitator.opentab.example opentab gate up --seller-token `);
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
    // No PUBLIC_BASE_URL: the links go to OpenTab's web app, never to the agent's card host.
    const env = { HOME: s.env.HOME, KEYD_KEY_DIR: s.env.KEYD_KEY_DIR };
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
    const c = captureIo({ HOME: s.env.HOME, KEYD_KEY_DIR: s.env.KEYD_KEY_DIR }, undefined, ['y']);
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

  it('refuses a wallet equal to the owner and a missing role', async () => {
    const s = await setup();
    const same = s.args('buyer').map((a) => (a === s.wallet ? s.owner : a));
    const c = captureIo(s.env);
    expect(await runCli(same, c.io, envFactory({ onboardChain: s.chain }))).toBe(1);
    expect(c.err.join('')).toMatch(/wallet_is_owner/);
    expect(await runCli(['init', '--name', 'x'], captureIo(s.env).io, envFactory({ onboardChain: s.chain }))).toBe(2);
  });
});
