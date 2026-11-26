/**
 * Where money moves. {@link PaymentsPort} is the only way Scout pays; {@link ClientPayments}
 * implements it with @opentab/client (vouchers on a tab, or one x402 `exact` CCD transfer), whose
 * signatures all come from keyd and the wallet signer. Nothing here decides whether to pay: callers
 * pass decisions that {@link decidePayment} accepted and calls the {@link SpendLedger} reserved.
 *
 * {@link ExactGuard} closes the gap between vetting and paying: an exact payment is only ever made
 * for a 402 whose CCD accepts all pay the vetted registry wallet within the cap. A seller that
 * changes its `payTo` or price after vetting gets a local `409 offer_changed` instead of a payment.
 */
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  CCD_ASSET,
  ClientError,
  exactOffer,
  type OpenTabClient,
  PAYMENT_REQUIRED_HEADER,
  PAYMENT_RESPONSE_HEADER,
  PAYMENT_SIGNATURE_HEADER,
  parsePaymentResponse,
  readBody,
} from '@opentab/client';
import { z } from 'zod';
import { probeMethod, type SellerConfig } from '../config.js';
import { readOffer, type SellerOffer, type TabAccept } from './offers.js';
import type { HeldTab, PaymentMethod } from './policy.js';

/** Largest seller response Scout reads (bytes). */
export const MAX_PAID_RESPONSE_BYTES = 1024 * 1024;

/** One paid call's outcome. */
export interface PaidResult {
  readonly method: PaymentMethod;
  readonly status: number;
  /** The response bytes, or null when they exceeded {@link MAX_PAID_RESPONSE_BYTES}. */
  readonly body: Uint8Array | null;
  /** microCCD the seller charged for this call (0 when nothing was charged). */
  readonly charged: bigint;
}

/** One settled tab cycle. */
export interface SettlementSummary {
  readonly sellerId: string;
  readonly tabId: bigint;
  readonly cycle: number;
  /** microCCD forwarded to the seller's wallet. */
  readonly amount: bigint;
  readonly acked: boolean;
  readonly txHash: string;
}

/** The terms Scout proposes for a new tab. */
export interface TabTerms {
  /** The most the tab may hold; it opens at the room the line leaves for the seller when that is less. */
  readonly limit: bigint;
  readonly cycleMs: bigint;
  readonly lanes: number;
}

export interface PaymentsPort {
  /** Requests the seller's priced probe path unpaid and reads its 402 accepts. */
  probe(seller: SellerConfig): Promise<SellerOffer>;
  /** The tab Scout holds with the seller, if any, with its actual limit and what is outstanding on it now. */
  held(seller: SellerConfig): HeldTab | null;
  /** Pins what an exact payment to this seller may look like (the vetted wallet and the cap). */
  pinExact(seller: SellerConfig, pin: { readonly payTo: string; readonly maxAmount: bigint }): void;
  /**
   * Handshake and agent-sent `openTab`; one chain transaction. `limit` is the limit the tab opened
   * with: at most `terms.limit`, less when the line has less room for this seller.
   */
  openTab(seller: SellerConfig, accept: TabAccept, terms: TabTerms): Promise<OpenedTabSummary>;
  /** One paid call of `pathAndQuery` on the seller's origin: a GET, or a POST of `json` when given. */
  pay(seller: SellerConfig, method: PaymentMethod, pathAndQuery: string, json?: string): Promise<PaidResult>;
  /** Settles a cycle of the held tab; null when nothing is due or no tab is held. */
  settle(seller: SellerConfig, through: 'previous' | 'current'): Promise<SettlementSummary | null>;
  /**
   * Re-attaches the held tab at another per-call maximum (each voucher's `max_price`), after the
   * seller changed its prices; lanes resync from the seller's signed snapshot, as after a restart.
   */
  reprice(seller: SellerConfig, maxPricePerCall: bigint): Promise<HeldTab>;
}

/** A tab {@link PaymentsPort.openTab} opened. */
export interface OpenedTabSummary {
  readonly tabId: bigint;
  readonly txHash: string;
  /** microCCD: the tab's actual limit. */
  readonly limit: bigint;
}

/** Thrown for a payment Scout itself refuses to attempt. */
export class PaymentError extends Error {
  override readonly name = 'PaymentError';
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/**
 * A fetch wrapper for the buyer client: an unpaid request answered 402 is passed on only when every
 * CCD exact accept pays the pinned wallet within the pinned cap. Paid requests (tab vouchers carry
 * `PAYMENT-SIGNATURE`) and other answers pass through untouched.
 */
export class ExactGuard {
  readonly #inner: typeof fetch;
  readonly #network: string;
  readonly #pins = new Map<string, { readonly payTo: string; readonly maxAmount: bigint }>();

  constructor(inner: typeof fetch, network: string) {
    this.#inner = inner;
    this.#network = network;
  }

  pin(origin: string, pin: { readonly payTo: string; readonly maxAmount: bigint }): void {
    this.#pins.set(new URL(origin).origin, pin);
  }

  readonly fetch: typeof fetch = async (input, init) => {
    const req = new Request(input, init);
    const res = await this.#inner(req);
    if (res.status !== 402 || req.headers.has(PAYMENT_SIGNATURE_HEADER)) return res;
    const header = res.headers.get(PAYMENT_REQUIRED_HEADER);
    const problem = this.#problem(new URL(req.url).origin, header);
    if (problem === null) return res;
    await res.body?.cancel().catch(() => undefined);
    return new Response(JSON.stringify({ error: 'offer_changed', message: problem }), { status: 409, headers: { 'content-type': 'application/json' } });
  };

  #problem(origin: string, header: string | null): string | null {
    const pin = this.#pins.get(origin);
    if (pin === undefined) return 'no exact payment is pinned for this seller';
    if (header === null) return 'the 402 carries no PAYMENT-REQUIRED';
    let offer;
    try {
      offer = exactOffer(header, this.#network);
    } catch {
      return 'the 402 is malformed';
    }
    for (const a of offer?.accepts ?? []) {
      if (a.asset !== CCD_ASSET) continue;
      if (a.payTo !== pin.payTo) return 'the exact accept pays another account than the vetted registry wallet';
      if (!/^(0|[1-9][0-9]{0,19})$/.test(a.amount) || BigInt(a.amount) > pin.maxAmount) return 'the exact accept is over the pinned cap';
    }
    return null;
  }
}

/** The request of a paid call: a GET, or a POST of a JSON body. */
function paidInit(json: string | undefined): RequestInit {
  if (json === undefined) return { headers: { accept: 'application/json' } };
  return { method: 'POST', headers: { accept: 'application/json', 'content-type': 'application/json' }, body: json };
}

/**
 * Requests the seller's priced probe path without payment and reads both accepts of its 402. A POST
 * probe (Notary's lint) sends an empty JSON object: tab-gate answers 402 before it reads a body.
 */
export async function probeSeller(fetchFn: typeof fetch, seller: SellerConfig, network: string): Promise<SellerOffer> {
  const init = probeMethod(seller) === 'POST' ? paidInit('{}') : paidInit(undefined);
  const res = await fetchFn(new URL(seller.probePath, seller.origin), { ...init, redirect: 'manual' });
  await res.body?.cancel().catch(() => undefined);
  return readOffer(seller.id, res.status, res.headers.get(PAYMENT_REQUIRED_HEADER), network);
}

/** Payments for a dry run: sellers are probed, but nothing is opened, paid or settled. */
export class ProbeOnlyPayments implements PaymentsPort {
  readonly #fetch: typeof fetch;
  readonly #network: string;

  constructor(fetchFn: typeof fetch, network: string) {
    this.#fetch = fetchFn;
    this.#network = network;
  }

  probe(seller: SellerConfig): Promise<SellerOffer> {
    return probeSeller(this.#fetch, seller, this.#network);
  }

  held(): HeldTab | null {
    return null;
  }

  pinExact(): void {}

  openTab(): Promise<never> {
    return Promise.reject(new PaymentError('dry_run', 'a dry run opens no tab'));
  }

  pay(): Promise<never> {
    return Promise.reject(new PaymentError('dry_run', 'a dry run pays nothing'));
  }

  settle(): Promise<null> {
    return Promise.resolve(null);
  }

  reprice(): Promise<never> {
    return Promise.reject(new PaymentError('dry_run', 'a dry run holds no tab'));
  }
}

const TabRecordSchema = z.strictObject({
  sellerId: z.string().max(32),
  origin: z.string().max(2048),
  sellerToken: z.string().regex(/^(0|[1-9][0-9]{0,19})$/),
  tabId: z.string().regex(/^(0|[1-9][0-9]{0,19})$/),
  maxPricePerCall: z.string().regex(/^(0|[1-9][0-9]{0,19})$/),
});
const TabStateSchema = z.strictObject({ version: z.literal(1), tabs: z.array(TabRecordSchema).max(64) });
type TabRecord = z.infer<typeof TabRecordSchema>;

/** The tabs Scout holds, kept across restarts in `<dir>/tabs.json` (mode 0600). */
export class TabStateFile {
  readonly #file: string;

  constructor(dir: string) {
    this.#file = path.join(dir, 'tabs.json');
  }

  /** The saved tabs; empty when the file does not exist. @throws on a corrupt file (fail closed). */
  async load(): Promise<TabRecord[]> {
    let text: string;
    try {
      text = await readFile(this.#file, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw e;
    }
    const parsed = TabStateSchema.safeParse(JSON.parse(text));
    if (!parsed.success) throw new Error(`${this.#file} is corrupt; fix or remove it`);
    return parsed.data.tabs;
  }

  async save(tabs: readonly TabRecord[]): Promise<void> {
    await mkdir(path.dirname(this.#file), { recursive: true, mode: 0o700 });
    const tmp = `${this.#file}.tmp`;
    await writeFile(tmp, `${JSON.stringify({ version: 1, tabs }, null, 2)}\n`, { mode: 0o600 });
    await chmod(tmp, 0o600);
    await rename(tmp, this.#file);
  }
}

export interface ClientPaymentsOptions {
  /** The buyer client; build it with `fetch: guard.fetch`. */
  readonly client: OpenTabClient;
  readonly guard: ExactGuard;
  /** Unguarded fetch for probes. */
  readonly fetch: typeof fetch;
  readonly network: string;
  readonly state: TabStateFile;
}

/** {@link PaymentsPort} over @opentab/client. */
export class ClientPayments implements PaymentsPort {
  readonly #o: ClientPaymentsOptions;
  readonly #held = new Map<string, HeldTab>();

  constructor(opts: ClientPaymentsOptions) {
    this.#o = opts;
  }

  /**
   * Re-attaches the tabs saved in the state file to their sellers (after a restart). A tab that is
   * no longer Active, or whose seller is no longer configured the same way, is dropped.
   */
  async restore(sellers: readonly SellerConfig[]): Promise<{ readonly attached: number; readonly dropped: number }> {
    const keep: TabRecord[] = [];
    let dropped = 0;
    for (const rec of await this.#o.state.load()) {
      const seller = sellers.find((s) => s.id === rec.sellerId && s.origin === rec.origin && s.token.toString() === rec.sellerToken);
      if (seller === undefined) {
        dropped++;
        continue;
      }
      const maxPricePerCall = BigInt(rec.maxPricePerCall);
      try {
        const tab = await this.#o.client.attach(BigInt(rec.tabId), { url: seller.origin, maxPricePerCall });
        if (tab.view.status !== 'Active') {
          dropped++;
          continue;
        }
        this.#held.set(seller.id, { tabId: tab.tabId, maxPricePerCall, limit: tab.view.limit, outstanding: tab.status().outstanding });
        keep.push(rec);
      } catch {
        dropped++;
      }
    }
    await this.#o.state.save(keep);
    return { attached: keep.length, dropped };
  }

  probe(seller: SellerConfig): Promise<SellerOffer> {
    return probeSeller(this.#o.fetch, seller, this.#o.network);
  }

  held(seller: SellerConfig): HeldTab | null {
    const held = this.#held.get(seller.id);
    if (held === undefined) return null;
    const tab = this.#o.client.tabAt(seller.origin);
    if (tab === undefined || tab.tabId !== held.tabId) return held;
    const status = tab.status();
    return { ...held, limit: status.limit, outstanding: status.outstanding };
  }

  pinExact(seller: SellerConfig, pin: { readonly payTo: string; readonly maxAmount: bigint }): void {
    this.#o.guard.pin(seller.origin, pin);
  }

  async openTab(seller: SellerConfig, accept: TabAccept, terms: TabTerms): Promise<OpenedTabSummary> {
    // `terms.limit` is a maximum: the client opens at the room the line leaves for this seller (a
    // seller with the same owner shares it) and refuses `no_room` under room for one call.
    const opened = await this.#o.client.openTab({
      url: seller.origin,
      sellerToken: accept.sellerToken,
      limit: terms.limit,
      cycleMs: terms.cycleMs,
      maxLanes: terms.lanes,
      maxPricePerCall: accept.maxPricePerCall,
      payTo: accept.payTo,
    });
    const held: HeldTab = { tabId: opened.tab.tabId, maxPricePerCall: accept.maxPricePerCall, limit: opened.limit, outstanding: 0n };
    this.#held.set(seller.id, held);
    const others = (await this.#o.state.load()).filter((r) => r.sellerId !== seller.id);
    await this.#o.state.save([
      ...others,
      { sellerId: seller.id, origin: seller.origin, sellerToken: seller.token.toString(), tabId: held.tabId.toString(), maxPricePerCall: held.maxPricePerCall.toString() },
    ]);
    return { tabId: held.tabId, txHash: opened.openTx.txHash, limit: opened.limit };
  }

  async pay(seller: SellerConfig, method: PaymentMethod, pathAndQuery: string, json?: string): Promise<PaidResult> {
    const url = new URL(pathAndQuery, seller.origin);
    if (url.origin !== seller.origin) throw new PaymentError('wrong_origin', 'the path leaves the seller origin');
    const init = paidInit(json);
    if (method === 'tab') {
      const tab = this.#o.client.tabAt(seller.origin);
      if (tab === undefined || !this.#held.has(seller.id)) throw new PaymentError('no_tab', `no tab is held with ${seller.id}`);
      const res = await tab.fetch(url, init);
      const header = res.headers.get(PAYMENT_RESPONSE_HEADER);
      let charged = 0n;
      if (header !== null) {
        try {
          charged = parsePaymentResponse(header).charged;
        } catch (e) {
          if (!(e instanceof ClientError)) throw e;
        }
      }
      return { method, status: res.status, body: await readBody(res, MAX_PAID_RESPONSE_BYTES), charged };
    }
    const { response, payment } = await this.#o.client.payExact(url, init);
    const charged = payment !== null && payment.settlement?.success === true ? BigInt(payment.requirements.amount) : 0n;
    return { method, status: response.status, body: await readBody(response, MAX_PAID_RESPONSE_BYTES), charged };
  }

  async reprice(seller: SellerConfig, maxPricePerCall: bigint): Promise<HeldTab> {
    const held = this.#held.get(seller.id);
    if (held === undefined) throw new PaymentError('no_tab', `no tab is held with ${seller.id}`);
    const tab = await this.#o.client.attach(held.tabId, { url: seller.origin, maxPricePerCall });
    if (tab.view.status !== 'Active') {
      this.#held.delete(seller.id);
      throw new PaymentError('tab_not_active', `tab ${held.tabId} is ${tab.view.status}`);
    }
    const next: HeldTab = { tabId: held.tabId, maxPricePerCall, limit: tab.view.limit, outstanding: tab.status().outstanding };
    this.#held.set(seller.id, next);
    const records = await this.#o.state.load();
    await this.#o.state.save(
      records.map((r) => (r.sellerId === seller.id && r.tabId === held.tabId.toString() ? { ...r, maxPricePerCall: maxPricePerCall.toString() } : r)),
    );
    return next;
  }

  async settle(seller: SellerConfig, through: 'previous' | 'current'): Promise<SettlementSummary | null> {
    const held = this.#held.get(seller.id);
    const tab = this.#o.client.tabAt(seller.origin);
    if (held === undefined || tab === undefined) return null;
    const s = await tab.settle({ through });
    if (s === null) return null;
    return { sellerId: seller.id, tabId: held.tabId, cycle: s.cycle, amount: s.amount, acked: s.acked, txHash: s.txHash };
  }
}
