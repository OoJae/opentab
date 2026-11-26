/**
 * The proxy's tab with its seller: attached when one is known (a `--tab` id or the record of an
 * earlier run), otherwise opened on the first paid call when the buyer allowed it (`open` terms):
 * the seller's offer is read from that call's unpaid answer, then @opentab/client runs the handshake
 * and the agent-sent sponsored `openTab`, as Scout does. One tab pays at a time.
 *
 * A known tab that is not Active (Closed, or Defaulted) pays nothing more. With `open` terms and no
 * `--tab`, it is kept only to settle what is still due on it, and the next paid call opens a new tab;
 * a Defaulted tab whose settlement cures it (the contract sets it Active again once the reported
 * total is settled) pays again if no new tab was opened meanwhile. A `--tab`, or a tab held without
 * `open` terms, is used as given: the seller refuses what it cannot pay.
 *
 * Settlement is the buyer's duty: {@link TabKeeper.settle} settles finished cycles (`previous`), and
 * the proxy calls it on a timer while it runs and once at start. A cycle left unsettled past its
 * grace period is past due at the seller, and then reported in default.
 */
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ClientError, type OpenedTab, type OpenTabRequest, parsePaymentRequired, type Settlement, type SettleOptions, type Tab } from '@opentab/client';
import type { ContractAddress } from '@opentab/codec';
import { z } from 'zod';
import type { ProxyLog, SellerTools } from './buyer.js';
import { TOOL_CALL_TIMEOUT_MS } from './buyer.js';
import { paymentRequiredOf, type ToolResult } from './wire.js';

/** What the proxy remembers of a tab between runs. */
export interface TabRecord {
  readonly tabId: bigint;
  readonly sellerToken: bigint;
}

export interface TabRecordStore {
  get(origin: string): Promise<TabRecord | null>;
  set(origin: string, record: TabRecord): Promise<void>;
}

const U64 = z.string().regex(/^(0|[1-9][0-9]{0,19})$/);
const fileSchema = z.object({ version: z.literal(1), tabs: z.record(z.string().max(2048), z.object({ tabId: U64, sellerToken: U64 }).strict()) }).strict();

/** Tab records in one JSON file (mode 600), keyed by seller origin; written atomically. */
export class FileTabRecords implements TabRecordStore {
  readonly #file: string;

  constructor(file: string) {
    this.#file = file;
  }

  async #read(): Promise<z.infer<typeof fileSchema>> {
    let raw: string;
    try {
      raw = await readFile(this.#file, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, tabs: {} };
      throw e;
    }
    const parsed = fileSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) throw new Error(`${this.#file} is not a tab record file`);
    return parsed.data;
  }

  async get(origin: string): Promise<TabRecord | null> {
    const rec = (await this.#read()).tabs[origin];
    return rec === undefined ? null : { tabId: BigInt(rec.tabId), sellerToken: BigInt(rec.sellerToken) };
  }

  async set(origin: string, record: TabRecord): Promise<void> {
    const data = await this.#read();
    data.tabs[origin] = { tabId: record.tabId.toString(), sellerToken: record.sellerToken.toString() };
    await mkdir(path.dirname(this.#file), { recursive: true, mode: 0o700 });
    const tmp = `${this.#file}.${process.pid}.tmp`;
    await writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
    await chmod(tmp, 0o600);
    await rename(tmp, this.#file);
  }
}

/** The terms the proxy proposes when it opens a tab. */
export interface OpenTerms {
  /** microCCD. */
  readonly limit: bigint;
  readonly cycleMs: bigint;
  readonly maxLanes: number;
}

export interface TabKeeperOptions {
  /** The seller's origin. */
  readonly origin: string;
  /** The buyer client (built with `toolCallFetch`). */
  readonly client: { openTab(req: OpenTabRequest): Promise<OpenedTab>; attach(tabId: bigint, opts: { url: string; maxPricePerCall: bigint }): Promise<Tab> };
  readonly seller: SellerTools;
  /** CAIP-2 network and bureau the offer must name. */
  readonly network: string;
  readonly bureau: ContractAddress;
  readonly records: TabRecordStore;
  /** Attach this tab (`--tab`) instead of a recorded or new one. */
  readonly tabId?: bigint;
  /** Open a tab on the first paid call when none is known; null: never open one. */
  readonly open: OpenTerms | null;
  readonly maxPricePerCall: bigint;
  readonly log?: ProxyLog;
}

export class TabKeeper {
  readonly #o: TabKeeperOptions;
  /** The tab calls are paid with. */
  #tab: Tab | null = null;
  /** Earlier tabs that are Defaulted: settled until they are cured or closed, never paid with. */
  #retired: Tab[] = [];
  /** Whether the known tab (`--tab`, else the recorded one) was attached already. */
  #attached = false;
  #pending: Promise<Tab> | null = null;

  constructor(opts: TabKeeperOptions) {
    this.#o = opts;
  }

  /** The tab paid with now, else the earlier tab still being settled, if any. */
  held(): Tab | null {
    return this.#tab ?? this.#retired[0] ?? null;
  }

  /** Whether `tab` pays calls: an Active tab, or any tab when no other may be opened in its place. */
  #pays(tab: Tab): boolean {
    return tab.view.status === 'Active' || this.#o.tabId !== undefined || this.#o.open === null;
  }

  /** Stops paying with `tab`; a Defaulted one is kept to settle (and may be cured), a Closed one is done. */
  #retire(tab: Tab): void {
    if (this.#tab === tab) this.#tab = null;
    if (tab.view.status === 'Defaulted' && !this.#retired.includes(tab)) this.#retired.push(tab);
  }

  /** The tab, attached or opened on first use; concurrent first calls share one. */
  ensure(tool: string, args: Record<string, unknown>): Promise<Tab> {
    const held = this.#tab;
    if (held !== null && this.#pays(held)) return Promise.resolve(held);
    this.#pending ??= this.#acquire(tool, args).then(
      (tab) => {
        this.#tab = tab;
        this.#pending = null;
        return tab;
      },
      (e: unknown) => {
        this.#pending = null;
        throw e;
      },
    );
    return this.#pending;
  }

  /**
   * Attaches the known tab without a call (at start, to settle what is due): it pays calls when it
   * may (see the class comment), else it is only settled. Null when no tab is known.
   */
  async attachKnown(): Promise<Tab | null> {
    await this.#attachKnownOnce();
    return this.held();
  }

  async #attachKnownOnce(): Promise<void> {
    if (this.#attached) return;
    const o = this.#o;
    const known = o.tabId ?? (await o.records.get(o.origin))?.tabId;
    if (known !== undefined) {
      const tab = await o.client.attach(known, { url: o.origin, maxPricePerCall: o.maxPricePerCall });
      o.log?.('info', 'tab attached', { tabId: known.toString(), origin: o.origin, status: tab.view.status });
      if (this.#pays(tab)) {
        this.#tab = tab;
      } else {
        o.log?.('warn', 'the known tab is not Active: the next paid call opens a new one (a Defaulted tab is still settled)', { tabId: known.toString(), status: tab.view.status });
        this.#retire(tab);
      }
    }
    this.#attached = true;
  }

  async #acquire(tool: string, args: Record<string, unknown>): Promise<Tab> {
    const o = this.#o;
    const url = o.origin;
    await this.#attachKnownOnce();
    const held = this.#tab;
    if (held !== null) {
      if (this.#pays(held)) return held;
      // It stopped being Active while held (a settlement's chain read saw it Closed or Defaulted).
      o.log?.('warn', 'the tab is no longer Active: this call opens a new one (a Defaulted tab is still settled)', { tabId: held.tabId.toString(), status: held.view.status });
      this.#retire(held);
    }
    // A Defaulted tab cured by its settlement pays again before any new tab is opened.
    const cured = this.#retired.find((t) => t.view.status === 'Active');
    if (cured !== undefined) {
      this.#retired = this.#retired.filter((t) => t !== cured);
      return cured;
    }
    if (o.open === null) {
      throw new ClientError('no_tab', `no tab with ${o.origin}: pass --tab <id>, or --open-limit to let this proxy open one`);
    }
    // The offer: the unpaid answer of the call that needs the tab (a 402 before any upstream work).
    const unpaid = (await o.seller.callTool({ name: tool, arguments: args }, undefined, { timeout: TOOL_CALL_TIMEOUT_MS })) as ToolResult;
    const required = paymentRequiredOf(unpaid);
    if (required === null) throw new ClientError('no_tab_offer', `${tool} answered without an x402 PaymentRequired`);
    const { batch } = parsePaymentRequired(Buffer.from(JSON.stringify(required), 'utf8').toString('base64'));
    if (batch === null) throw new ClientError('no_tab_offer', `${tool} offers no ccd-tab/v1 batch-settlement`);
    if (batch.network !== o.network) throw new ClientError('wrong_network', `the offer is on ${batch.network}`);
    if (batch.bureau.index !== o.bureau.index || batch.bureau.subindex !== o.bureau.subindex) throw new ClientError('wrong_bureau', 'the offer names another bureau instance');
    if (new URL(batch.termsUrl).origin !== new URL(o.origin).origin) throw new ClientError('wrong_origin', 'the offer names terms on another origin');
    const opened = await o.client.openTab({
      url,
      sellerToken: batch.sellerToken,
      payTo: batch.payTo,
      limit: o.open.limit,
      cycleMs: o.open.cycleMs,
      maxLanes: o.open.maxLanes,
      maxPricePerCall: o.maxPricePerCall,
    });
    await o.records.set(o.origin, { tabId: opened.tab.tabId, sellerToken: batch.sellerToken });
    o.log?.('info', 'tab opened', { tabId: opened.tab.tabId.toString(), origin: o.origin, limit: opened.limit.toString(), openTx: opened.openTx.txHash });
    return opened.tab;
  }

  /**
   * Settles the tab paid with, then each earlier Defaulted tab (`previous`: the finished cycles).
   * Returns the first settlement made; null when nothing was due. A Defaulted tab its settlement
   * cured, or left with nothing due, is no longer kept; a cured one with no tab paying takes its place.
   */
  async settle(opts: SettleOptions = { through: 'previous' }): Promise<Settlement | null> {
    let first: Settlement | null = null;
    for (const tab of [...(this.#tab === null ? [] : [this.#tab]), ...this.#retired]) {
      // Nothing receipted beyond what was settled: no chain read on every tick while idle.
      if (tab.status().outstanding === 0n) {
        if (tab !== this.#tab) this.#retired = this.#retired.filter((t) => t !== tab);
        continue;
      }
      const s = await tab.settle(opts);
      if (s !== null) this.#o.log?.('info', 'tab settled', { tabId: tab.tabId.toString(), cycle: s.cycle, amount: s.amount.toString(), acked: s.acked, txHash: s.txHash, status: tab.view.status });
      first ??= s;
      if (tab !== this.#tab && tab.view.status !== 'Defaulted') {
        this.#retired = this.#retired.filter((t) => t !== tab);
        if (tab.view.status !== 'Active') continue;
        if (this.#tab === null && this.#pending === null) this.#tab = tab;
        else this.#o.log?.('info', 'an earlier tab is Active again but another one pays; close it with `opentab tab close`', { tabId: tab.tabId.toString() });
      }
    }
    return first;
  }
}
