/**
 * `opentab watch` against a fake indexer on this machine: the owner's lines from every page of
 * LineOpened events, their open tabs, then the event stream: only the owner's events, one line
 * each with its CCDExplorer link, a reconnect that resumes after the last event, `--notify` pushes
 * (JSON here; ntfy's headers checked apart), `--json`, and a clean stop.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { accountAddressToBase58 } from '@opentab/codec';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli } from '../src/cli.js';
import { OwnerEvents, runWatch } from '../src/commands/watch.js';
import type { CliIo } from '../src/io.js';
import { notificationRequest } from '../src/notify.js';

const OWNER = accountAddressToBase58(new Uint8Array(32).fill(1));
const OTHER = accountAddressToBase58(new Uint8Array(32).fill(2));
const SELLER = accountAddressToBase58(new Uint8Array(32).fill(3));
const tx = (n: number): string => n.toString(16).padStart(2, '0').repeat(32);

function event(kind: string, n: number, data: Record<string, string>): Record<string, unknown> {
  return { kind, txHash: tx(n), blockHeight: String(51_800_000 + n), at: `2026-12-06T10:0${n % 10}:00.000Z`, data };
}

const lineView = (lineId: string, status: 'Active' | 'Closed', openTabs: string[]) => ({
  lineId,
  buyerToken: '1492',
  owner: OWNER,
  buyerWallet: null,
  sessionKey: { namespace: 'ccdtab:session-v1', keyType: 'ed25519', publicKey: 'ab'.repeat(32) },
  tier: 0,
  standingKey: OWNER,
  lineLimit: '100000000',
  perSellerMax: '25000000',
  maxCycleMs: '3600000',
  validUntil: '2026-12-31T00:00:00.000Z',
  openTotal: '10000000',
  ci: false,
  status,
  steppedBy: [],
  openTabs,
  termsHash: 'cd'.repeat(32),
  openedAt: '2026-12-01T00:00:00.000Z',
});

const tabView = {
  tabId: '12',
  lineId: '5',
  sellerToken: '1494',
  sellerOwner: SELLER,
  sellerWallet: SELLER,
  sellerKey: 'ef'.repeat(32),
  limit: '10000000',
  cycleMs: '3600000',
  graceMs: '600000',
  settleWindowMs: '600000',
  maxLanes: 4,
  openedAt: '2026-12-01T01:00:00.000Z',
  lanes: [{ seq: '70', chargedCumulative: '350000' }],
  settledTotal: '350000',
  lastSettledCycle: '2',
  lastSettledAt: '2026-12-01T04:05:00.000Z',
  lastAcked: true,
  lastOnTime: true,
  reportedTotal: '0',
  status: 'Active',
  closeRequestedAt: null,
  curedAt: null,
  agreementHash: '12'.repeat(32),
};

interface FakeIndexer {
  readonly base: string;
  readonly server: Server;
  /** Last-Event-ID of each stream connection. */
  readonly streams: (string | null)[];
  readonly hooks: Record<string, unknown>[];
  readonly requests: string[];
}

const servers: Server[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) {
    s.closeAllConnections();
    await new Promise((r) => s.close(r));
  }
});

/** The stream sends `first` then ends; the next connection sends `second` and stays open. */
async function fakeIndexer(first: string, second: string): Promise<FakeIndexer> {
  const streams: (string | null)[] = [];
  const hooks: Record<string, unknown>[] = [];
  const requests: string[] = [];
  const json = (res: ServerResponse, body: unknown, status = 200): void => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    requests.push(`${req.method} ${url.pathname}${url.search}`);
    if (url.pathname === '/v1/bureau/events') {
      if (url.searchParams.get('since') === null) {
        json(res, {
          items: [
            event('LineOpened', 1, { lineId: '5', owner: OWNER, standingKey: OWNER, buyerToken: '1492', lineLimit: '100000000' }),
            event('LineOpened', 2, { lineId: '6', owner: OTHER, standingKey: OTHER, buyerToken: '7', lineLimit: '1' }),
          ],
          next: 'page-2',
        });
      } else json(res, { items: [event('LineOpened', 3, { lineId: '9', owner: OWNER, standingKey: OWNER })], next: null });
      return;
    }
    if (url.pathname === '/v1/bureau/lines/5') return json(res, { view: lineView('5', 'Active', ['12']), events: [] });
    if (url.pathname === '/v1/bureau/lines/9') return json(res, { view: lineView('9', 'Closed', []), events: [] });
    if (url.pathname === '/v1/bureau/tabs/12') return json(res, { view: tabView, events: [] });
    if (url.pathname === '/v1/events') {
      streams.push((req.headers['last-event-id'] as string | undefined) ?? null);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (streams.length === 1) {
        res.end(`retry: 10\n\n${first}`);
      } else {
        res.write(second);
      }
      return;
    }
    if (url.pathname === '/hook' && req.method === 'POST') {
      let body = '';
      req.on('data', (c: Buffer) => (body += c.toString()));
      req.on('end', () => {
        hooks.push(JSON.parse(body) as Record<string, unknown>);
        res.writeHead(200).end('ok');
      });
      return;
    }
    json(res, { error: 'not_found', message: 'not found' }, 404);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  servers.push(server);
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server, streams, hooks, requests };
}

const sse = (n: number, e: Record<string, unknown>): string => `id: ${n}\nevent: bureau\ndata: ${JSON.stringify(e)}\n\n`;

const FIRST =
  sse(1, event('TabSettled', 4, { tabId: '12', lineId: '5', owner: OWNER, cycle: '3', onTime: 'true', acked: 'true', sellerToken: '1494', amountMicroCcd: '350000', calls: '70' })) +
  sse(2, event('TabSettled', 5, { tabId: '40', lineId: '6', owner: OTHER, cycle: '1', onTime: 'false', acked: 'true', amountMicroCcd: '1', calls: '1' })) +
  `id: 3\nevent: registry\ndata: ${JSON.stringify({ kind: 'registered', txHash: tx(6), blockHeight: '1', at: '2026-12-06T10:06:00.000Z', data: {}, token: '9' })}\n\n` +
  sse(4, event('DefaultReported', 7, { tabId: '12', lineId: '5', owner: OWNER, cycle: '4', sellerToken: '1494', evidenceHash: 'aa'.repeat(32), vouchers: '3' }));

const SECOND =
  sse(5, event('DefaultCured', 8, { tabId: '12', lineId: '5', owner: OWNER, sellerToken: '1494' })) +
  sse(6, event('FlagCleared', 8, { evidenceHash: 'aa'.repeat(32), standingKey: OWNER })) +
  sse(7, event('FlagCleared', 9, { evidenceHash: 'bb'.repeat(32), standingKey: OTHER })) +
  sse(8, event('TabSettled', 1, { tabId: '12', lineId: '5', owner: OWNER, cycle: '4', onTime: 'false', acked: 'false', amountMicroCcd: '1000000', calls: '200' })) +
  sse(9, event('LineClosed', 2, { lineId: '5', owner: OWNER, standingKey: OWNER })) +
  sse(10, event('TabOpened', 3, { tabId: '13', lineId: '5', owner: OWNER, sellerToken: '1495', limit: '5000000' }));

function io(env: Record<string, string>): CliIo & { out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    stdout: (t) => void out.push(t),
    stderr: (t) => void err.push(t),
    env,
    readFile: async () => new Uint8Array(),
    writeFile: async () => undefined,
    fetch: (input, init) => fetch(input, init),
    now: () => Date.now(),
    prompt: async () => '',
  };
}

async function until(cond: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`timed out waiting for ${what}`);
}

describe('opentab watch', () => {
  it('prints the owner’s lines, then each of the owner’s events with its link, across a reconnect, and pushes each', async () => {
    const ix = await fakeIndexer(FIRST, SECOND);
    const w = io({ OPENTAB_INDEXER_URL: ix.base, OPENTAB_PUBLIC_BASE_URL: 'https://web.example' });
    const stop = new AbortController();
    const run = runWatch(['--owner', OWNER, '--notify', `${ix.base}/hook`], w, { signal: stop.signal, initialRetryMs: 10, maxRetryMs: 50 });
    await until(() => w.out.join('').includes('tab 13 (line 5) opened'), 'the last event');
    await until(() => ix.hooks.length === 7, 'the pushes');
    stop.abort();
    expect(await run).toBe(0);

    const lines = w.out.join('').trimEnd().split('\n');
    expect(lines.slice(0, 5)).toEqual([
      `Watching 2 lines of ${OWNER} on ${ix.base} (Ctrl-C to stop)`,
      'line 5: Active, agent #1492, limit 100 CCD, 1 open tab; close it: https://web.example/close/5',
      '  tab 12: Active, seller #1494, 0.35 CCD settled, may still owe up to 10 CCD',
      'line 9: Closed, agent #1492, limit 100 CCD, 0 open tabs',
      `2026-12-06T10:04:00Z  tab 12 (line 5) settled cycle 3 on time: 0.35 CCD to the seller, 70 calls  https://ccdexplorer.io/testnet/transaction/${tx(4)}`,
    ]);
    expect(lines.slice(5).map((l) => l.split('  ')[1])).toEqual([
      'tab 12 (line 5) reported in DEFAULT for cycle 4: sellers that read the bureau refuse this owner while flagged',
      'tab 12 (line 5): default cured',
      'default resolved after a review: the flag on standing key ' + `${OWNER.slice(0, 8)}…${OWNER.slice(-6)}` + ' is cleared',
      'tab 12 (line 5) settled cycle 4 LATE: 1 CCD to the seller, 200 calls, not acknowledged by the seller',
      'line 5 closed: no new spending on it; its open tabs still settle what was used',
      'tab 13 (line 5) opened with seller #1495: limit 5 CCD',
    ]);
    // Another owner's events are not shown; the stream resumed after the last event it saw.
    expect(w.out.join('')).not.toContain('tab 40');
    expect(ix.streams).toEqual([null, '4']);
    expect(w.err.join('')).toContain('opentab watch: event stream: event stream ended; connecting again');
    expect(w.err.join('')).toContain('opentab watch: stopped');
    // Every page of LineOpened events was read.
    expect(ix.requests).toContain('GET /v1/bureau/events?kind=LineOpened&limit=500');
    expect(ix.requests).toContain('GET /v1/bureau/events?since=page-2&kind=LineOpened&limit=500');

    // The pushes: JSON to a URL that is not ntfy, with the close link while the line is open.
    expect(ix.hooks.map((h) => h['kind']).sort()).toEqual(['DefaultCured', 'DefaultReported', 'FlagCleared', 'LineClosed', 'TabOpened', 'TabSettled', 'TabSettled']);
    expect(ix.hooks[0]).toMatchObject({
      source: 'opentab-watch',
      kind: 'TabSettled',
      owner: OWNER,
      lineId: '5',
      tabId: '12',
      txHash: tx(4),
      explorerUrl: `https://ccdexplorer.io/testnet/transaction/${tx(4)}`,
      closeUrl: 'https://web.example/close/5',
      title: 'OpenTab: tab 12 settled on time',
    });
    expect(ix.hooks.find((h) => h['kind'] === 'LineClosed')).toMatchObject({ closeUrl: null, title: 'OpenTab: line 5 closed' });
  });

  it('writes one JSON object per line with --json', async () => {
    const ix = await fakeIndexer(FIRST, '');
    const w = io({ OPENTAB_INDEXER_URL: ix.base });
    const stop = new AbortController();
    const run = runWatch(['--owner', OWNER, '--json'], w, { signal: stop.signal, initialRetryMs: 10, maxRetryMs: 50 });
    await until(() => w.out.join('').includes('DefaultReported'), 'the default');
    stop.abort();
    expect(await run).toBe(0);
    const objects = w.out.join('').trimEnd().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(objects[0]).toMatchObject({ type: 'watching', owner: OWNER, lines: [{ lineId: '5', status: 'Active', closeUrl: 'https://app.useopentab.com/close/5' }, { lineId: '9', status: 'Closed', closeUrl: null }] });
    expect(objects.slice(1).map((o) => [o['type'], o['kind'], o['tabId']])).toEqual([
      ['event', 'TabSettled', '12'],
      ['event', 'DefaultReported', '12'],
    ]);
    expect(objects[1]).toMatchObject({ explorer: `https://ccdexplorer.io/testnet/transaction/${tx(4)}`, closeUrl: 'https://app.useopentab.com/close/5' });
  });

  it('exits 1 when the owner’s lines cannot be read, and 2 on a usage error', async () => {
    const ix = await fakeIndexer('', '');
    ix.server.removeAllListeners('request');
    ix.server.on('request', (_req: IncomingMessage, res: ServerResponse) => res.writeHead(503).end());
    const w = io({ OPENTAB_INDEXER_URL: ix.base });
    expect(await runWatch(['--owner', OWNER], w, { signal: new AbortController().signal, initialRetryMs: 10 })).toBe(1);
    expect(w.err.join('')).toContain('opentab: indexer_error: could not read the owner');

    for (const argv of [[], ['--owner', 'nope'], ['--owner', OWNER, '--notify', 'http://ntfy.sh/topic'], ['--owner', OWNER, 'extra'], ['--owner', OWNER, '--bogus']]) {
      const u = io({});
      expect(await runWatch(argv, u, { signal: new AbortController().signal }), argv.join(' ')).toBe(2);
    }
  });

  it('is listed in the usage and answers --help through the CLI', async () => {
    const w = io({});
    expect(await runCli(['watch', '--help'], w, () => {
      throw new Error('no environment');
    })).toBe(0);
    expect(w.out.join('')).toContain('usage: opentab watch --owner <account> [--notify <url>] [--json]');
    const h = io({});
    await runCli(['--help'], h, () => {
      throw new Error('no environment');
    });
    expect(h.out.join('')).toContain('\n  watch --owner <account> [--notify <url>] [--json]\n');
  });
});

describe('the owner’s events', () => {
  it('follows lines opened later, and a flag cleared by itself names a review', () => {
    const o = new OwnerEvents(OWNER);
    expect(o.describe(event('LineOpened', 1, { lineId: '20', owner: OTHER, standingKey: 'aa'.repeat(32) }) as never)).toBeNull();
    expect(o.describe(event('LineOpened', 2, { lineId: '21', owner: OWNER, standingKey: 'bb'.repeat(32), buyerToken: '5', lineLimit: '2500000' }) as never)?.text).toBe('line 21 opened for agent #5: limit 2.5 CCD');
    expect(o.closeUrl('https://app.useopentab.com', '21')).toBe('https://app.useopentab.com/close/21');
    // A T1 line's flag is on its subject key, which the owner's line names.
    expect(o.describe(event('FlagCleared', 3, { evidenceHash: 'cc'.repeat(32), standingKey: 'bb'.repeat(32) }) as never)?.text).toBe('flag cleared on standing key bbbbbbbb…bbbbbb after a review');
    expect(o.describe(event('FlagCleared', 4, { evidenceHash: 'cc'.repeat(32), standingKey: 'aa'.repeat(32) }) as never)).toBeNull();
    expect(o.describe(event('ParamsChanged', 5, { what: '1', whatName: 'setParams' }) as never)).toBeNull();
  });
});

describe('ntfy notifications', () => {
  it('carry the title, priority, tags, the transaction link and the Freeze button', () => {
    const req = notificationRequest(
      {
        title: 'OpenTab: tab 12 reported in default',
        text: 'tab 12 (line 5) reported in DEFAULT',
        priority: 'max',
        tags: 'rotating_light',
        click: `https://ccdexplorer.io/testnet/transaction/${tx(7)}`,
        closeUrl: 'https://app.useopentab.com/close/5',
        fields: { kind: 'DefaultReported' },
      },
      true,
    );
    expect(req.headers).toEqual({
      'content-type': 'text/plain; charset=utf-8',
      Title: 'OpenTab: tab 12 reported in default',
      Priority: 'max',
      Tags: 'rotating_light',
      Click: `https://ccdexplorer.io/testnet/transaction/${tx(7)}`,
      Actions: 'view, Freeze this agent, https://app.useopentab.com/close/5, clear=true',
    });
    expect(req.body).toBe('tab 12 (line 5) reported in DEFAULT');
  });
});
