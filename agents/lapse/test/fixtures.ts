/**
 * Fakes for Lapse tests: a scripted tab (the `LapseTab` port), its opener, and a memory logger.
 * Accounts and keys are TEST ONLY, derived from public labels.
 */
import { type Logger } from '@opentab/agent-kit';
import { sha256, type TabView, utf8 } from '@opentab/codec';
import type { CureSettlement, LapseTab, LapseTabs } from '../src/index.js';

const h = (label: string): Uint8Array => sha256(utf8(`opentab test-only: lapse ${label}`));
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
    lanes: [],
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

/** A tab that answers every call with `responder` and records what Lapse did with it. */
export class FakeTab implements LapseTab {
  readonly tabId: bigint;
  view: TabView;
  readonly fetched: string[] = [];
  readonly settleCalls: { through: 'current' }[] = [];
  respond: Responder = () => new Response('{"ok":true}', { status: 200 });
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
    return this.respond(url, this.fetched.length);
  }

  status() {
    const receiptedTotal = BigInt(this.fetched.length) * 1_000_000n;
    return { receiptedTotal, settledTotal: this.view.settledTotal, outstanding: receiptedTotal - this.view.settledTotal, calls: this.fetched.length };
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

  constructor(tab: FakeTab = new FakeTab()) {
    this.tab = tab;
  }

  async openTab(): Promise<LapseTab> {
    if (this.openError !== null) throw this.openError;
    this.opened.push(this.tab);
    return this.tab;
  }

  async attach(tabId: bigint): Promise<LapseTab> {
    this.attached.push(tabId);
    return this.tab;
  }
}

export function memoryLogger(): { log: Logger; lines: Record<string, unknown>[] } {
  const lines: Record<string, unknown>[] = [];
  return { lines, log: (level, msg, fields) => void lines.push({ level, msg, ...fields }) };
}
