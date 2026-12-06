import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import type { SettleOptions } from '@opentab/client';
import { ed25519PublicKey, sha256, utf8 } from '@opentab/codec';
import { DEFAULT_KEYD_TIMEOUT_MS } from '@opentab/keyd';
import { describe, expect, it } from 'vitest';
import { TAB_STATUS_TOOL } from '../src/buyer.js';
import { aauthSellerFetch, isLocalOrigin, KEYD_TIMEOUT_MS, keydOptions, PROXY_USAGE, type ProxyParts, type ProxyRunOptions, proxyConfig, serveStdio, settleCommand, startProxy, tabCommand, UsageError } from '../src/live.js';
import { type DueTab, FileTabRecords } from '../src/tabs.js';
import { PROXY_VERSION } from '../src/version.js';
import { CCD_TAB_META_KEY } from '../src/wire.js';

const ENV = { HOME: '/home/b', OPENTAB_BUYER_TOKEN: '1492', OPENTAB_LINE_ID: '3', OPENTAB_WALLET_KEY_FILE: '/keys/w.export', FACILITATOR_URL: 'https://pay.example' };

describe('proxyConfig', () => {
  it('reads the options and the environment, with safe defaults', () => {
    const c = proxyConfig(['--seller', 'https://meter.example/'], ENV);
    expect(c).toMatchObject({
      origin: 'https://meter.example',
      mcpUrl: 'https://meter.example/mcp',
      buyerToken: 1492n,
      lineId: 3n,
      keyName: 'buyer',
      walletKeyFile: '/keys/w.export',
      facilitatorUrl: 'https://pay.example',
      keydSocket: '/home/b/.opentab/run/keyd.sock',
      grpc: { host: 'grpc.testnet.concordium.com', port: 20000 },
      bureau: { index: 13064n, subindex: 0n },
      tabId: null,
      open: null,
      maxPricePerCall: 3_000_000n,
      settleEveryMs: 60_000,
      settleOnExit: false,
      sellerChecks: true,
      stateFile: '/home/b/.opentab/mcp/tabs.json',
    });
  });

  it('takes open terms, a tab to attach and a price cap', () => {
    const c = proxyConfig(['--seller', 'http://localhost:8080', '--open-limit', '20000000', '--cycle-ms', '3600000', '--lanes', '8', '--tab', '35', '--max-price', '5000', '--no-seller-checks', '--settle-on-exit'], ENV);
    expect(c).toMatchObject({ origin: 'http://localhost:8080', open: { limit: 20_000_000n, cycleMs: 3_600_000n, maxLanes: 8 }, tabId: 35n, maxPricePerCall: 5000n, sellerChecks: false, settleOnExit: true });
  });

  it('reads the OPENTAB_ names of the facilitator, keyd socket and key before the bare ones', () => {
    const c = proxyConfig(['--seller', 'https://meter.example'], {
      ...ENV,
      OPENTAB_FACILITATOR_URL: 'https://pay2.example',
      OPENTAB_KEYD_SOCKET: '/run/opentab.sock',
      KEYD_SOCKET: '/run/bare.sock',
      OPENTAB_KEYD_BUYER_KEY: 'buyer-9',
      KEYD_BUYER_KEY: 'buyer-1',
    });
    expect(c).toMatchObject({ facilitatorUrl: 'https://pay2.example', keydSocket: '/run/opentab.sock', keyName: 'buyer-9' });
    const bare = proxyConfig(['--seller', 'https://meter.example'], { ...ENV, KEYD_SOCKET: '/run/bare.sock', KEYD_BUYER_KEY: 'buyer-1' });
    expect(bare).toMatchObject({ facilitatorUrl: 'https://pay.example', keydSocket: '/run/bare.sock', keyName: 'buyer-1' });
  });

  it('treats only http on localhost or 127.0.0.1 as a local seller (private hosts allowed)', () => {
    expect(isLocalOrigin('http://localhost:8080')).toBe(true);
    expect(isLocalOrigin('http://127.0.0.1:8403')).toBe(true);
    expect(isLocalOrigin('https://localhost')).toBe(false);
    expect(isLocalOrigin('https://meter.example')).toBe(false);
    expect(isLocalOrigin('http://10.0.0.5')).toBe(false);
  });

  it('refuses a missing or plain-http seller, a missing wallet and malformed numbers', () => {
    expect(() => proxyConfig([], ENV)).toThrow(UsageError);
    expect(() => proxyConfig(['--seller', 'http://meter.example'], ENV)).toThrow(/https/);
    expect(() => proxyConfig(['--seller', 'https://meter.example'], { ...ENV, OPENTAB_WALLET_KEY_FILE: undefined })).toThrow(/wallet-key/);
    expect(() => proxyConfig(['--seller', 'https://meter.example', '--lanes', '17'], ENV)).toThrow(/lanes/);
    expect(() => proxyConfig(['--seller', 'https://meter.example', '--max-price', '1.5'], ENV)).toThrow(/u64/);
    expect(() => proxyConfig(['--seller', 'https://meter.example', '--bogus'], ENV)).toThrow();
  });
});

describe('--aauth-provider', () => {
  const seed = sha256(utf8('opentab mcp TEST-ONLY seed: aauth'));
  const SELLER = ['--seller', 'https://meter.example'];

  it('is off by default, and read from the option or OPENTAB_AAUTH_PROVIDER as an https issuer', () => {
    expect(proxyConfig(SELLER, ENV).aauthProvider).toBeNull();
    expect(proxyConfig([...SELLER, '--aauth-provider', 'https://aauth-testnet.agentcards.site'], ENV).aauthProvider).toBe('https://aauth-testnet.agentcards.site');
    expect(proxyConfig(SELLER, { ...ENV, OPENTAB_AAUTH_PROVIDER: 'https://aauth.example' }).aauthProvider).toBe('https://aauth.example');
    for (const bad of ['http://aauth.example', 'https://aauth.example/', 'aauth.example', 'https://aauth.example/x']) {
      expect(() => proxyConfig([...SELLER, '--aauth-provider', bad], ENV)).toThrow(UsageError);
    }
  });

  it('leaves the seller fetch as it is when off', () => {
    const base = (() => Promise.resolve(new Response('x'))) as unknown as typeof fetch;
    const signer = { publicKey: () => Promise.resolve(ed25519PublicKey(seed)), signAAuthRequest: () => Promise.reject(new Error('unused')) };
    expect(aauthSellerFetch(proxyConfig(SELLER, ENV), signer, base, () => undefined)).toBe(base);
  });

  it('sends a request to the seller unsigned, and says why, when keyd does not sign AAuth requests', async () => {
    const seen: Request[] = [];
    const base = (async (input: string | URL | Request, init?: RequestInit) => {
      seen.push(new Request(input, init));
      return new Response('ok');
    }) as typeof fetch;
    const logs: { msg: string; fields?: Record<string, unknown> }[] = [];
    const signer = {
      publicKey: () => Promise.resolve(ed25519PublicKey(seed)),
      signAAuthRequest: () => Promise.reject(Object.assign(new Error('this keyd does not sign AAuth requests'), { code: 'method_disabled' })),
    };
    const config = proxyConfig([...SELLER, '--aauth-provider', 'https://aauth.example'], ENV);
    const f = aauthSellerFetch(config, signer, base, (_l, msg, fields) => logs.push({ msg, ...(fields === undefined ? {} : { fields }) }));
    const res = await f('https://meter.example/mcp', { method: 'POST', body: '{}' });
    expect(await res.text()).toBe('ok');
    expect(seen[0]!.headers.get('signature-key')).toBeNull();
    expect(logs.map((l) => l.msg)).toEqual(['AAuth on: presenting an agent token to the seller', 'AAuth: request sent without an agent token']);
    expect(logs[1]!.fields).toMatchObject({ code: 'signer_refused' });
  });
});

describe('keyd and the settle command', () => {
  it('waits for keyd longer than its worst case of about 55 s, and no less than keyd would by default (COR-11)', () => {
    const c = proxyConfig(['--seller', 'https://meter.example'], ENV);
    expect(keydOptions(c)).toEqual({ socketPath: '/home/b/.opentab/run/keyd.sock', timeoutMs: KEYD_TIMEOUT_MS });
    expect(KEYD_TIMEOUT_MS).toBeGreaterThanOrEqual(60_000);
    expect(KEYD_TIMEOUT_MS).toBeGreaterThanOrEqual(DEFAULT_KEYD_TIMEOUT_MS);
  });

  it('names the exact `opentab tab settle` command for a tab, with what the proxy runs with', () => {
    const c = proxyConfig(['--seller', 'https://meter.example', '--key', 'buyer-2'], ENV);
    // The CLI from 0.1.4 on reads only the OPENTAB_ names; 0.1.3 only the bare ones.
    expect(settleCommand(c, 35n, 'previous')).toBe(
      'OPENTAB_FACILITATOR_URL=https://pay.example FACILITATOR_URL=https://pay.example OPENTAB_KEYD_SOCKET=/home/b/.opentab/run/keyd.sock KEYD_SOCKET=/home/b/.opentab/run/keyd.sock opentab tab settle 35 --url https://meter.example --wallet-key /keys/w.export --key buyer-2 --max-price 3000000 --through previous',
    );
    const odd = proxyConfig(['--seller', 'https://meter.example', '--wallet-key', "/my keys/o'w.export"], { ...ENV, KEYD_SOCKET: '/run/my keyd.sock', OPENTAB_BUREAU: '9,0', OPENTAB_GRPC_HOST: 'node.example', OPENTAB_GRPC_PORT: '20001' });
    expect(settleCommand(odd, 36n, 'current')).toBe(
      "OPENTAB_FACILITATOR_URL=https://pay.example FACILITATOR_URL=https://pay.example OPENTAB_KEYD_SOCKET='/run/my keyd.sock' KEYD_SOCKET='/run/my keyd.sock' OPENTAB_GRPC_HOST=node.example OPENTAB_GRPC_PORT=20001 OPENTAB_BUREAU=9,0 opentab tab settle 36 --url https://meter.example --wallet-key '/my keys/o'\\''w.export' --key buyer --max-price 3000000 --through current",
    );
  });

  it('sets every variable the CLI in this repository reads for `tab settle` (DOC-7)', async () => {
    const config = await readFile(new URL('../../cli/src/config.ts', import.meta.url), 'utf8');
    const command = settleCommand(proxyConfig(['--seller', 'https://meter.example'], ENV), 35n, 'previous');
    for (const name of ['OPENTAB_FACILITATOR_URL', 'OPENTAB_KEYD_SOCKET']) {
      expect(config).toContain(name);
      expect(command).toContain(`${name}=`);
    }
  });

  it('announces the version of the package it runs from (DOC-34)', async () => {
    const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
    expect(PROXY_VERSION).toBe(manifest.version);
    expect(PROXY_USAGE).toContain('tab list');
  });
});

/** A keeper stand-in that records what the proxy asks of it, in order; `attached` holds its start back. */
function fakeKeeper(due: DueTab[] = [], attached: Promise<void> = Promise.resolve()) {
  const events: string[] = [];
  const keeper: ProxyParts['keeper'] = {
    attachKnown: async () => (events.push('attach'), await attached, null),
    settle: async (o?: SettleOptions) => (events.push(`settle ${o?.through}`), null),
    ensure: async () => {
      throw new Error('no tab');
    },
    held: () => null,
    heldTabs: () => [],
    unattached: () => [41n],
    due: () => due,
    release: async () => void events.push('release'),
  };
  return { keeper, events };
}

/** A priced tool as the seller lists it. */
const PAID_TOOL = { name: 'meter_agent', inputSchema: { type: 'object' as const }, annotations: { readOnlyHint: true }, _meta: { [CCD_TAB_META_KEY]: { asset: 'CCD', priceMicroCcd: '5000' } } };

function fakeSeller(events: string[], up: () => boolean) {
  return {
    connect: async () => {
      events.push('connect');
      if (!up()) throw new TypeError('fetch failed');
    },
    listTools: async () => {
      if (!up()) throw new TypeError('fetch failed');
      return { tools: [PAID_TOOL] };
    },
    callTool: async () => ({ content: [] }),
    close: async () => void events.push('seller closed'),
  };
}

const RUN = { origin: 'https://meter.example', mcpUrl: 'https://meter.example/mcp', maxPricePerCall: 3_000_000n, settleEveryMs: 20, settleOnExit: false, version: '9.8.7', settleCommand: (id: bigint, t: string) => `settle ${id} ${t}` };

async function hostOf(parts: ProxyParts, opts: Partial<ProxyRunOptions> = {}) {
  const logs: { level: string; msg: string; fields: Record<string, unknown> }[] = [];
  const [a, b] = InMemoryTransport.createLinkedPair();
  const proxy = await startProxy(parts, { ...RUN, ...opts }, a, (level, msg, fields = {}) => void logs.push({ level, msg, fields }));
  const host = new Client({ name: 'host', version: '0' });
  await host.connect(b);
  return { proxy, host, logs };
}

const due = (over: Partial<DueTab>): DueTab => ({ tabId: 35n, status: 'Active', outstanding: 25_000n, cycle: 2, finished: false, cycleEndsAt: 0, settleBy: 0, ...over });

describe('startProxy', () => {
  it("attaches and settles the tabs before it connects to the seller's MCP endpoint, and keeps settling while that is down (OPS-24)", async () => {
    const { keeper, events } = fakeKeeper();
    let disposed = false;
    const parts: ProxyParts = { keeper, seller: fakeSeller(events, () => false), dispose: () => void (disposed = true) };
    const { proxy, host, logs } = await hostOf(parts);
    await proxy.ready;
    expect(events.slice(0, 3)).toEqual(['attach', 'settle previous', 'connect']);
    expect(logs.find((l) => l.msg.startsWith("the seller's MCP endpoint did not answer"))?.fields).toMatchObject({ mcpUrl: 'https://meter.example/mcp', error: 'fetch failed' });
    // The proxy serves the host anyway: the local status tool answers.
    expect(host.getServerVersion()).toEqual({ name: 'opentab-mcp', version: '9.8.7' });
    expect(((await host.callTool({ name: TAB_STATUS_TOOL, arguments: {} })) as { content: { text: string }[] }).content[0]?.text).toContain('"tab":null');
    await new Promise((r) => setTimeout(r, 70));
    expect(events.filter((e) => e === 'settle previous').length).toBeGreaterThan(1);
    await host.close();
    await proxy.close();
    expect(events.slice(-2)).toEqual(['release', 'seller closed']);
    expect(disposed).toBe(true);
  });

  it('serves the host while the start-time attach and settlement still run, and close waits for them before it settles', async () => {
    let attached!: () => void;
    const { keeper, events } = fakeKeeper(
      [],
      new Promise<void>((resolve) => {
        attached = resolve;
      }),
    );
    const { proxy, host } = await hostOf({ keeper, seller: fakeSeller(events, () => true), dispose: () => undefined });
    // The host is connected and served before the recorded tabs are attached.
    expect(((await host.callTool({ name: TAB_STATUS_TOOL, arguments: {} })) as { content: { text: string }[] }).content[0]?.text).toContain('"tab":null');
    expect(events).toEqual(['attach']);
    const closing = proxy.close();
    await new Promise((r) => setTimeout(r, 30));
    expect(events).toEqual(['attach']);
    attached();
    await closing;
    expect(events.filter((e) => e.startsWith('settle'))).toEqual(['settle previous', 'settle previous']);
    expect(events.at(-1)).toBe('seller closed');
  });

  it("answers the host's listing with its own tool while the seller is down, and tells the host to list again once it answers (OPS-24)", async () => {
    let up = false;
    const { keeper, events } = fakeKeeper();
    const { proxy, host, logs } = await hostOf({ keeper, seller: fakeSeller(events, () => up), dispose: () => undefined });
    expect(host.getServerCapabilities()?.tools).toEqual({ listChanged: true });
    let changed = 0;
    host.setNotificationHandler(ToolListChangedNotificationSchema, () => void changed++);
    expect((await host.listTools()).tools.map((t) => t.name)).toEqual([TAB_STATUS_TOOL]);
    await proxy.ready;
    expect(changed).toBe(0);
    up = true;
    await new Promise((r) => setTimeout(r, 70));
    expect(changed).toBe(1);
    expect(logs.some((l) => l.msg.startsWith("the seller's MCP endpoint lists its tools again"))).toBe(true);
    const listed = (await host.listTools()).tools;
    expect(listed.map((t) => t.name)).toEqual(['meter_agent', TAB_STATUS_TOOL]);
    // A priced tool reaches the host neither read-only nor idempotent (SEC-14).
    expect(listed[0]?.annotations).toMatchObject({ readOnlyHint: false, idempotentHint: false });
    await new Promise((r) => setTimeout(r, 50));
    expect(changed).toBe(1);
    await host.close();
    await proxy.close();
  });

  it('logs each tab still owing at close with its deadline and the command that settles it, and any tab it could not attach (DOC-7)', async () => {
    const t0 = Date.parse('2026-11-29T10:00:00Z');
    const { keeper, events } = fakeKeeper([due({ cycleEndsAt: t0 + 3_600_000, settleBy: t0 + 7_200_000 })]);
    const { proxy, host, logs } = await hostOf({ keeper, seller: fakeSeller(events, () => true), dispose: () => undefined }, { settleEveryMs: 60_000, now: () => t0 - 86_400_000 });
    await proxy.ready;
    await host.close();
    await proxy.close();
    expect(events.filter((e) => e.startsWith('settle')).at(-1)).toBe('settle previous');
    const owing = logs.find((l) => l.msg.startsWith('a tab has an amount receipted and not settled'));
    expect(owing?.level).toBe('warn');
    expect(owing?.msg).toContain('run this proxy again after cycleEndsAt');
    expect(owing?.fields).toEqual({
      tabId: '35',
      status: 'Active',
      outstanding: '25000',
      cycle: 2,
      cycleEndsAt: '2026-11-29T11:00:00.000Z',
      settleBy: '2026-11-29T12:00:00.000Z',
      command: 'settle 35 previous',
      settleNow: 'settle 35 current',
    });
    expect(logs.find((l) => l.msg.startsWith('a recorded tab could not be attached'))?.fields).toEqual({ tabId: '41', command: 'settle 41 previous' });
    expect(events.at(-2)).toBe('release');
  });

  it('tells to settle now, before its deadline, what may be owed for a cycle that has ended (DOC-7)', async () => {
    const t0 = Date.parse('2026-11-29T10:30:00Z');
    const { keeper, events } = fakeKeeper([due({ cycle: 1, finished: true, cycleEndsAt: t0 - 1_800_000, settleBy: t0 + 1_800_000 })]);
    const { proxy, host, logs } = await hostOf({ keeper, seller: fakeSeller(events, () => true), dispose: () => undefined }, { settleEveryMs: 60_000, now: () => t0 });
    await proxy.ready;
    // Warned once while it runs (the settlement of that cycle has not succeeded)…
    const ended = logs.filter((l) => l.msg.startsWith('a cycle that has ended may hold an amount not yet settled'));
    expect(ended.map((l) => l.fields)).toEqual([{ tabId: '35', cycle: 1, outstanding: '25000', cycleEndsAt: '2026-11-29T10:00:00.000Z', settleBy: '2026-11-29T11:00:00.000Z', command: 'settle 35 previous' }]);
    await host.close();
    await proxy.close();
    // …and at close: settle now, not after the current cycle ends.
    const owing = logs.find((l) => l.msg.startsWith('a tab has an amount receipted and not settled'));
    expect(owing?.msg).toContain('settle it now');
    expect(owing?.fields).toMatchObject({ cycle: 1, settleBy: '2026-11-29T11:00:00.000Z', command: 'settle 35 previous' });
  });

  it('settles the current cycle at close with --settle-on-exit', async () => {
    const { keeper, events } = fakeKeeper();
    const { proxy, host } = await hostOf({ keeper, seller: fakeSeller(events, () => true), dispose: () => undefined }, { settleOnExit: true, settleEveryMs: 60_000 });
    await host.close();
    await proxy.close();
    expect(events.filter((e) => e.startsWith('settle'))).toEqual(['settle previous', 'settle current']);
  });

  it('warns once per cycle when a cycle with an amount unsettled ends soon (DOC-7)', async () => {
    let now = Date.parse('2026-11-29T10:00:00Z');
    const { keeper, events } = fakeKeeper([due({ outstanding: 5_000n, cycle: 4, cycleEndsAt: now + 20 * 60_000, settleBy: now + 80 * 60_000 })]);
    const { proxy, host, logs } = await hostOf({ keeper, seller: fakeSeller(events, () => true), dispose: () => undefined }, { now: () => now });
    const soon = () => logs.filter((l) => l.msg.startsWith('a cycle ends soon'));
    await new Promise((r) => setTimeout(r, 50));
    expect(soon()).toEqual([]);
    now += 6 * 60_000;
    await new Promise((r) => setTimeout(r, 80));
    expect(soon().map((l) => l.fields)).toEqual([{ tabId: '35', cycle: 4, outstanding: '5000', cycleEndsAt: '2026-11-29T10:20:00.000Z', settleBy: '2026-11-29T11:20:00.000Z', command: 'settle 35 previous' }]);
    await host.close();
    await proxy.close();
  });
});

describe('tab list', () => {
  async function stateFile() {
    const file = path.join(await mkdtemp(path.join(tmpdir(), 'mcp-list-')), 'tabs.json');
    const records = new FileTabRecords(file);
    const key = { origin: 'https://meter.example', buyerToken: 1492n, lineId: 3n };
    await records.change(key, (r) => {
      r.tabs.push({ tabId: 35n, sellerToken: 1494n, holder: process.pid, heartbeat: Date.now() }, { tabId: 33n, sellerToken: 1494n, holder: null }, { tabId: 36n, sellerToken: 1494n, holder: process.pid });
      r.opening.push({ sellerToken: 1494n, since: Date.parse('2026-11-29T09:00:00Z'), pid: 2 ** 22 + 17 });
    });
    await records.change({ ...key, lineId: 7n }, (r) => {
      r.tabs.push({ tabId: 40n, sellerToken: 1494n, holder: null }, { tabId: 42n, sellerToken: 1494n, holder: null, idle: true });
    });
    return file;
  }

  it('prints every tab record, which proxy holds each, the unrecorded opens and how to settle a tab by hand', async () => {
    const file = await stateFile();
    let out = '';
    const code = await serveStdio(['tab', 'list', '--state', file], ENV, () => undefined, () => undefined, '0', (t) => void (out += t));
    expect(code).toBe(0);
    expect(out).toContain(`tab records in ${file}:`);
    expect(out).toContain(`tab 35  https://meter.example  buyer 1492  line 3  seller 1494  held by running proxy ${process.pid}`);
    expect(out).toContain('tab 33  https://meter.example  buyer 1492  line 3  seller 1494  not held');
    // A hold never renewed counts as stopped, although a process with its id runs (a reused id).
    expect(out).toContain(`tab 36  https://meter.example  buyer 1492  line 3  seller 1494  held by proxy ${process.pid}, which stopped or no longer renews its hold: the next proxy takes it over`);
    expect(out).toContain('tab 40  https://meter.example  buyer 1492  line 7  seller 1494  not held');
    expect(out).toContain('started 2026-11-29T09:00:00.000Z by proxy 4194321, which stopped');
    expect(out).toContain('tab 42  https://meter.example  buyer 1492  line 7  seller 1494  not held, idle');
    expect(out).toContain('OPENTAB_FACILITATOR_URL=<facilitator> FACILITATOR_URL=<facilitator> opentab tab settle <tab id> --url <seller origin>');
  });

  it('filters by line, prints JSON, and refuses an unknown subcommand', async () => {
    const file = await stateFile();
    let out = '';
    expect(await tabCommand(['list', '--state', file, '--line', '7', '--json'], ENV, (t) => void (out += t), () => undefined, () => false)).toBe(0);
    expect(JSON.parse(out)).toEqual({
      file,
      tabs: [
        { origin: 'https://meter.example', buyerToken: '1492', lineId: '7', tabId: '40', sellerToken: '1494', holder: null },
        { origin: 'https://meter.example', buyerToken: '1492', lineId: '7', tabId: '42', sellerToken: '1494', holder: null, idle: true },
      ],
      opening: [],
    });
    let err = '';
    expect(await tabCommand(['close', '35'], ENV, () => undefined, (t) => void (err += t))).toBe(2);
    expect(err).toContain('tab list is the only tab command');
    let none = '';
    expect(await tabCommand(['list', '--state', path.join(path.dirname(file), 'missing.json')], ENV, (t) => void (none += t), () => undefined)).toBe(0);
    expect(none).toMatch(/^no tab records in /);
  });
});
