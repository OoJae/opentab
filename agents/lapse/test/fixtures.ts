/**
 * Fakes for Lapse tests: a scripted tab (the `LapseTab` port), its opener, the chain port, and a
 * memory logger. Accounts and keys are TEST ONLY, derived from public labels.
 */
import { type Logger } from '@opentab/agent-kit';
import { sha256, type Standing, type TabView, utf8 } from '@opentab/codec';
import type { CureSettlement, LapseChain, LapseTab, LapseTabs, LineStanding } from '../src/index.js';

export const h = (label: string): Uint8Array => sha256(utf8(`opentab test-only: lapse ${label}`));
/** 2026-11-19T12:00:00Z */
export const OPENED_AT = Date.UTC(2026, 10, 19, 12);
export const METER = 'https://meter.opentab.example';
export const AGENT_TOKEN = 41n;

export function tabView(overrides: Partial<TabView> = {}): TabView {
  return {
    lineId: 3n,
    sellerToken: 12n,
    sellerOwner: h('seller owner'),
    sellerWallet: h('seller wallet'),
    sellerKey: h('seller key'),
    limit: 200_000_000n,
    cycleMs: 120_000n,
    graceMs: 60_000n,
    settleWindowMs: 60_000n,
    maxLanes: 4,
    openedAt: BigInt(OPENED_AT),
    // As tabOf reads it: one entry per lane up to maxLanes.
    lanes: Array.from({ length: 4 }, () => ({ seq: 0n, chargedCumulative: 0n })),
    settledTotal: 0n,
    lastSettledCycle: null,
    lastSettledAt: null,
    lastAcked: false,
    lastOnTime: false,
    reportedTotal: 0n,
    status: 'Active',
    closeRequestedAt: null,
    curedAt: null,
    agreementHash: h('agreement'),
    ...overrides,
  };
}

export type Responder = (url: string, n: number) => Response | Promise<Response>;

/**
 * A tab that answers every call with `respond` and records what Lapse did with it. An answered
 * (2xx) call is receipted on lane `laneOf(n)` at `priceOf(n)` (default lane 0, 1 CCD), as the
 * client's lowest-free-lane rule puts sequential calls.
 */
export class FakeTab implements LapseTab {
  readonly tabId: bigint;
  view: TabView;
  readonly fetched: string[] = [];
  readonly settleCalls: { through: 'current' }[] = [];
  respond: Responder = () => new Response('{"ok":true}', { status: 200 });
  laneOf: (n: number) => number = () => 0;
  priceOf: (n: number) => bigint = () => 1_000_000n;
  readonly #lanes = new Map<number, { seq: bigint; cumulative: bigint }>();
  /** What `settle` does (default: pays everything and cures). */
  onSettle: (tab: FakeTab) => CureSettlement | null = (tab) => {
    tab.view = { ...tab.view, settledTotal: tab.view.reportedTotal, status: 'Active', curedAt: BigInt(OPENED_AT + 600_000) };
    return { cycle: 5, amount: tab.view.reportedTotal, total: tab.view.reportedTotal, acked: false, txHash: 'cd'.repeat(32) };
  };
  /** Checked before each call: lets a test see the state already persisted. */
  beforeFetch: () => void | Promise<void> = () => {};

  constructor(tabId = 9n, view: TabView = tabView()) {
    this.tabId = tabId;
    this.view = view;
  }

  async fetch(url: string): Promise<Response> {
    await this.beforeFetch();
    this.fetched.push(url);
    const n = this.fetched.length;
    const res = await this.respond(url, n);
    if (res.ok) {
      const lane = this.laneOf(n);
      const head = this.#lanes.get(lane) ?? { seq: 0n, cumulative: 0n };
      this.#lanes.set(lane, { seq: head.seq + 1n, cumulative: head.cumulative + this.priceOf(n) });
    }
    return res;
  }

  status() {
    const lanes = [...this.#lanes.entries()].sort(([a], [b]) => a - b).map(([lane, head]) => ({ lane, ...head }));
    const receiptedTotal = lanes.reduce((s, l) => s + l.cumulative, 0n);
    const outstanding = receiptedTotal > this.view.settledTotal ? receiptedTotal - this.view.settledTotal : 0n;
    return { receiptedTotal, settledTotal: this.view.settledTotal, outstanding, calls: this.fetched.length, lanes };
  }

  async refresh(): Promise<TabView> {
    return this.view;
  }

  async settle(opts: { readonly through: 'current' }): Promise<CureSettlement | null> {
    this.settleCalls.push({ through: opts.through });
    return this.onSettle(this);
  }
}

export class FakeTabs implements LapseTabs {
  readonly opened: FakeTab[] = [];
  readonly attached: bigint[] = [];
  readonly tab: FakeTab;
  openError: Error | null = null;
  /** Runs at the start of every openTab (a test records a handshake exchange here). */
  beforeOpen: (() => void) | null = null;

  constructor(tab: FakeTab = new FakeTab()) {
    this.tab = tab;
  }

  async openTab(): Promise<LapseTab> {
    this.beforeOpen?.();
    if (this.openError !== null) throw this.openError;
    this.opened.push(this.tab);
    return this.tab;
  }

  async attach(tabId: bigint): Promise<LapseTab> {
    this.attached.push(tabId);
    return this.tab;
  }
}

export function standing(overrides: Partial<Standing> = {}): Standing {
  return { k: 0, openLimits: 100_000_000n, openDefaults: 0, flagUntil: 0n, defaultsTotal: 0, onTimeCycles: 0, ...overrides };
}

/** A standing flagged for 24 h from `atMs`, as reportDefault leaves it. */
export const flaggedStanding = (atMs: number): Standing => standing({ openDefaults: 1, flagUntil: BigInt(atMs + 86_400_000), defaultsTotal: 1 });

/** The chain port: tabs by id, and the line's standing. */
export class FakeChain implements LapseChain {
  readonly tabs = new Map<bigint, TabView>();
  readonly read: bigint[] = [];
  lineStandingValue: LineStanding = { own: standing(), linked: null };

  async tabOf(tabId: bigint): Promise<TabView | null> {
    this.read.push(tabId);
    return this.tabs.get(tabId) ?? null;
  }

  async lineStanding(): Promise<LineStanding> {
    return this.lineStandingValue;
  }
}

export function memoryLogger(): { log: Logger; lines: Record<string, unknown>[] } {
  const lines: Record<string, unknown>[] = [];
  return { lines, log: (level, msg, fields) => void lines.push({ level, msg, ...fields }) };
}
