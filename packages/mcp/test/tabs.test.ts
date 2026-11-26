import { mkdtemp, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { OpenedTab, OpenTabRequest, Tab } from '@opentab/client';
import { contractAddress } from '@opentab/codec';
import { describe, expect, it } from 'vitest';
import type { SellerTools } from '../src/buyer.js';
import { FileTabRecords, type TabKeeperOptions, TabKeeper, type TabRecord, type TabRecordStore } from '../src/tabs.js';
import { CCD_TAB_META_KEY } from '../src/wire.js';

const ORIGIN = 'https://meter.example';
const NETWORK = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const BUREAU = contractAddress(13064n, 0n);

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

class MemoryRecords implements TabRecordStore {
  readonly map = new Map<string, TabRecord>();
  async get(origin: string) {
    return this.map.get(origin) ?? null;
  }
  async set(origin: string, r: TabRecord) {
    this.map.set(origin, r);
  }
}

function world(over: Partial<TabKeeperOptions> = {}, answer: unknown = offer()) {
  const opened: OpenTabRequest[] = [];
  const attached: bigint[] = [];
  const settles: unknown[] = [];
  const statusOf = new Map<bigint, string>();
  /** The status a tab's next settlement leaves it in (a cure, say). */
  const afterSettle = new Map<bigint, string>();
  const tabOf = (id: bigint) => {
    const view = { status: statusOf.get(id) ?? 'Active' };
    return {
      tabId: id,
      get view() {
        return view;
      },
      status: () => ({ outstanding: 5_000n }),
      settle: async (o: unknown) => {
        settles.push([id, o]);
        view.status = afterSettle.get(id) ?? view.status;
        return null;
      },
    } as unknown as Tab;
  };
  const client = {
    openTab: async (req: OpenTabRequest): Promise<OpenedTab> => {
      opened.push(req);
      await new Promise((r) => setTimeout(r, 5));
      return { tab: tabOf(35n), limit: req.limit, bounds: {} as OpenedTab['bounds'], handshake: {} as OpenedTab['handshake'], handshakeBinding: 'http', openTx: { txHash: 'aa', blockHash: 'bb' } };
    },
    attach: async (id: bigint) => (attached.push(id), tabOf(id)),
  };
  const unpaid: string[] = [];
  const seller: SellerTools = {
    listTools: async () => ({ tools: [] }),
    callTool: async (p) => (unpaid.push(p.name), answer),
  };
  const records = new MemoryRecords();
  const keeper = new TabKeeper({ origin: ORIGIN, client, seller, network: NETWORK, bureau: BUREAU, records, open: { limit: 20_000_000n, cycleMs: 86_400_000n, maxLanes: 4 }, maxPricePerCall: 3_000_000n, ...over });
  return { keeper, opened, attached, records, unpaid, settles, statusOf, afterSettle };
}

describe('TabKeeper', () => {
  it('opens one tab on the first paid call from the offer of its unpaid answer, and records it', async () => {
    const w = world();
    const [a, b] = await Promise.all([w.keeper.ensure('meter_agent', { token: '5' }), w.keeper.ensure('meter_agent', { token: '6' })]);
    expect(a).toBe(b);
    expect(w.opened).toEqual([{ url: ORIGIN, sellerToken: 1494n, payTo: '3Wpy6RiSnkqdFnQxwNQKGa4gxwP7Yy5QsYnnChYzYN3ggHirsE', limit: 20_000_000n, cycleMs: 86_400_000n, maxLanes: 4, maxPricePerCall: 3_000_000n }]);
    expect(w.unpaid).toEqual(['meter_agent']);
    expect(w.records.map.get(ORIGIN)).toEqual({ tabId: 35n, sellerToken: 1494n });
    expect(w.keeper.held()?.tabId).toBe(35n);
  });

  it('attaches the tab named by --tab, or the one recorded for the seller, instead of opening one', async () => {
    const named = world({ tabId: 31n });
    expect((await named.keeper.ensure('meter_agent', {})).tabId).toBe(31n);
    const recorded = world();
    await recorded.records.set(ORIGIN, { tabId: 33n, sellerToken: 1494n });
    expect((await recorded.keeper.attachKnown())?.tabId).toBe(33n);
    expect([named.opened, recorded.opened, recorded.attached]).toEqual([[], [], [33n]]);
    expect(await world().keeper.attachKnown()).toBeNull();
  });

  it('opens a new tab when the recorded one is no longer Active, and keeps a --tab as given', async () => {
    const w = world();
    await w.records.set(ORIGIN, { tabId: 33n, sellerToken: 1494n });
    w.statusOf.set(33n, 'Closed');
    expect((await w.keeper.ensure('meter_agent', {})).tabId).toBe(35n);
    expect(w.records.map.get(ORIGIN)?.tabId).toBe(35n);
    const given = world({ tabId: 33n });
    given.statusOf.set(33n, 'Defaulted');
    expect((await given.keeper.ensure('meter_agent', {})).tabId).toBe(33n);
    expect(given.opened).toEqual([]);
  });

  it('opens a new tab after attaching a recorded Closed tab at start, as the proxy runs (attachKnown, then calls)', async () => {
    const w = world();
    await w.records.set(ORIGIN, { tabId: 33n, sellerToken: 1494n });
    w.statusOf.set(33n, 'Closed');
    expect(await w.keeper.attachKnown()).toBeNull();
    expect(await w.keeper.settle()).toBeNull();
    expect((await w.keeper.ensure('meter_agent', {})).tabId).toBe(35n);
    expect((await w.keeper.ensure('meter_agent', {})).tabId).toBe(35n);
    expect([w.attached, w.opened.length, w.records.map.get(ORIGIN)?.tabId, w.settles]).toEqual([[33n], 1, 35n, []]);
  });

  it('settles a recorded Defaulted tab without paying on it, and pays on it again once its settlement cures it', async () => {
    const stays = world();
    await stays.records.set(ORIGIN, { tabId: 33n, sellerToken: 1494n });
    stays.statusOf.set(33n, 'Defaulted');
    expect((await stays.keeper.attachKnown())?.tabId).toBe(33n);
    await stays.keeper.settle();
    expect((await stays.keeper.ensure('meter_agent', {})).tabId).toBe(35n);
    // The new tab pays; the Defaulted one is still settled on every tick.
    await stays.keeper.settle();
    expect(stays.settles).toEqual([[33n, { through: 'previous' }], [35n, { through: 'previous' }], [33n, { through: 'previous' }]]);

    const cured = world();
    await cured.records.set(ORIGIN, { tabId: 33n, sellerToken: 1494n });
    cured.statusOf.set(33n, 'Defaulted');
    cured.afterSettle.set(33n, 'Active');
    await cured.keeper.attachKnown();
    await cured.keeper.settle();
    expect((await cured.keeper.ensure('meter_agent', {})).tabId).toBe(33n);
    expect(cured.opened).toEqual([]);
  });

  it('opens a new tab when the tab it pays with is seen Closed or Defaulted while it runs', async () => {
    const w = world();
    await w.records.set(ORIGIN, { tabId: 33n, sellerToken: 1494n });
    w.afterSettle.set(33n, 'Closed');
    expect((await w.keeper.ensure('meter_agent', {})).tabId).toBe(33n);
    await w.keeper.settle();
    expect((await w.keeper.ensure('meter_agent', {})).tabId).toBe(35n);
    expect(w.attached).toEqual([33n]);
  });

  it('opens nothing without open terms, or for an offer on another network, bureau or origin', async () => {
    await expect(world({ open: null }).keeper.ensure('meter_agent', {})).rejects.toMatchObject({ code: 'no_tab' });
    await expect(world({}, offer({ network: 'ccd:9dd9ca4d19e9393877d2c44b70f89acb' })).keeper.ensure('meter_agent', {})).rejects.toMatchObject({ code: 'wrong_network' });
    await expect(world({}, offer({ index: '1' })).keeper.ensure('meter_agent', {})).rejects.toMatchObject({ code: 'wrong_bureau' });
    await expect(world({}, offer({ termsUrl: 'https://elsewhere.example/.well-known/ccd-tab/terms' })).keeper.ensure('meter_agent', {})).rejects.toMatchObject({ code: 'wrong_origin' });
    await expect(world({}, { content: [{ type: 'text', text: 'free' }] }).keeper.ensure('meter_agent', {})).rejects.toMatchObject({ code: 'no_tab_offer' });
  });

  it('settles the finished cycles of the held tab only', async () => {
    const w = world({ tabId: 31n });
    expect(await w.keeper.settle()).toBeNull();
    expect(w.settles).toEqual([]);
    await w.keeper.ensure('meter_agent', {});
    await w.keeper.settle();
    expect(w.settles).toEqual([[31n, { through: 'previous' }]]);
  });
});

describe('FileTabRecords', () => {
  it('keeps records per seller origin in a file only its owner can read', async () => {
    const file = path.join(await mkdtemp(path.join(tmpdir(), 'mcp-tabs-')), 'nested', 'tabs.json');
    const records = new FileTabRecords(file);
    expect(await records.get(ORIGIN)).toBeNull();
    await records.set(ORIGIN, { tabId: 35n, sellerToken: 1494n });
    await records.set('https://notary.example', { tabId: 36n, sellerToken: 1495n });
    expect(await new FileTabRecords(file).get(ORIGIN)).toEqual({ tabId: 35n, sellerToken: 1494n });
    expect((await stat(file)).mode & 0o777).toBe(0o600);
  });
});
