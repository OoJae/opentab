/**
 * Spend alerts (alerts.ts): a voucher keyd signs that takes a tab past a threshold of its limit, or
 * of the cycle budget, sends one alert per (tab, cycle, kind, threshold), in ntfy's format or as
 * JSON, after the signature, without ever holding up or failing it; nothing is sent when alerts are
 * off; what was sent survives a restart.
 */
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { VoucherV1Codec } from '@opentab/codec';
import { afterEach, describe, expect, it } from 'vitest';
import { AlertLedger, alertRequest, isNtfyHost, parseAlertThresholds, type SpendAlert, SpendAlerts, type SpendAlertsOptions } from '../src/alerts.js';
import { daemonConfigFromEnv, type RunningDaemon, startDaemon } from '../src/daemon.js';
import { KeydError } from '../src/errors.js';
import { generateKeyFile } from '../src/keys/keyfile.js';
import { LocalKeyring } from '../src/local.js';
import type { VoucherSpend } from '../src/policy/engine.js';
import { StaticTabDirectory, type TabDirectory, type TabTerms } from '../src/policy/tabs.js';
import { KeydClient } from '../src/rpc/client.js';
import { BUREAU, BUYER_PUB, BUYER_SEED, Clock, CYCLE_MS, Lane, OPENED_AT, signersAt, T0, tabTerms, tempDir } from './helpers.js';

const TOPIC_URL = 'https://ntfy.sh/opentab-alerts-test-7f3a9c';
const TAB = 7n;

interface Posted {
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body: string;
}

/** A fetch that records each POST and answers `status` (or what `answer` returns). */
function recorder(answer: () => Promise<Response> = async () => new Response('ok', { status: 200 })): { fetch: typeof fetch; posted: Posted[] } {
  const posted: Posted[] = [];
  const f = (async (input: string | URL | Request, init?: RequestInit) => {
    posted.push({ url: String(input), headers: { ...(init?.headers as Record<string, string>) }, body: String(init?.body) });
    return answer();
  }) as typeof fetch;
  return { fetch: f, posted };
}

function alerter(over: Partial<SpendAlertsOptions> = {}): { alerts: SpendAlerts; posted: Posted[]; logs: string[] } {
  const r = recorder();
  const logs: string[] = [];
  const alerts = SpendAlerts.create({ url: TOPIC_URL, fetch: r.fetch, log: (l) => logs.push(l), ...over });
  return { alerts, posted: r.posted, logs };
}

/** Signs `n` receipted calls of `maxPrice` (each charged in full) on `lane`. */
async function calls(buyer: Awaited<ReturnType<typeof signersAt>>['buyer'], lane: Lane, n: number, maxPrice: bigint, policy: { tabLimit: bigint; cycleBudget?: bigint }, at: bigint): Promise<void> {
  for (let i = 0; i < n; i++) {
    const v = lane.next(maxPrice, at);
    await buyer.signVoucher(v, policy);
    lane.receive(v, maxPrice);
  }
}

describe('spend alerts on the tab limit', () => {
  it('sends each threshold once, in ntfy format with a Freeze button for the line', async () => {
    const clock = new Clock();
    const { alerts, posted } = alerter();
    const s = await signersAt(clock, { alerts });
    s.tabs.set(tabTerms(TAB, { lineId: 3n }));
    const lane = new Lane(TAB, 0);
    const policy = { tabLimit: 1_000n };
    // Voucher n exposes n × 100 (its acked total plus its max price): 50 % at the 5th, 80 % at the
    // 8th, 100 % at the 10th.
    await calls(s.buyer, lane, 4, 100n, policy, BigInt(T0));
    await alerts.idle();
    expect(posted).toHaveLength(0);
    await calls(s.buyer, lane, 6, 100n, policy, BigInt(T0));
    await alerts.idle();
    expect(posted.map((p) => p.headers['Title'])).toEqual([
      'OpenTab: agent at 50% of its tab limit',
      'OpenTab: agent at 80% of its tab limit',
      'OpenTab: agent at 100% of its tab limit',
    ]);
    expect(posted.map((p) => p.headers['Priority'])).toEqual(['default', 'high', 'max']);
    expect(posted.every((p) => p.url === TOPIC_URL)).toBe(true);
    expect(posted[0]?.headers['Actions']).toBe('view, Freeze this agent, https://app.useopentab.com/close/3, clear=true');
    expect(posted[0]?.headers['Tags']).toBe('warning');
    expect(posted[2]?.headers['Tags']).toBe('rotating_light');
    expect(posted[0]?.body).toContain('Tab 7 (line 3): 0.0005 CCD of 0.001 CCD committed and not settled yet (50%), in cycle 0.');
    expect(posted[0]?.body).toContain('Key "buyer".');
    expect(posted[0]?.body).toContain('https://app.useopentab.com/close/3');
    // Past the limit keyd refuses, and nothing more is sent.
    await expect(s.buyer.signVoucher(lane.next(100n, BigInt(T0)), policy)).rejects.toSatisfy((e: unknown) => e instanceof KeydError && e.code === 'over_tab_limit');
    await alerts.idle();
    expect(posted).toHaveLength(3);
    expect(alerts.stats()).toMatchObject({ sent: 3, failed: 0, dropped: 0 });
  });

  it('sends a threshold once per cycle even when the exposure dips under it and crosses again', async () => {
    const clock = new Clock();
    const { alerts, posted } = alerter({ thresholds: [80] });
    const s = await signersAt(clock, { alerts });
    s.tabs.set(tabTerms(TAB));
    const lane = new Lane(TAB, 0);
    const policy = { tabLimit: 1_000n };
    // A call that may cost 900 (90 %), charged 100; then small calls dip under 80 % and cross it again.
    const big = lane.next(900n, BigInt(T0));
    await s.buyer.signVoucher(big, policy);
    lane.receive(big, 100n);
    await calls(s.buyer, lane, 2, 50n, policy, BigInt(T0));
    await calls(s.buyer, lane, 1, 700n, policy, BigInt(T0));
    await alerts.idle();
    expect(posted).toHaveLength(1);
  });

  it('sends one alert, for the highest, when one voucher crosses several thresholds', async () => {
    const clock = new Clock();
    const { alerts, posted } = alerter();
    const s = await signersAt(clock, { alerts });
    s.tabs.set(tabTerms(TAB));
    await s.buyer.signVoucher(new Lane(TAB, 0).next(850n, BigInt(T0)), { tabLimit: 1_000n });
    await alerts.idle();
    expect(posted.map((p) => p.headers['Title'])).toEqual(['OpenTab: agent at 85% of its tab limit']);
    // No line known (an in-process directory): no Freeze button.
    expect(posted[0]?.headers['Actions']).toBeUndefined();
  });

  it('measures what is not settled yet, and drops an alert a settlement since the cached read made wrong', async () => {
    const clock = new Clock();
    // The engine reads cached terms; the alert's re-read is fresh.
    let cached: TabTerms = tabTerms(TAB, { lineId: 3n, settledTotal: 0n, onChainLimit: 1_000n });
    let live: TabTerms = cached;
    const reads: string[] = [];
    const tabs: TabDirectory = {
      tabTerms: async (_id, opts) => {
        reads.push(opts?.fresh === true ? 'fresh' : 'cached');
        return opts?.fresh === true ? live : cached;
      },
    };
    const r = recorder();
    const alerts = SpendAlerts.create({ url: TOPIC_URL, fetch: r.fetch, tabs, thresholds: [50] });
    const keyring = await LocalKeyring.open({ bureau: BUREAU, now: clock.fn, tabs, alerts, keys: [{ name: 'buyer', role: 'buyer', seed: BUYER_SEED }] });
    const buyer = keyring.buyer('buyer');
    const lane = new Lane(TAB, 0);
    // 600 of the 1000 settled since the cached read: 600 exposed is 0 % open on chain, not 60 %.
    live = { ...cached, settledTotal: 600n, onChainLimit: 1_600n };
    const first = lane.next(600n, BigInt(T0));
    await buyer.signVoucher(first, { tabLimit: 1_000n });
    await alerts.idle();
    expect(reads).toContain('fresh');
    expect(r.posted).toHaveLength(0);
    // With the settlement in the cached read too, the open exposure is measured from it: 600 settled,
    // cap 1600 − 600; another call of 500 brings the open part to 500 of 1000.
    cached = live;
    lane.receive(first, 600n);
    await buyer.signVoucher(lane.next(500n, BigInt(T0)), { tabLimit: 1_600n });
    await alerts.idle();
    expect(r.posted).toHaveLength(1);
    expect(r.posted[0]?.body).toContain('0.0005 CCD of 0.001 CCD committed and not settled yet (50%)');
    await keyring.close();
  });
});

describe('spend alerts on the cycle budget', () => {
  it('sends each threshold once per cycle, and again in the next cycle', async () => {
    const clock = new Clock();
    const { alerts, posted } = alerter({ thresholds: [50, 100], url: 'https://hooks.example.com/opentab/T0KEN' });
    const s = await signersAt(clock, { alerts });
    s.tabs.set(tabTerms(TAB, { lineId: 3n }));
    const lane = new Lane(TAB, 0);
    const policy = { tabLimit: 1_000_000n, cycleBudget: 400n };
    await calls(s.buyer, lane, 4, 100n, policy, BigInt(T0));
    await alerts.idle();
    const budget = posted.map((p) => JSON.parse(p.body) as Record<string, unknown>).filter((b) => b['kind'] === 'cycle-budget');
    expect(budget.map((b) => [b['threshold'], b['cycle']])).toEqual([
      [50, 0],
      [100, 0],
    ]);
    // A JSON body to a webhook that is not ntfy.
    expect(posted[0]?.headers['content-type']).toBe('application/json');
    expect(budget[0]).toMatchObject({
      source: 'opentab-keyd',
      kind: 'cycle-budget',
      percent: 50,
      tabId: '7',
      lineId: '3',
      key: 'buyer',
      usedMicroCcd: '200',
      capMicroCcd: '400',
      closeUrl: 'https://app.useopentab.com/close/3',
    });
    // The next cycle starts a new budget: the same thresholds alert again, once.
    clock.now = Number(OPENED_AT + CYCLE_MS + 1_000n);
    await calls(s.buyer, lane, 4, 100n, policy, BigInt(clock.now));
    await alerts.idle();
    const again = posted.map((p) => JSON.parse(p.body) as Record<string, unknown>).filter((b) => b['kind'] === 'cycle-budget');
    expect(again.map((b) => [b['threshold'], b['cycle']])).toEqual([
      [50, 0],
      [100, 0],
      [50, 1],
      [100, 1],
    ]);
  });
});

describe('alerts never hold up or fail a signature', () => {
  it('signs at once while the endpoint hangs', async () => {
    const clock = new Clock();
    const r = recorder(() => new Promise<Response>(() => undefined));
    const alerts = SpendAlerts.create({ url: TOPIC_URL, fetch: r.fetch, thresholds: [10] });
    const s = await signersAt(clock, { alerts });
    s.tabs.set(tabTerms(TAB));
    const lane = new Lane(TAB, 0);
    const v = lane.next(500n, BigInt(T0));
    const sig = await s.buyer.signVoucher(v, { tabLimit: 1_000n });
    expect(VoucherV1Codec.verify(v, sig, BUYER_PUB)).toBe(true);
    expect(r.posted).toHaveLength(1);
    expect(alerts.stats().inFlight).toBe(1);
    // More vouchers sign while the alert still hangs.
    lane.receive(v, 10n);
    await s.buyer.signVoucher(lane.next(10n, BigInt(T0)), { tabLimit: 1_000n });
  });

  it('signs when the endpoint fails or the fetch throws, and logs the host only', async () => {
    for (const answer of [async () => new Response('no', { status: 500 }), async () => Promise.reject(new TypeError('fetch failed'))]) {
      const clock = new Clock();
      const r = recorder(answer);
      const logs: string[] = [];
      const alerts = SpendAlerts.create({ url: TOPIC_URL, fetch: r.fetch, log: (l) => logs.push(l), thresholds: [10] });
      const s = await signersAt(clock, { alerts });
      s.tabs.set(tabTerms(TAB));
      const v = new Lane(TAB, 0).next(500n, BigInt(T0));
      expect(VoucherV1Codec.verify(v, await s.buyer.signVoucher(v, { tabLimit: 1_000n }), BUYER_PUB)).toBe(true);
      await alerts.idle();
      expect(alerts.stats()).toMatchObject({ sent: 0, failed: 1 });
      expect(logs.join('\n')).toContain('keyd alert to ntfy.sh not delivered');
      expect(logs.join('\n')).not.toContain('opentab-alerts-test');
    }
  });

  it('signs when the observer itself throws', async () => {
    const clock = new Clock();
    const s = await signersAt(clock, {
      alerts: {
        voucherSigned: () => {
          throw new Error('broken observer');
        },
      },
    });
    s.tabs.set(tabTerms(TAB));
    const v = new Lane(TAB, 0).next(500n, BigInt(T0));
    expect(VoucherV1Codec.verify(v, await s.buyer.signVoucher(v, { tabLimit: 1_000n }), BUYER_PUB)).toBe(true);
  });

  it('is never told of a refused voucher', async () => {
    const clock = new Clock();
    const seen: VoucherSpend[] = [];
    const s = await signersAt(clock, { alerts: { voucherSigned: (x) => void seen.push(x) } });
    s.tabs.set(tabTerms(TAB));
    await expect(s.buyer.signVoucher(new Lane(TAB, 0).next(2_000n, BigInt(T0)), { tabLimit: 1_000n })).rejects.toBeInstanceOf(KeydError);
    expect(seen).toHaveLength(0);
  });
});

describe('what was sent survives a restart', () => {
  const spend = (over: Partial<VoucherSpend> = {}): VoucherSpend & { keyName: string } => ({
    tabId: TAB,
    lineId: 3n,
    cycle: 0,
    exposureBefore: 0n,
    exposureAfter: 600n,
    tabLimit: 1_000n,
    settledTotal: null,
    cycleSpendBefore: 0n,
    cycleSpendAfter: 600n,
    cycleBudget: null,
    keyName: 'scout',
    ...over,
  });

  it('keeps the sent keys in alerts.json and does not send them again', async () => {
    const dir = await tempDir();
    const file = path.join(dir, 'alerts.json');
    const first = alerter({ ledger: await AlertLedger.open(file) });
    first.alerts.voucherSigned(spend());
    await first.alerts.idle();
    expect(first.posted).toHaveLength(1);
    expect(JSON.parse(await fsp.readFile(file, 'utf8'))).toEqual({ format: 'opentab-keyd-alerts/1', sent: ['7/0/tab-limit/50'] });
    expect((await fsp.stat(file)).mode & 0o777).toBe(0o600);

    const second = alerter({ ledger: await AlertLedger.open(file) });
    second.alerts.voucherSigned(spend());
    second.alerts.voucherSigned(spend({ exposureBefore: 600n, exposureAfter: 850n }));
    await second.alerts.idle();
    expect(second.posted.map((p) => p.headers['Title'])).toEqual(['OpenTab: agent at 85% of its tab limit']);
  });

  it('starts empty, and says so, when alerts.json is unreadable', async () => {
    const dir = await tempDir();
    const file = path.join(dir, 'alerts.json');
    await fsp.writeFile(file, 'not json', { mode: 0o600 });
    const logs: string[] = [];
    const ledger = await AlertLedger.open(file, (l) => logs.push(l));
    expect(ledger.has('7/0/tab-limit/50')).toBe(false);
    expect(logs.join('\n')).toContain('could not be read');
  });
});

describe('the daemon', () => {
  const running: RunningDaemon[] = [];
  afterEach(async () => {
    for (const d of running.splice(0)) await d.close();
  });

  it('reads KEYD_ALERT_URL, KEYD_ALERT_AT and the web app, and is off without a URL', () => {
    const base = { KEYD_BUREAU: '1,0' };
    expect(daemonConfigFromEnv(base)).toMatchObject({ alertUrl: undefined, alertAt: [50, 80, 100], alertWebUrl: 'https://app.useopentab.com' });
    expect(daemonConfigFromEnv({ ...base, KEYD_ALERT_URL: TOPIC_URL, KEYD_ALERT_AT: '90, 25,90' })).toMatchObject({ alertUrl: TOPIC_URL, alertAt: [25, 90] });
    expect(daemonConfigFromEnv({ ...base, OPENTAB_PUBLIC_BASE_URL: 'https://web.example/' }).alertWebUrl).toBe('https://web.example');
    expect(daemonConfigFromEnv({ ...base, OPENTAB_PUBLIC_BASE_URL: 'https://web.example', KEYD_ALERT_WEB_URL: 'http://localhost:5173' }).alertWebUrl).toBe('http://localhost:5173');
    for (const bad of [
      { KEYD_ALERT_URL: 'http://ntfy.sh/topic' },
      { KEYD_ALERT_URL: 'https://user:pw@ntfy.example/topic' },
      { KEYD_ALERT_URL: 'not a url' },
      { KEYD_ALERT_AT: '0' },
      { KEYD_ALERT_AT: '101' },
      { KEYD_ALERT_AT: '50,x' },
      { KEYD_ALERT_WEB_URL: 'http://web.example' },
    ]) {
      expect(() => daemonConfigFromEnv({ ...base, ...bad })).toThrow(KeydError);
    }
  });

  it('sends alerts from the socket, logs only the host, and keeps alerts.json in the state directory', async () => {
    const root = await tempDir();
    await fsp.mkdir(path.join(root, 'keys'), { mode: 0o700 });
    (await generateKeyFile(path.join(root, 'keys'), 'scout', 'buyer')).secret.destroy();
    const tabs = new StaticTabDirectory();
    tabs.set(tabTerms(TAB, { openedAt: BigInt(Date.now()) - 60_000n, lineId: 12n }));
    const cfg = daemonConfigFromEnv({
      KEYD_BUREAU: `${BUREAU.index},${BUREAU.subindex}`,
      KEYD_KEY_DIR: path.join(root, 'keys'),
      KEYD_STATE_DIR: path.join(root, 'state'),
      KEYD_SOCKET: path.join(root, 'run', 'k.sock'),
      KEYD_INIT: '1',
      KEYD_ALERT_URL: TOPIC_URL,
      KEYD_ALERT_AT: '50',
      KEYD_ALERT_WEB_URL: 'https://web.example',
    });
    const r = recorder();
    const logs: string[] = [];
    const d = await startDaemon(cfg, tabs, { log: (l) => logs.push(l), alertFetch: r.fetch });
    running.push(d);
    const client = new KeydClient({ socketPath: path.join(root, 'run', 'k.sock') });
    try {
      await client.buyer('scout').signVoucher(new Lane(TAB, 0).next(600n, BigInt(Date.now())), { tabLimit: 1_000n });
    } finally {
      client.close();
    }
    for (let i = 0; i < 50 && !logs.some((l) => l.startsWith('keyd alert sent')); i++) await new Promise((res) => setTimeout(res, 20));
    expect(r.posted).toHaveLength(1);
    expect(r.posted[0]?.headers['Actions']).toBe('view, Freeze this agent, https://web.example/close/12, clear=true');
    expect(logs).toContain('keyd spend alerts: on, to ntfy.sh, at 50%');
    expect(logs).toContain('keyd alert sent to ntfy.sh: tab 7 at 60% of its tab limit');
    expect(logs.join('\n')).not.toContain('opentab-alerts-test');
    for (let i = 0; i < 50; i++) {
      try {
        if ((JSON.parse(await fsp.readFile(path.join(root, 'state', 'alerts.json'), 'utf8')) as { sent: string[] }).sent.length === 1) break;
      } catch {
        // not written yet
      }
      await new Promise((res) => setTimeout(res, 20));
    }
    expect(JSON.parse(await fsp.readFile(path.join(root, 'state', 'alerts.json'), 'utf8'))).toEqual({ format: 'opentab-keyd-alerts/1', sent: ['7/0/tab-limit/50'] });
  });
});

describe('formats', () => {
  const alert: SpendAlert = { kind: 'tab-limit', threshold: 80, percent: 83, tabId: 7n, lineId: 3n, cycle: 2, keyName: 'scout', used: 8_300_000n, cap: 10_000_000n };

  it('knows an ntfy server by its host', () => {
    expect(isNtfyHost('ntfy.sh')).toBe(true);
    expect(isNtfyHost('ntfy.example.org')).toBe(true);
    expect(isNtfyHost('NTFY.SH:443')).toBe(true);
    expect(isNtfyHost('hooks.slack.com')).toBe(false);
    expect(isNtfyHost('notntfy.sh')).toBe(false);
  });

  it('writes plain ASCII titles and CCD amounts', () => {
    const req = alertRequest(alert, { ntfy: true, webUrl: 'https://app.useopentab.com/' });
    expect(req.headers['Title']).toBe('OpenTab: agent at 83% of its tab limit');
    // ntfy takes header values as Latin-1: keep them ASCII.
    expect(Object.values(req.headers).every((v) => /^[\x20-\x7e]*$/.test(v))).toBe(true);
    expect(req.body.split('\n')).toEqual([
      'Tab 7 (line 3): 8.3 CCD of 10 CCD committed and not settled yet (83%), in cycle 2.',
      'Key "scout". keyd signs no voucher past the limit.',
      'To stop all spending on line 3 now, close it: https://app.useopentab.com/close/3',
    ]);
  });

  it('parses thresholds', () => {
    expect(parseAlertThresholds('100,50,80,50')).toEqual([50, 80, 100]);
    expect(() => parseAlertThresholds('1,2,3,4,5,6,7,8,9,10,11')).toThrow();
    expect(() => parseAlertThresholds('')).toThrow();
  });
});
