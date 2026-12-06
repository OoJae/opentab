import { readFileSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ClientError, type OpenedTab, type OpenTabRequest, type Tab } from '@opentab/client';
import { contractAddress } from '@opentab/codec';
import { describe, expect, it } from 'vitest';
import type { ProxyLog, SellerTools } from '../src/buyer.js';
import { DEFAULT_HOLD_LEASE_MS, FileTabRecords, type LineTab, MemoryTabRecords, type TabKeeperOptions, TabKeeper, type TabRecordKey, type TabRecordStore } from '../src/tabs.js';
import { CCD_TAB_META_KEY } from '../src/wire.js';

const ORIGIN = 'https://meter.example';
const NETWORK = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const BUREAU = contractAddress(13064n, 0n);
const KEY: TabRecordKey = { origin: ORIGIN, buyerToken: 1492n, lineId: 3n };
const PID = 101;
const DAY = 86_400_000n;
/** Tabs open at this block time; cycles of a day, an hour of grace. */
const OPENED_AT = 1_764_000_000_000n;

function offer(over: { network?: string; index?: string; termsUrl?: string } = {}) {
  const required = {
    x402Version: 2,
    error: 'payment_required',
    resource: { url: 'mcp://tool/meter_agent' },
    accepts: [
      {
        scheme: 'batch-settlement',
        network: over.network ?? NETWORK,
        asset: 'CCD',
        amount: '5000',
        payTo: '3Wpy6RiSnkqdFnQxwNQKGa4gxwP7Yy5QsYnnChYzYN3ggHirsE',
        maxTimeoutSeconds: 60,
        extra: { binding: 'ccd-tab/v1', bureau: { index: over.index ?? '13064', subindex: '0' }, sellerToken: '1494', termsUrl: over.termsUrl ?? `${ORIGIN}/.well-known/ccd-tab/terms`, maxPricePerCall: '5000' },
      },
    ],
  };
  return { isError: true, structuredContent: required, content: [{ type: 'text', text: JSON.stringify(required) }], _meta: { [CCD_TAB_META_KEY]: { status: 402 } } };
}

/** The chain and the seller as fakes: tabs by id, the line each is on, what attach, settle and openTab do. */
function chain() {
  const statusOf = new Map<bigint, string>();
  /** The status a tab's next settlement leaves it in (a cure, say). */
  const afterSettle = new Map<bigint, string>();
  /** The line of a tab (default 3, the buyer's line). */
  const lineOf = new Map<bigint, bigint>();
  /** An attach of these tabs fails as given. */
  const attachFails = new Map<bigint, Error>();
  /** A settlement of these tabs fails as given. */
  const settleFails = new Map<bigint, Error>();
  /** microCCD receipted and not settled on each tab (default 5 000). */
  const owed = new Map<bigint, bigint>();
  /** The chain's last settled cycle of a tab (default none). */
  const lastSettled = new Map<bigint, number>();
  /** Whether a settlement settles everything owed (all of it was in finished cycles). */
  const settling = { clears: false };
  const settles: unknown[] = [];
  const attached: bigint[] = [];
  const tabOf = (id: bigint) => {
    const view = { status: statusOf.get(id) ?? 'Active', sellerToken: 1494n, openedAt: OPENED_AT, cycleMs: DAY, graceMs: 3_600_000n, lastSettledCycle: lastSettled.get(id) ?? null };
    return {
      tabId: id,
      get view() {
        return view;
      },
      status: () => ({ outstanding: owed.get(id) ?? 5_000n, lanes: [] }),
      settle: async (o: unknown) => {
        settles.push([id, o]);
        const fails = settleFails.get(id);
        if (fails !== undefined) throw fails;
        view.status = afterSettle.get(id) ?? view.status;
        if (settling.clears) owed.set(id, 0n);
        return null;
      },
    } as unknown as Tab;
  };
  const attach = async (id: bigint) => {
    attached.push(id);
    const fails = attachFails.get(id);
    if (fails !== undefined) throw fails;
    if ((lineOf.get(id) ?? 3n) !== 3n) throw new ClientError('wrong_line', `tab ${id} belongs to line ${lineOf.get(id)}`);
    return tabOf(id);
  };
  return { statusOf, afterSettle, lineOf, attachFails, settleFails, owed, lastSettled, settling, settles, attached, tabOf, attach };
}

function world(over: Partial<TabKeeperOptions> = {}, answer: unknown = offer(), c = chain(), opts: { records?: TabRecordStore; nextTab?: () => bigint } = {}) {
  const opened: OpenTabRequest[] = [];
  const client = {
    openTab: async (req: OpenTabRequest): Promise<OpenedTab> => {
      opened.push(req);
      await new Promise((r) => setTimeout(r, 5));
      return { tab: c.tabOf(opts.nextTab?.() ?? 35n), limit: req.limit, bounds: {} as OpenedTab['bounds'], handshake: {} as OpenedTab['handshake'], handshakeBinding: 'http', openTx: { txHash: 'aa', blockHash: 'bb' } };
    },
    attach: c.attach,
  };
  const unpaid: string[] = [];
  const seller: SellerTools = {
    listTools: async () => ({ tools: [] }),
    callTool: async (p) => (unpaid.push(p.name), answer),
  };
  const records = opts.records ?? new MemoryTabRecords();
  const logs: { level: string; msg: string; fields: Record<string, unknown> }[] = [];
  const log: ProxyLog = (level, msg, fields = {}) => void logs.push({ level, msg, fields });
  const keeper = new TabKeeper({
    origin: ORIGIN,
    buyerToken: KEY.buyerToken,
    lineId: KEY.lineId,
    client,
    seller,
    network: NETWORK,
    bureau: BUREAU,
    records,
    open: { limit: 20_000_000n, cycleMs: DAY, maxLanes: 4 },
    maxPricePerCall: 3_000_000n,
    pid: PID,
    alive: (pid) => pid === PID,
    log,
    ...over,
  });
  return { keeper, opened, records, unpaid, logs, ...c };
}

/** A record of `tabId` under `key`, held by no proxy (or by `holder`, which renewed its hold `heartbeat` ms ago). */
async function seed(records: TabRecordStore, tabId: bigint, key: TabRecordKey = KEY, holder: number | null = null, heartbeat = 0): Promise<void> {
  await records.change(key, (r) => {
    r.tabs.push(holder === null ? { tabId, sellerToken: 1494n, holder } : { tabId, sellerToken: 1494n, holder, heartbeat: Date.now() - heartbeat });
  });
}

const tabIds = (records: MemoryTabRecords, key: TabRecordKey = KEY): bigint[] => records.list(key).map((r) => r.tabId);

describe('TabKeeper', () => {
  it('opens one tab on the first paid call from the offer of its unpaid answer, and records it as held', async () => {
    const w = world();
    const [a, b] = await Promise.all([w.keeper.ensure('meter_agent', { token: '5' }), w.keeper.ensure('meter_agent', { token: '6' })]);
    expect(a).toBe(b);
    expect(w.opened).toEqual([{ url: ORIGIN, sellerToken: 1494n, payTo: '3Wpy6RiSnkqdFnQxwNQKGa4gxwP7Yy5QsYnnChYzYN3ggHirsE', limit: 20_000_000n, cycleMs: DAY, maxLanes: 4, maxPricePerCall: 3_000_000n }]);
    expect(w.unpaid).toEqual(['meter_agent']);
    const records = w.records as MemoryTabRecords;
    expect(records.list(KEY)).toEqual([{ tabId: 35n, sellerToken: 1494n, holder: PID, heartbeat: expect.any(Number) }]);
    // The opening record written before the openTab is gone once the tab is recorded.
    expect(records.all().opening).toEqual([]);
    expect(w.keeper.held()?.tabId).toBe(35n);
  });

  it('attaches the tab named by --tab (and records it), or the one recorded for the seller, instead of opening one', async () => {
    const named = world({ tabId: 31n });
    expect((await named.keeper.ensure('meter_agent', {})).tabId).toBe(31n);
    expect(tabIds(named.records as MemoryTabRecords)).toEqual([31n]);
    const recorded = world();
    await seed(recorded.records, 33n);
    expect((await recorded.keeper.attachKnown())?.tabId).toBe(33n);
    expect([named.opened, recorded.opened, recorded.attached]).toEqual([[], [], [33n]]);
    expect(await world().keeper.attachKnown()).toBeNull();
  });

  it('opens a new tab when the recorded one is Closed (and drops its record), and keeps a --tab as given', async () => {
    const w = world();
    await seed(w.records, 33n);
    w.statusOf.set(33n, 'Closed');
    expect((await w.keeper.ensure('meter_agent', {})).tabId).toBe(35n);
    expect(tabIds(w.records as MemoryTabRecords)).toEqual([35n]);
    const given = world({ tabId: 33n });
    given.statusOf.set(33n, 'Defaulted');
    expect((await given.keeper.ensure('meter_agent', {})).tabId).toBe(33n);
    expect(given.opened).toEqual([]);
  });

  it('opens a new tab after attaching a recorded Closed tab at start, as the proxy runs (attachKnown, then calls)', async () => {
    const w = world();
    await seed(w.records, 33n);
    w.statusOf.set(33n, 'Closed');
    expect(await w.keeper.attachKnown()).toBeNull();
    expect(await w.keeper.settle()).toBeNull();
    expect((await w.keeper.ensure('meter_agent', {})).tabId).toBe(35n);
    expect((await w.keeper.ensure('meter_agent', {})).tabId).toBe(35n);
    expect([w.attached, w.opened.length, tabIds(w.records as MemoryTabRecords), w.settles]).toEqual([[33n], 1, [35n], []]);
  });

  it('settles a recorded Defaulted tab without paying on it, and pays on it again once its settlement cures it', async () => {
    const stays = world();
    await seed(stays.records, 33n);
    stays.statusOf.set(33n, 'Defaulted');
    expect((await stays.keeper.attachKnown())?.tabId).toBe(33n);
    await stays.keeper.settle();
    expect((await stays.keeper.ensure('meter_agent', {})).tabId).toBe(35n);
    // The new tab pays; the Defaulted one is still settled on every tick.
    await stays.keeper.settle();
    expect(stays.settles).toEqual([[33n, { through: 'previous' }], [35n, { through: 'previous' }], [33n, { through: 'previous' }]]);

    const cured = world();
    await seed(cured.records, 33n);
    cured.statusOf.set(33n, 'Defaulted');
    cured.afterSettle.set(33n, 'Active');
    await cured.keeper.attachKnown();
    await cured.keeper.settle();
    expect((await cured.keeper.ensure('meter_agent', {})).tabId).toBe(33n);
    expect(cured.opened).toEqual([]);
  });

  it('opens a new tab when the tab it pays with is seen Closed while it runs', async () => {
    const w = world();
    await seed(w.records, 33n);
    w.afterSettle.set(33n, 'Closed');
    expect((await w.keeper.ensure('meter_agent', {})).tabId).toBe(33n);
    await w.keeper.settle();
    expect((await w.keeper.ensure('meter_agent', {})).tabId).toBe(35n);
    expect(w.attached).toEqual([33n]);
    expect(tabIds(w.records as MemoryTabRecords)).toEqual([35n]);
  });

  it('opens nothing without open terms, or for an offer on another network, bureau or origin', async () => {
    await expect(world({ open: null }).keeper.ensure('meter_agent', {})).rejects.toMatchObject({ code: 'no_tab' });
    await expect(world({}, offer({ network: 'ccd:9dd9ca4d19e9393877d2c44b70f89acb' })).keeper.ensure('meter_agent', {})).rejects.toMatchObject({ code: 'wrong_network' });
    await expect(world({}, offer({ index: '1' })).keeper.ensure('meter_agent', {})).rejects.toMatchObject({ code: 'wrong_bureau' });
    await expect(world({}, offer({ termsUrl: 'https://elsewhere.example/.well-known/ccd-tab/terms' })).keeper.ensure('meter_agent', {})).rejects.toMatchObject({ code: 'wrong_origin' });
    await expect(world({}, { content: [{ type: 'text', text: 'free' }] }).keeper.ensure('meter_agent', {})).rejects.toMatchObject({ code: 'no_tab_offer' });
  });

  it('attaches the known tabs on a settlement too (the timer retries what start could not attach), and settles each', async () => {
    const w = world({ tabId: 31n });
    expect(await w.keeper.settle()).toBeNull();
    expect(w.settles).toEqual([[31n, { through: 'previous' }]]);
    await w.keeper.ensure('meter_agent', {});
    await w.keeper.settle();
    expect(w.settles).toEqual([[31n, { through: 'previous' }], [31n, { through: 'previous' }]]);
    expect(w.attached).toEqual([31n]);
  });

  it('settles every held tab even when one settlement fails, logs the failure with the command, and throws it at the end', async () => {
    const c = chain();
    const w = world({ settleCommand: (id, through) => `opentab tab settle ${id} --through ${through}` }, offer(), c);
    await seed(w.records, 33n);
    await seed(w.records, 34n);
    await w.keeper.attachKnown();
    const failing = w.keeper.heldTabs().find((t) => t.tabId === 34n)!;
    (failing as unknown as { settle: () => Promise<never> }).settle = async () => {
      throw new Error('facilitator down');
    };
    await expect(w.keeper.settle()).rejects.toThrow('facilitator down');
    expect(c.settles).toEqual([[33n, { through: 'previous' }]]);
    expect(w.logs.find((l) => l.msg.startsWith('settlement failed'))?.fields).toMatchObject({ tabId: '34', command: 'opentab tab settle 34 --through previous' });
  });

  it('pays with a --tab when the records cannot be read, and opens nothing without them', async () => {
    const broken: TabRecordStore = {
      change: async () => {
        throw new Error('EACCES: permission denied');
      },
    };
    const given = world({ tabId: 31n }, offer(), chain(), { records: broken });
    expect((await given.keeper.ensure('meter_agent', {})).tabId).toBe(31n);
    const opening = world({}, offer(), chain(), { records: broken });
    await expect(opening.keeper.ensure('meter_agent', {})).rejects.toThrow('EACCES');
    expect(opening.opened).toEqual([]);
  });

  it('lists what is due on each held tab: the outstanding amount, the first cycle that may hold it, its end and its grace deadline', async () => {
    const now = Number(OPENED_AT + DAY + 1_000n);
    const w = world({ now: () => now });
    await seed(w.records, 33n);
    await w.keeper.attachKnown();
    // Not settled in this run yet, and never on chain: cycle 0, which has ended, may hold some of it.
    expect(w.keeper.due(now)).toEqual([{ tabId: 33n, status: 'Active', outstanding: 5_000n, cycle: 0, finished: true, cycleEndsAt: Number(OPENED_AT + DAY), settleBy: Number(OPENED_AT + DAY + 3_600_000n) }]);
    // Once the finished cycles are settled, only the current cycle may hold it.
    await w.keeper.settle();
    expect(w.keeper.due(now)).toEqual([{ tabId: 33n, status: 'Active', outstanding: 5_000n, cycle: 1, finished: false, cycleEndsAt: Number(OPENED_AT + 2n * DAY), settleBy: Number(OPENED_AT + 2n * DAY + 3_600_000n) }]);
  });

  describe('the deadline of what is due (DOC-7)', () => {
    /** 30 minutes into cycle 1: cycle 0's grace period ends in 30 minutes. */
    const NOW = Number(OPENED_AT + DAY + 30n * 60_000n);
    const CYCLE0_DUE = Number(OPENED_AT + DAY + 3_600_000n);

    it("gives an earlier cycle's deadline when the settlement of the finished cycles failed, not the current cycle's", async () => {
      const w = world({ now: () => NOW, settleCommand: (id, through) => `settle ${id} ${through}` });
      await seed(w.records, 33n);
      w.settleFails.set(33n, new Error('facilitator down'));
      await w.keeper.attachKnown();
      await expect(w.keeper.settle()).rejects.toThrow('facilitator down');
      expect(w.logs.find((l) => l.msg.startsWith('settlement failed'))?.fields).toMatchObject({ tabId: '33', cycle: 0, settleBy: new Date(CYCLE0_DUE).toISOString(), command: 'settle 33 previous' });
      expect(w.keeper.due(NOW)).toEqual([{ tabId: 33n, status: 'Active', outstanding: 5_000n, cycle: 0, finished: true, cycleEndsAt: Number(OPENED_AT + DAY), settleBy: CYCLE0_DUE }]);
    });

    it('keeps the cycle a proxy that ran through it last settled, and gives the current one once a settlement succeeds', async () => {
      let now = Number(OPENED_AT + DAY - 60_000n);
      const w = world({ now: () => now });
      await seed(w.records, 33n);
      await w.keeper.attachKnown();
      // A tick in cycle 0 succeeds (nothing finished yet); the first tick of cycle 1 fails.
      await w.keeper.settle();
      now = NOW;
      w.settleFails.set(33n, new Error('facilitator down'));
      await expect(w.keeper.settle()).rejects.toThrow();
      expect(w.keeper.due(NOW).map((d) => [d.cycle, d.finished, d.settleBy])).toEqual([[0, true, CYCLE0_DUE]]);
      w.settleFails.delete(33n);
      await w.keeper.settle();
      expect(w.keeper.due(NOW).map((d) => [d.cycle, d.finished])).toEqual([[1, false]]);
    });

    it("takes the chain's last settled cycle for a tab not yet settled in this run", async () => {
      const c = chain();
      c.lastSettled.set(33n, 0);
      const w = world({ now: () => NOW }, offer(), c);
      await seed(w.records, 33n);
      c.settleFails.set(33n, new Error('facilitator down'));
      await w.keeper.attachKnown();
      await expect(w.keeper.settle()).rejects.toThrow();
      expect(w.keeper.due(NOW).map((d) => [d.cycle, d.finished])).toEqual([[1, false]]);
    });
  });

  describe('records of other lines, buyers and stale records never block a paid call (COR-17)', () => {
    it('does not see a tab recorded for another line or buyer with the same seller', async () => {
      const w = world();
      await seed(w.records, 40n, { ...KEY, lineId: 7n });
      await seed(w.records, 41n, { ...KEY, buyerToken: 1500n });
      expect((await w.keeper.ensure('meter_agent', {})).tabId).toBe(35n);
      expect(w.attached).toEqual([]);
      const records = w.records as MemoryTabRecords;
      expect([tabIds(records), tabIds(records, { ...KEY, lineId: 7n }), tabIds(records, { ...KEY, buyerToken: 1500n })]).toEqual([[35n], [40n], [41n]]);
    });

    it('drops a record whose tab is on another line or does not exist, and opens a tab', async () => {
      const w = world();
      await seed(w.records, 40n);
      await seed(w.records, 41n);
      w.lineOf.set(40n, 7n);
      w.attachFails.set(41n, new ClientError('unknown_tab', 'tab 41 does not exist'));
      expect((await w.keeper.ensure('meter_agent', {})).tabId).toBe(35n);
      expect(tabIds(w.records as MemoryTabRecords)).toEqual([35n]);
      expect(w.logs.filter((l) => l.msg === 'a tab record is stale and is dropped').map((l) => l.fields['code'])).toEqual(['wrong_line', 'unknown_tab']);
    });

    it('opens no second tab while a recorded tab cannot be attached for a reason that may pass, and pays with it once it attaches', async () => {
      const w = world();
      await seed(w.records, 33n);
      w.attachFails.set(33n, new Error('fetch failed'));
      await expect(w.keeper.ensure('meter_agent', {})).rejects.toMatchObject({ code: 'tab_unavailable' });
      expect(w.opened).toEqual([]);
      expect(w.keeper.unattached()).toEqual([33n]);
      w.attachFails.delete(33n);
      expect((await w.keeper.ensure('meter_agent', {})).tabId).toBe(33n);
      expect(w.keeper.unattached()).toEqual([]);
    });

    it("keeps a record the seller answers 404 unknown_tab for (the chain shows the tab), and lets another tab pay meanwhile", async () => {
      const w = world();
      await seed(w.records, 33n);
      w.attachFails.set(33n, new ClientError('unknown_tab', 'GET /tab/33: 404', { status: 404 }));
      expect((await w.keeper.ensure('meter_agent', {})).tabId).toBe(35n);
      expect(tabIds(w.records as MemoryTabRecords)).toEqual([33n, 35n]);
      expect(w.keeper.unattached()).toEqual([33n]);
      expect(w.logs.some((l) => l.msg === 'a tab record is stale and is dropped')).toBe(false);
      // Still tried on every settlement: once the seller knows it again, it is held and settled.
      w.attachFails.delete(33n);
      await w.keeper.settle();
      expect(w.keeper.heldTabs().map((t) => t.tabId)).toEqual([35n, 33n]);
    });

    it('does not block opening a tab on a seller answer that will not pass (401), but does on one that may (503)', async () => {
      const refused = world();
      await seed(refused.records, 33n);
      refused.attachFails.set(33n, new ClientError('unauthorized', 'GET /tab/33: 401', { status: 401 }));
      expect((await refused.keeper.ensure('meter_agent', {})).tabId).toBe(35n);
      const busy = world();
      await seed(busy.records, 33n);
      busy.attachFails.set(33n, new ClientError('seller_error', 'GET /tab/33: 503', { status: 503 }));
      await expect(busy.keeper.ensure('meter_agent', {})).rejects.toMatchObject({ code: 'tab_unavailable' });
      expect(busy.opened).toEqual([]);
    });
  });

  describe('two sessions with one seller, buyer and line (COR-4)', () => {
    it('keeps the tab of each, never pays on one another holds, and the next run settles both', async () => {
      const file = path.join(await mkdtemp(path.join(tmpdir(), 'mcp-sessions-')), 'tabs.json');
      const running = new Set([101, 102]);
      const alive = (pid: number) => running.has(pid);
      const c = chain();
      let next = 40n;
      const nextTab = () => next++;
      const session = (pid: number) => world({ pid, alive }, offer(), c, { records: new FileTabRecords(file, { pid, alive }), nextTab });
      const s1 = session(101);
      const s2 = session(102);
      await Promise.all([s1.keeper.attachKnown(), s2.keeper.attachKnown()]);
      expect((await s1.keeper.ensure('meter_agent', {})).tabId).toBe(40n);
      // Session 2 sees tab 40 held by running session 1: it opens its own tab instead of sharing lanes.
      expect((await s2.keeper.ensure('meter_agent', {})).tabId).toBe(41n);
      expect(c.attached).toEqual([]);
      const rows = await new FileTabRecords(file).all();
      expect(rows.tabs.map((t) => [t.tabId, t.holder])).toEqual([
        [40n, 101],
        [41n, 102],
      ]);
      // Both sessions end with receipts in the current cycle (exit settles only finished cycles).
      await s1.keeper.release();
      await s2.keeper.release();
      running.clear();
      const s3 = world({ pid: 103, alive: (pid) => pid === 103 }, offer(), c, { records: new FileTabRecords(file, { pid: 103 }) });
      await s3.keeper.attachKnown();
      c.settles.length = 0;
      await s3.keeper.settle();
      expect(c.attached).toEqual([40n, 41n]);
      expect(c.settles).toEqual([
        [41n, { through: 'previous' }],
        [40n, { through: 'previous' }],
      ]);
      expect((await new FileTabRecords(file).all()).tabs.map((t) => [t.tabId, t.holder])).toEqual([
        [40n, 103],
        [41n, 103],
      ]);
    });

    it('takes over the tabs a session released while it runs, on its next settlement', async () => {
      const records = new MemoryTabRecords();
      const running = new Set([101, 102]);
      const c = chain();
      let next = 40n;
      const s1 = world({ pid: 101, alive: (p) => running.has(p) }, offer(), c, { records, nextTab: () => next++ });
      const s2 = world({ pid: 102, alive: (p) => running.has(p) }, offer(), c, { records, nextTab: () => next++ });
      await s1.keeper.ensure('meter_agent', {});
      await s2.keeper.ensure('meter_agent', {});
      await s1.keeper.release();
      running.delete(101);
      c.settles.length = 0;
      await s2.keeper.settle();
      expect(c.settles).toEqual([
        [41n, { through: 'previous' }],
        [40n, { through: 'previous' }],
      ]);
      expect(records.list(KEY).map((r) => [r.tabId, r.holder])).toEqual([
        [40n, 102],
        [41n, 102],
      ]);
    });

    it('also claims a tab whose holder stopped without releasing it (a crash)', async () => {
      const w = world();
      await seed(w.records, 40n, KEY, 999);
      expect((await w.keeper.attachKnown())?.tabId).toBe(40n);
      expect((w.records as MemoryTabRecords).list(KEY)).toEqual([{ tabId: 40n, sellerToken: 1494n, holder: PID, heartbeat: expect.any(Number) }]);
    });

    it('takes over a tab whose holder process id is alive but did not renew its hold (a reused process id after a kill or a reboot)', async () => {
      // Process 202 runs (another user's process, or a reused id), but its hold was last renewed past the lease.
      const w = world({ alive: () => true });
      await seed(w.records, 40n, KEY, 202, DEFAULT_HOLD_LEASE_MS + 1_000);
      expect((await w.keeper.attachKnown())?.tabId).toBe(40n);
      await w.keeper.settle();
      expect(w.settles).toEqual([[40n, { through: 'previous' }]]);
      expect((w.records as MemoryTabRecords).list(KEY)).toEqual([{ tabId: 40n, sellerToken: 1494n, holder: PID, heartbeat: expect.any(Number) }]);
      // A hold with no heartbeat at all (a pid only, as in a hand-written or older record) counts as stopped too.
      const bare = world({ alive: () => true });
      await bare.records.change(KEY, (r) => {
        r.tabs.push({ tabId: 41n, sellerToken: 1494n, holder: 1 });
      });
      expect((await bare.keeper.attachKnown())?.tabId).toBe(41n);
      // A hold renewed within the lease stays with its running proxy.
      const fresh = world({ open: null, alive: () => true });
      await seed(fresh.records, 42n, KEY, 202, 1_000);
      await expect(fresh.keeper.ensure('meter_agent', {})).rejects.toMatchObject({ code: 'tabs_held' });
    });

    it('renews its holds on every settlement tick and before each settlement, so a running proxy keeps its tabs past the lease', async () => {
      const clock = { now: Date.now() };
      const records = new MemoryTabRecords();
      const c = chain();
      const a = world({ pid: 101, alive: () => true, now: () => clock.now, leaseMs: 60_000 }, offer(), c, { records });
      await seed(records, 40n);
      expect((await a.keeper.attachKnown())?.tabId).toBe(40n);
      // Two ticks: each renews the hold, so after 100 s (past one lease) it is still fresh.
      clock.now += 50_000;
      await a.keeper.settle();
      clock.now += 50_000;
      await a.keeper.settle();
      const b = world({ pid: 102, open: null, alive: () => true, now: () => clock.now, leaseMs: 60_000 }, offer(), c, { records });
      await expect(b.keeper.ensure('meter_agent', {})).rejects.toMatchObject({ code: 'tabs_held', details: { pids: [101] } });
      // Once proxy 101 stops renewing, proxy 102 takes the tab over after the lease.
      clock.now += 61_000;
      const later = world({ pid: 102, open: null, alive: () => true, now: () => clock.now, leaseMs: 60_000 }, offer(), c, { records });
      expect((await later.keeper.attachKnown())?.tabId).toBe(40n);
    });

    it('releases its tabs at exit for the next run: one that may owe for its settlement, one that owes nothing as idle', async () => {
      const w = world();
      await seed(w.records, 33n);
      w.owed.set(33n, 0n);
      w.statusOf.set(33n, 'Defaulted');
      await w.keeper.attachKnown();
      await w.keeper.ensure('meter_agent', {});
      w.owed.set(35n, 0n);
      await w.keeper.release();
      // A Defaulted tab is never idle: the next proxy claims it to settle it.
      expect((w.records as MemoryTabRecords).list(KEY)).toEqual([
        { tabId: 33n, sellerToken: 1494n, holder: null },
        { tabId: 35n, sellerToken: 1494n, holder: null, idle: true },
      ]);
    });

    it('opens no more tabs than proxies pay at once when two hosts overlap every day (the idle tabs are shared)', async () => {
      const records = new MemoryTabRecords();
      const running = new Set<number>();
      const c = chain();
      c.settling.clears = true;
      let next = 40n;
      const session = (pid: number) => world({ pid, alive: (p) => running.has(p) }, offer(), c, { records, nextTab: () => next++ });
      const paid: bigint[][] = [];
      const sessions: TabKeeper[] = [];
      for (let day = 1; day <= 5; day++) {
        // Each day: host 1 starts and pays, host 2 starts while host 1 runs and pays, both stop with
        // receipts in the current cycle; the next day's start settles them.
        const pays: bigint[] = [];
        for (const pid of [day * 10 + 1, day * 10 + 2]) {
          running.add(pid);
          const s = session(pid);
          await s.keeper.attachKnown();
          await s.keeper.settle();
          const tab = await s.keeper.ensure('meter_agent', {});
          c.owed.set(tab.tabId, 5_000n);
          pays.push(tab.tabId);
          sessions.push(s.keeper);
        }
        paid.push(pays);
        for (const k of sessions.splice(0)) await k.release();
        running.clear();
      }
      expect(next - 40n).toBe(2n);
      expect(paid).toEqual([
        [40n, 41n],
        [41n, 40n],
        [41n, 40n],
        [41n, 40n],
        [41n, 40n],
      ]);
      expect(tabIds(records)).toEqual([40n, 41n]);
    });

    it('releases a held tab that owes nothing and that it does not pay with, and a running proxy takes it to pay instead of opening one', async () => {
      const records = new MemoryTabRecords();
      const running = new Set([101, 102]);
      const c = chain();
      c.settling.clears = true;
      const s1 = world({ pid: 101, alive: (p) => running.has(p) }, offer(), c, { records });
      await seed(records, 33n);
      await seed(records, 34n);
      await s1.keeper.attachKnown();
      // Session 1 holds both to settle them; once settled, it pays with neither and releases both.
      expect(s1.keeper.heldTabs().map((t) => t.tabId)).toEqual([34n, 33n]);
      await s1.keeper.settle();
      expect(s1.keeper.heldTabs()).toEqual([]);
      expect(records.list(KEY)).toEqual([
        { tabId: 33n, sellerToken: 1494n, holder: null, idle: true },
        { tabId: 34n, sellerToken: 1494n, holder: null, idle: true },
      ]);
      // A settlement does not claim an idle tab back; a paid call claims the newest one.
      c.attached.length = 0;
      await s1.keeper.settle();
      expect(c.attached).toEqual([]);
      expect((await s1.keeper.ensure('meter_agent', {})).tabId).toBe(34n);
      const s2 = world({ pid: 102, alive: (p) => running.has(p) }, offer(), c, { records });
      expect((await s2.keeper.ensure('meter_agent', {})).tabId).toBe(33n);
      // The tab paid with is kept even when it owes nothing.
      await s1.keeper.settle();
      expect(s1.keeper.heldTabs().map((t) => t.tabId)).toEqual([34n]);
      expect([s1.opened, s2.opened]).toEqual([[], []]);
    });

    it('says which running proxy holds the tabs when it may not open one (no --open-limit)', async () => {
      const w = world({ open: null, alive: (p) => p === PID || p === 202 });
      await seed(w.records, 40n, KEY, 202);
      await expect(w.keeper.ensure('meter_agent', {})).rejects.toMatchObject({ code: 'tabs_held', details: { tabIds: ['40'], pids: [202] } });
      await expect(w.keeper.ensure('meter_agent', {})).rejects.toThrow(/held by another running opentab-mcp \(process 202\).*--open-limit/);
    });
  });

  describe('a crash between the openTab and its record (COR-4)', () => {
    const SINCE = Number(OPENED_AT) - 2_000;

    it('finds the tab among the line open tabs with the seller at the next start, records it, attaches and settles it', async () => {
      const records = new MemoryTabRecords();
      const c = chain();
      // The first run: the openTab lands on chain, then the process dies before the record.
      const crashed = new TabKeeper({
        origin: ORIGIN,
        buyerToken: KEY.buyerToken,
        lineId: KEY.lineId,
        client: { openTab: () => new Promise<never>(() => undefined), attach: c.attach },
        seller: { listTools: async () => ({ tools: [] }), callTool: async () => offer() },
        network: NETWORK,
        bureau: BUREAU,
        records,
        open: { limit: 20_000_000n, cycleMs: DAY, maxLanes: 4 },
        maxPricePerCall: 3_000_000n,
        pid: 77,
        alive: () => true,
        now: () => SINCE,
      });
      void crashed.ensure('meter_agent', {});
      await new Promise((r) => setTimeout(r, 20));
      expect(records.all().opening).toEqual([{ origin: ORIGIN, buyerToken: 1492n, lineId: 3n, sellerToken: 1494n, since: SINCE, pid: 77 }]);
      expect(records.list(KEY)).toEqual([]);

      const onChain: LineTab[] = [
        { tabId: 12n, sellerToken: 1494n, openedAt: OPENED_AT - 30n * DAY },
        { tabId: 44n, sellerToken: 1500n, openedAt: OPENED_AT },
        { tabId: 45n, sellerToken: 1494n, openedAt: OPENED_AT },
      ];
      const next = world({ lineTabs: async () => onChain, now: () => SINCE + 60_000 }, offer(), c, { records });
      expect((await next.keeper.attachKnown())?.tabId).toBe(45n);
      await next.keeper.settle();
      expect(c.attached).toEqual([45n]);
      expect(c.settles).toEqual([[45n, { through: 'previous' }]]);
      expect(records.list(KEY)).toEqual([{ tabId: 45n, sellerToken: 1494n, holder: PID, heartbeat: expect.any(Number) }]);
      expect(records.all().opening).toEqual([]);
      expect(next.logs.some((l) => l.msg.startsWith('found a tab that an earlier run opened'))).toBe(true);
    });

    it('records a tab it opened but whose record write failed, on its next settlement', async () => {
      const inner = new MemoryTabRecords();
      let failed = false;
      // The first change after the openTab (its record) fails, as a full disk would.
      const flaky: TabRecordStore = {
        change: async (key, edit) => {
          if (!failed && w.opened.length > 0) {
            failed = true;
            throw new Error('ENOSPC: no space left on device');
          }
          return inner.change(key, edit);
        },
      };
      const c = chain();
      const w = world({ lineTabs: async () => [{ tabId: 35n, sellerToken: 1494n, openedAt: OPENED_AT }], now: () => SINCE + 1_000 }, offer(), c, { records: flaky });
      expect((await w.keeper.ensure('meter_agent', {})).tabId).toBe(35n);
      expect([inner.list(KEY), inner.all().opening.length]).toEqual([[], 1]);
      await w.keeper.settle();
      expect([inner.list(KEY), inner.all().opening]).toEqual([[{ tabId: 35n, sellerToken: 1494n, holder: PID, heartbeat: expect.any(Number) }], []]);
      // It was held all along: not attached a second time.
      expect(c.attached).toEqual([]);
    });

    it('waits while another running proxy opens a tab, and drops an open whose tab is not found in time', async () => {
      const records = new MemoryTabRecords();
      await records.change(KEY, (r) => {
        r.opening.push({ sellerToken: 1494n, since: SINCE, pid: 77 }, { sellerToken: 1494n, since: SINCE, pid: 88 });
      });
      let reads = 0;
      const lineTabs = async () => (reads++, [] as LineTab[]);
      const busy = world({ lineTabs, alive: (p) => p === PID || p === 88, now: () => SINCE + 60_000 }, offer(), chain(), { records });
      await busy.keeper.attachKnown();
      expect(reads).toBe(0);
      const late = world({ lineTabs, alive: (p) => p === PID, now: () => SINCE + 31 * 60_000 }, offer(), chain(), { records });
      await late.keeper.attachKnown();
      expect(reads).toBe(1);
      expect(records.all().opening).toEqual([]);
      expect(late.logs.filter((l) => l.msg.startsWith('no tab was found for an openTab'))).toHaveLength(2);
    });

    it('does not wait for an open whose process id runs long after (a reused id): no openTab takes 30 minutes', async () => {
      const records = new MemoryTabRecords();
      await records.change(KEY, (r) => {
        r.opening.push({ sellerToken: 1494n, since: SINCE, pid: 88 });
      });
      let reads = 0;
      const lineTabs = async () => (reads++, [] as LineTab[]);
      const late = world({ lineTabs, alive: () => true, now: () => SINCE + 31 * 60_000 }, offer(), chain(), { records });
      await late.keeper.attachKnown();
      expect(reads).toBe(1);
      expect(records.all().opening).toEqual([]);
    });

    it('records a tab that a failed openTab names as open on chain, and keeps looking for one that may have opened', async () => {
      const c = chain();
      const failing = (e: ClientError, records: MemoryTabRecords) =>
        new TabKeeper({
          origin: ORIGIN,
          buyerToken: KEY.buyerToken,
          lineId: KEY.lineId,
          client: { openTab: async () => Promise.reject(e), attach: c.attach },
          seller: { listTools: async () => ({ tools: [] }), callTool: async () => offer() },
          network: NETWORK,
          bureau: BUREAU,
          records,
          open: { limit: 20_000_000n, cycleMs: DAY, maxLanes: 4 },
          maxPricePerCall: 3_000_000n,
          pid: PID,
          alive: (p) => p === PID,
          now: () => SINCE,
        });
      const a = new MemoryTabRecords();
      const named = failing(new ClientError('tab_not_found', 'openTab finalized', { details: { agreementHash: 'ab', tabId: '46' } }), a);
      await expect(named.ensure('meter_agent', {})).rejects.toMatchObject({ code: 'tab_not_found' });
      expect([a.list(KEY), a.all().opening]).toEqual([[{ tabId: 46n, sellerToken: 1494n, holder: PID, heartbeat: expect.any(Number) }], []]);
      // The next paid call attaches it instead of opening another.
      expect((await named.ensure('meter_agent', {})).tabId).toBe(46n);

      const b = new MemoryTabRecords();
      const unanswered = failing(new ClientError('submitted_unconfirmed', 'no answer', { details: { agreementHash: 'cd' } }), b);
      await expect(unanswered.ensure('meter_agent', {})).rejects.toMatchObject({ code: 'submitted_unconfirmed' });
      expect([b.list(KEY), b.all().opening]).toEqual([[], [{ origin: ORIGIN, buyerToken: 1492n, lineId: 3n, sellerToken: 1494n, since: SINCE, pid: PID }]]);

      const d = new MemoryTabRecords();
      await expect(failing(new ClientError('no_room', 'the line has no room'), d).ensure('meter_agent', {})).rejects.toMatchObject({ code: 'no_room' });
      expect([d.list(KEY), d.all().opening]).toEqual([[], []]);
    });
  });
});

describe('FileTabRecords', () => {
  const tmp = async () => path.join(await mkdtemp(path.join(tmpdir(), 'mcp-tabs-')), 'nested', 'tabs.json');

  it('keeps records per seller origin, buyer and line in a file only its owner can read', async () => {
    const file = await tmp();
    const records = new FileTabRecords(file);
    expect(await records.all()).toEqual({ tabs: [], opening: [] });
    await seed(records, 35n);
    await seed(records, 36n, { ...KEY, origin: 'https://notary.example' });
    await seed(records, 37n, { ...KEY, lineId: 4n });
    await seed(records, 38n);
    const again = new FileTabRecords(file);
    expect(await again.change(KEY, (r) => r.tabs)).toEqual([
      { tabId: 35n, sellerToken: 1494n, holder: null },
      { tabId: 38n, sellerToken: 1494n, holder: null },
    ]);
    expect((await again.all()).tabs.map((t) => [t.origin, t.lineId, t.tabId])).toEqual([
      [ORIGIN, 3n, 35n],
      ['https://notary.example', 3n, 36n],
      [ORIGIN, 4n, 37n],
      [ORIGIN, 3n, 38n],
    ]);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(JSON.parse(await readFile(file, 'utf8')).version).toBe(2);
  });

  it('loses no record when two stores on one file change it at once', async () => {
    const file = await tmp();
    const a = new FileTabRecords(file, { pid: 101, alive: () => true });
    const b = new FileTabRecords(file, { pid: 102, alive: () => true });
    await Promise.all(Array.from({ length: 20 }, (_, i) => seed(i % 2 === 0 ? a : b, BigInt(100 + i))));
    expect((await a.all()).tabs.map((t) => t.tabId).sort((x, y) => Number(x - y))).toEqual(Array.from({ length: 20 }, (_, i) => BigInt(100 + i)));
  });

  it('waits for a lock held by a running process, breaks one left by a process that stopped, and gives up after its timeout', async () => {
    const file = await tmp();
    const store = new FileTabRecords(file, { pid: 101, alive: (pid) => pid === 202, lockTimeoutMs: 2_000 });
    await seed(store, 35n);
    await writeFile(`${file}.lock`, `202 ${Date.now()}\n`);
    let done = false;
    const waiting = seed(store, 36n).then(() => (done = true));
    await new Promise((r) => setTimeout(r, 100));
    expect(done).toBe(false);
    await rm(`${file}.lock`);
    await waiting;
    expect((await store.all()).tabs.map((t) => t.tabId)).toEqual([35n, 36n]);

    await writeFile(`${file}.lock`, `303 ${Date.now()}\n`);
    await seed(store, 37n);
    expect((await store.all()).tabs.map((t) => t.tabId)).toEqual([35n, 36n, 37n]);

    await writeFile(`${file}.lock`, `202 ${Date.now()}\n`);
    const impatient = new FileTabRecords(file, { pid: 101, alive: () => true, lockTimeoutMs: 50 });
    await expect(seed(impatient, 38n)).rejects.toThrow(/held by another process/);
  });

  it('loses no record when several stores break one stale lock at once (COR-4)', { timeout: 30_000 }, async () => {
    let lost = 0;
    for (let round = 0; round < 60; round++) {
      const file = await tmp();
      await mkdir(path.dirname(file), { recursive: true });
      // Left by a process that died while it held the lock.
      await writeFile(`${file}.lock`, `999 ${Date.now()}\n`);
      const stores = [101, 102, 103, 104].map((pid) => new FileTabRecords(file, { pid, alive: (p) => p !== 999 }));
      await Promise.all(stores.map((s, i) => seed(s, BigInt(100 + i))));
      if ((await stores[0]!.all()).tabs.length !== stores.length) lost++;
      await expect(stat(`${file}.lock`)).rejects.toMatchObject({ code: 'ENOENT' });
    }
    expect(lost).toBe(0);
  });

  it('removes only its own lock at the end, not one another process took meanwhile', async () => {
    const file = await tmp();
    const store = new FileTabRecords(file, { pid: 101, alive: () => true });
    const theirs = `202 ${Date.now()} 0123abcd\n`;
    await store.change(KEY, () => {
      // As if another process found this change's lock stale (held past 30 s) and took its own.
      writeFileSync(`${file}.lock`, theirs);
    });
    expect(readFileSync(`${file}.lock`, 'utf8')).toBe(theirs);
  });

  it('lets one of two proxies of the line that start at once claim a version-1 record, and only one pays with it', async () => {
    const file = await tmp();
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify({ version: 1, tabs: { [ORIGIN]: { tabId: '33', sellerToken: '1494' } } }));
    const running = new Set([101, 102]);
    const alive = (p: number) => running.has(p);
    const c = chain();
    const slow = { ...c, attach: async (id: bigint) => (await new Promise((r) => setTimeout(r, 30)), c.attach(id)) };
    let next = 40n;
    const proxy = (pid: number) => world({ pid, alive }, offer(), slow, { records: new FileTabRecords(file, { pid, alive }), nextTab: () => next++ });
    const a = proxy(101);
    const b = proxy(102);
    await Promise.all([a.keeper.attachKnown(), b.keeper.attachKnown()]);
    expect(c.attached).toEqual([33n]);
    const [pa, pb] = await Promise.all([a.keeper.ensure('meter_agent', {}), b.keeper.ensure('meter_agent', {})]);
    expect([pa.tabId, pb.tabId].sort()).toEqual([33n, 40n]);
    expect((await new FileTabRecords(file).all()).tabs.find((t) => t.tabId === 33n)).toMatchObject({ buyerToken: 1492n, lineId: 3n });
  });

  it('a proxy of another line hands a version-1 record back to that line', async () => {
    const file = await tmp();
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify({ version: 1, tabs: { [ORIGIN]: { tabId: '33', sellerToken: '1494' } } }));
    const c = chain();
    c.lineOf.set(33n, 7n);
    const other = world({}, offer(), c, { records: new FileTabRecords(file) });
    await other.keeper.attachKnown();
    expect((await new FileTabRecords(file).all()).tabs).toEqual([{ origin: ORIGIN, buyerToken: null, lineId: null, tabId: 33n, sellerToken: 1494n, holder: null }]);
  });

  it('reads a version-1 file (one record per origin) as unclaimed records the first proxy of their line claims', async () => {
    const file = await tmp();
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify({ version: 1, tabs: { [ORIGIN]: { tabId: '33', sellerToken: '1494' }, 'https://notary.example': { tabId: '34', sellerToken: '1495' } } }));
    const records = new FileTabRecords(file);
    expect((await records.all()).tabs).toEqual([
      { origin: ORIGIN, buyerToken: null, lineId: null, tabId: 33n, sellerToken: 1494n, holder: null },
      { origin: 'https://notary.example', buyerToken: null, lineId: null, tabId: 34n, sellerToken: 1495n, holder: null },
    ]);
    // A proxy of another line leaves it; the proxy of its line claims it.
    const c = chain();
    c.lineOf.set(33n, 7n);
    const other = world({}, offer(), c, { records });
    expect((await other.keeper.ensure('meter_agent', {})).tabId).toBe(35n);
    expect((await records.all()).tabs.find((t) => t.tabId === 33n)).toMatchObject({ buyerToken: null, lineId: null });
    c.lineOf.delete(33n);
    // Tab 35 stays with the running proxy that opened it.
    const own = world({ pid: 102, alive: (p) => p === 102 || p === PID }, offer(), c, { records: new FileTabRecords(file, { pid: 102 }) });
    expect((await own.keeper.attachKnown())?.tabId).toBe(33n);
    expect((await records.all()).tabs.find((t) => t.tabId === 33n)).toEqual({ origin: ORIGIN, buyerToken: 1492n, lineId: 3n, tabId: 33n, sellerToken: 1494n, holder: 102, heartbeat: expect.any(Number) });
  });

  it('refuses a file that is not a tab record file', async () => {
    const file = await tmp();
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, '{"version":3}');
    await expect(new FileTabRecords(file).all()).rejects.toThrow(/not a tab record file/);
    await writeFile(file, 'not json');
    await expect(new FileTabRecords(file).all()).rejects.toThrow(/not a tab record file/);
  });
});
