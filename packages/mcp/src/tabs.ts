/**
 * The proxy's tab with its seller: attached when one is known (a `--tab` id or the record of an
 * earlier run), otherwise opened on the first paid call when the buyer allowed it (`open` terms):
 * the seller's offer is read from that call's unpaid answer, then @opentab/client runs the handshake
 * and the agent-sent sponsored `openTab`, as Scout does. One tab at a time, opened once.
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
  #tab: Tab | null = null;
  #pending: Promise<Tab> | null = null;

  constructor(opts: TabKeeperOptions) {
    this.#o = opts;
  }

  /** The tab held now, if any. */
  held(): Tab | null {
    return this.#tab;
  }

  /** The tab, attached or opened on first use; concurrent first calls share one. */
  ensure(tool: string, args: Record<string, unknown>): Promise<Tab> {
    if (this.#tab !== null) return Promise.resolve(this.#tab);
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

  /** Attaches a known tab without a call (at start, to settle what is due). Null when none is known. */
  async attachKnown(): Promise<Tab | null> {
    if (this.#tab !== null) return this.#tab;
    const id = this.#o.tabId ?? (await this.#o.records.get(this.#o.origin))?.tabId;
    if (id === undefined) return null;
    return this.ensure('', {});
  }

  async #acquire(tool: string, args: Record<string, unknown>): Promise<Tab> {
    const o = this.#o;
    const url = o.origin;
    const known = o.tabId ?? (await o.records.get(o.origin))?.tabId;
    if (known !== undefined) {
      const tab = await o.client.attach(known, { url, maxPricePerCall: o.maxPricePerCall });
      o.log?.('info', 'tab attached', { tabId: known.toString(), origin: o.origin, status: tab.view.status });
      // A closed or defaulted tab pays nothing more: open a new one when allowed (a --tab is kept as given).
      if (tab.view.status === 'Active' || o.tabId !== undefined || o.open === null || tool === '') return tab;
      o.log?.('warn', 'the recorded tab is not Active; opening a new one', { tabId: known.toString(), status: tab.view.status });
    }
    if (o.open === null || tool === '') {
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
    o.log?.('info', 'tab opened', { tabId: opened.tab.tabId.toString(), origin: o.origin, openTx: opened.openTx.txHash });
    return opened.tab;
  }

  /** Settles the held tab (`previous`: the finished cycles). Null when nothing is due or no tab is held. */
  async settle(opts: SettleOptions = { through: 'previous' }): Promise<Settlement | null> {
    const tab = this.#tab;
    // Nothing receipted beyond what was settled: no chain read on every tick while idle.
    if (tab === null || tab.status().outstanding === 0n) return null;
    const s = await tab.settle(opts);
    if (s !== null) this.#o.log?.('info', 'tab settled', { tabId: tab.tabId.toString(), cycle: s.cycle, amount: s.amount.toString(), acked: s.acked, txHash: s.txHash });
    return s;
  }
}
