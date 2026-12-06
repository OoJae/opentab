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
import { randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Logger } from '@opentab/agent-kit';
import {
  CCD_ASSET,
  type ClientChain,
  ClientError,
  cycleAt,
  exactOffer,
  type OpenTabClient,
  PAYMENT_REQUIRED_HEADER,
  PAYMENT_RESPONSE_HEADER,
  PAYMENT_SIGNATURE_HEADER,
  parsePaymentResponse,
  readBody,
  type Tab,
} from '@opentab/client';
import { z } from 'zod';
import { probeMethod, type SellerConfig } from '../config.js';
import { readOffer, type SellerOffer, type TabAccept } from './offers.js';
import type { HeldTab, PaymentMethod } from './policy.js';

/** Largest seller response Scout reads (bytes). */
export const MAX_PAID_RESPONSE_BYTES = 1024 * 1024;

/**
 * A tab call's receipt as the seller sent it in `PAYMENT-RESPONSE`. The buyer client verified it
 * (the seller's signature, the voucher it answers, the response hash) before it answered the call.
 */
export interface PaidReceipt {
  /** The ReceiptV1 bytes (domain tag ‖ body), exactly as signed. */
  readonly receipt: Uint8Array;
  /** The seller's ed25519 signature over {@link receipt}. */
  readonly sig: Uint8Array;
  /** H(VoucherV1) of the voucher the receipt answers (its `commitment_id`). */
  readonly commitmentId: Uint8Array;
}

/** One paid call's outcome. */
export interface PaidResult {
  readonly method: PaymentMethod;
  readonly status: number;
  /** The response bytes, or null when they exceeded {@link MAX_PAID_RESPONSE_BYTES}. */
  readonly body: Uint8Array | null;
  /** microCCD the seller charged for this call (0 when nothing was charged). */
  readonly charged: bigint;
  /** A tab call's receipt; absent for an exact payment and for a call the seller did not receipt. */
  readonly receipt?: PaidReceipt;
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
  /**
   * Settles a cycle of the held tab; null when nothing is due or no tab is held. A seller whose saved
   * tab is being attached again ({@link reattach}) waits for that first.
   */
  settle(seller: SellerConfig, through: 'previous' | 'current'): Promise<SettlementSummary | null>;
  /**
   * Tries again to attach the saved tabs that could not be attached yet (a node or seller error at
   * restore). Called before each run and alongside each settlement check. Never throws.
   */
  reattach(): Promise<void>;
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

  async reattach(): Promise<void> {}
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

/**
 * The tabs Scout holds, kept across restarts in `<dir>/tabs.json` (mode 0600). Every change goes
 * through {@link update}, one at a time: a run's openTab and a settlement check that forgets a
 * Closed tab never overwrite each other's change.
 */
export class TabStateFile {
  readonly #file: string;
  /** The last change queued; the next one starts after it. */
  #queue: Promise<unknown> = Promise.resolve();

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

  /** Replaces the saved tabs (queued behind any change in progress). */
  save(tabs: readonly TabRecord[]): Promise<void> {
    return this.update(() => tabs);
  }

  /** Reads the saved tabs, applies `change` and writes the result, after every change queued before it. */
  update(change: (tabs: TabRecord[]) => readonly TabRecord[]): Promise<void> {
    const next = this.#queue.then(async () => this.#write(change(await this.load())));
    this.#queue = next.catch(() => undefined);
    return next;
  }

  async #write(tabs: readonly TabRecord[]): Promise<void> {
    await mkdir(path.dirname(this.#file), { recursive: true, mode: 0o700 });
    // A temporary name of its own: two writers never rename each other's file.
    const tmp = `${this.#file}.${randomBytes(6).toString('hex')}.tmp`;
    try {
      await writeFile(tmp, `${JSON.stringify({ version: 1, tabs }, null, 2)}\n`, { mode: 0o600 });
      await chmod(tmp, 0o600);
      await rename(tmp, this.#file);
    } catch (e) {
      await unlink(tmp).catch(() => undefined);
      throw e;
    }
  }
}

/** The part of the buyer client {@link ClientPayments} uses. */
export type BuyerClient = Pick<OpenTabClient, 'attach' | 'tabAt' | 'openTab' | 'payExact'>;

/** How a saved tab that could not be attached is tried again. */
export interface AttachRetry {
  /** Attempts per restore or reattach, the first included. Default 3. */
  readonly attempts?: number;
  /** The first wait between attempts, doubling. Default 1 s. */
  readonly baseDelayMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
}

export interface ClientPaymentsOptions {
  /** The buyer client; build it with `fetch: guard.fetch`. */
  readonly client: BuyerClient;
  readonly guard: ExactGuard;
  /** Unguarded fetch for probes. */
  readonly fetch: typeof fetch;
  readonly network: string;
  readonly state: TabStateFile;
  /**
   * Chain reads (with retries): a saved tab is read before it is attached, so a Closed tab is
   * recognised even when its seller no longer serves it. Without it only `attach` reads the tab.
   */
  readonly chain?: Pick<ClientChain, 'tabOf'>;
  readonly retry?: AttachRetry;
  /** The clock (ms since the epoch). Default `Date.now`. */
  readonly now?: () => number;
  /**
   * Runs each wallet transaction outside settlement (an openTab, an exact payment), so the report
   * anchor never takes the same nonce (the settlement gate's `walletUse`). Default: no
   * coordination.
   */
  readonly walletTask?: <T>(task: () => Promise<T>) => Promise<T>;
  /** Where a problem that does not fail the call is logged (a tabs.json write after a settlement). */
  readonly log?: Logger;
}

/** What {@link ClientPayments.restore} found in the state file. */
export interface RestoreSummary {
  /** Tabs attached (Active or Defaulted). */
  readonly attached: number;
  /** Of those, Defaulted tabs (settling cures them). */
  readonly defaulted: number;
  /** Tabs kept in the file that could not be attached yet (a node or seller error); tried again before each run and settlement check. */
  readonly pending: number;
  /** Tabs removed from the file: Closed on chain, unknown, or on another line. */
  readonly dropped: number;
  /**
   * Tabs kept in the file whose seller is no longer configured the same way (not attached; listed by
   * {@link ClientPayments.unmatched}). One the chain shows Closed or unknown is dropped instead.
   */
  readonly unmatched: number;
}

/** When a held tab must next be settled, from its on-chain record. Times are ms since the epoch. */
export interface SettleDeadline {
  readonly sellerId: string;
  readonly tabId: bigint;
  readonly status: 'Active' | 'Defaulted' | 'Closed';
  /** The tab's current cycle. */
  readonly cycle: number;
  /** The cycle its last settlement named, or null before the first. */
  readonly settledThrough: number | null;
  /**
   * A finished cycle holds receipts no settlement has covered yet (true), or none does (false), or
   * Scout cannot tell (null): it attached the tab, after a restart, with receipts outstanding that it
   * cannot date, and the tab's last settlement is older than the previous cycle. Receipts of the
   * current cycle are never due: the contract accepts no report of a cycle before it ends.
   */
  readonly due: boolean | null;
  /** The oldest finished cycle known to hold unsettled receipts, or null. */
  readonly dueCycle: number | null;
  /** The end of the grace period in which the next settlement (of `dueCycle` when due) is on time. */
  readonly onTimeUntil: number;
  /** From when the seller may report that cycle unpaid (grace and settle window over). */
  readonly reportableFrom: number;
}

/** A saved tab that could not be attached yet. */
interface PendingTab {
  readonly rec: TabRecord;
  readonly seller: SellerConfig;
  readonly failures: number;
  readonly error: string;
}

/**
 * The answers that say a saved tab is gone for good: no such tab, or a tab of another line. Only
 * when the client read them from the chain itself (a `ClientError` without an HTTP status): the
 * same codes from the seller (a 404 from `GET /tab/:id`) may be wrong, behind or hostile, and
 * forgetting an open tab on them would leave its debt unsettled.
 */
const GONE_CODES = new Set(['unknown_tab', 'wrong_line']);

/** Whether `e` is the client's own chain reading that the tab is gone (see {@link GONE_CODES}). */
function chainSaysGone(e: unknown): boolean {
  return e instanceof ClientError && e.status === null && GONE_CODES.has(e.code);
}

/** Whether a saved record is a tab with this configured seller (same id, origin and token). */
function recordMatches(rec: TabRecord, seller: SellerConfig): boolean {
  return rec.sellerId === seller.id && rec.origin === seller.origin && rec.sellerToken === seller.token.toString();
}

function errorName(e: unknown): string {
  const code = (e as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(code) ? code : e instanceof Error ? e.name : 'Error';
}

// Not unref'd: in the CLI nothing else may keep the process alive while restore() waits to retry.
const defaultSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** {@link PaymentsPort} over @opentab/client. */
export class ClientPayments implements PaymentsPort {
  readonly #o: ClientPaymentsOptions;
  readonly #now: () => number;
  readonly #held = new Map<string, HeldTab>();
  /** The origin of each held tab's seller. */
  readonly #origins = new Map<string, string>();
  readonly #pending = new Map<string, PendingTab>();
  readonly #settling = new Set<string>();
  /**
   * Per seller: a lower bound on the voucher time (ms) of the oldest tab call no settlement has
   * covered yet, or `unknown` when Scout attached the tab with receipts outstanding that it cannot
   * date (after a restart). No entry: nothing is outstanding from Scout's own calls.
   */
  readonly #unsettledSince = new Map<string, bigint | 'unknown'>();
  /** Saved tabs whose seller is no longer configured the same way. */
  #unmatched: { readonly sellerId: string; readonly tabId: bigint }[] = [];
  /** A reattach in progress: a run and a settlement check that both ask share it. */
  #reattaching: Promise<void> | null = null;

  constructor(opts: ClientPaymentsOptions) {
    this.#o = opts;
    this.#now = opts.now ?? Date.now;
  }

  #nowAt(): bigint {
    return BigInt(Math.floor(this.#now()));
  }

  /**
   * Re-attaches the tabs saved in the state file to their sellers (after a restart). A record is
   * removed from the file only on a definite answer: the tab is Closed, does not exist, or belongs
   * to another line. A tab that could not be read or resynced (a node or seller error) stays in the
   * file and is tried again before each run and settlement check ({@link reattach}); a Defaulted
   * tab is attached so that settling it cures it; a tab whose seller is no longer configured the
   * same way stays in the file, unattached, and is listed by {@link unmatched}, unless the chain
   * shows it Closed or unknown.
   */
  async restore(sellers: readonly SellerConfig[]): Promise<RestoreSummary> {
    const records = await this.#o.state.load();
    const gone: TabRecord[] = [];
    const unmatched: { sellerId: string; tabId: bigint }[] = [];
    await Promise.all(
      records.map(async (rec) => {
        const seller = sellers.find((s) => recordMatches(rec, s));
        if (seller === undefined) {
          if ((await this.#closedOnChain(rec)) === true) gone.push(rec);
          else unmatched.push({ sellerId: rec.sellerId, tabId: BigInt(rec.tabId) });
          return;
        }
        if ((await this.#attachRecord(rec, seller)) === 'gone') gone.push(rec);
      }),
    );
    this.#unmatched = unmatched;
    if (gone.length > 0) await this.#forget(gone);
    const defaulted = [...this.#held.values()].filter((h) => h.defaulted === true).length;
    return { attached: this.#held.size, defaulted, pending: this.#pending.size, dropped: gone.length, unmatched: unmatched.length };
  }

  /** Whether the chain shows a saved tab Closed or unknown; null when it cannot be read (or no chain is wired). */
  async #closedOnChain(rec: TabRecord): Promise<boolean | null> {
    if (this.#o.chain === undefined) return null;
    try {
      const view = await this.#o.chain.tabOf(BigInt(rec.tabId));
      return view === null || view.status === 'Closed';
    } catch {
      return null;
    }
  }

  reattach(): Promise<void> {
    if (this.#pending.size === 0) return Promise.resolve();
    this.#reattaching ??= this.#reattachPending().finally(() => {
      this.#reattaching = null;
    });
    return this.#reattaching;
  }

  async #reattachPending(): Promise<void> {
    const gone: TabRecord[] = [];
    await Promise.all(
      [...this.#pending.values()].map(async (p) => {
        if ((await this.#attachRecord(p.rec, p.seller)) === 'gone') gone.push(p.rec);
      }),
    );
    // A record that cannot be removed now is found gone again on the next restore.
    if (gone.length > 0) await this.#forget(gone).catch(() => undefined);
  }

  /** The saved tabs not attached yet, for `/healthz`. */
  pending(): { readonly sellerId: string; readonly tabId: bigint; readonly failures: number; readonly error: string }[] {
    return [...this.#pending.values()].map((p) => ({ sellerId: p.seller.id, tabId: BigInt(p.rec.tabId), failures: p.failures, error: p.error }));
  }

  /** The saved tabs whose seller is no longer configured the same way (never attached, settled or forgotten), for `/healthz`. */
  unmatched(): { readonly sellerId: string; readonly tabId: bigint }[] {
    return [...this.#unmatched];
  }

  /** Attaches one saved tab, with retries; `gone` when the chain says it is gone for good. */
  async #attachRecord(rec: TabRecord, seller: SellerConfig): Promise<'attached' | 'gone' | 'pending'> {
    const attempts = Math.max(1, this.#o.retry?.attempts ?? 3);
    const base = this.#o.retry?.baseDelayMs ?? 1_000;
    const sleep = this.#o.retry?.sleep ?? defaultSleep;
    const tabId = BigInt(rec.tabId);
    const maxPricePerCall = BigInt(rec.maxPricePerCall);
    let last: unknown;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        if (this.#o.chain !== undefined) {
          const view = await this.#o.chain.tabOf(tabId);
          if (view === null || view.status === 'Closed') return this.#gone(seller);
        }
        const tab = await this.#o.client.attach(tabId, { url: seller.origin, maxPricePerCall });
        if (tab.view.status === 'Closed') return this.#gone(seller);
        this.#hold(seller, heldOf(tab, maxPricePerCall));
        this.#resynced(seller.id, tab);
        this.#pending.delete(seller.id);
        return 'attached';
      } catch (e) {
        if (chainSaysGone(e)) return this.#gone(seller);
        last = e;
      }
      if (attempt < attempts) await sleep(base * 2 ** (attempt - 1));
    }
    const prior = this.#pending.get(seller.id);
    this.#pending.set(seller.id, { rec, seller, failures: (prior?.failures ?? 0) + attempts, error: errorName(last) });
    return 'pending';
  }

  #gone(seller: SellerConfig): 'gone' {
    this.#pending.delete(seller.id);
    this.#held.delete(seller.id);
    this.#origins.delete(seller.id);
    this.#unsettledSince.delete(seller.id);
    return 'gone';
  }

  /** Removes these records (and only these) from the state file. */
  async #forget(records: readonly TabRecord[]): Promise<void> {
    const key = (r: TabRecord): string => `${r.sellerId} ${r.tabId}`;
    const drop = new Set(records.map(key));
    await this.#o.state.update((all) => all.filter((r) => !drop.has(key(r))));
  }

  /**
   * After the tab was attached anew (lanes resynced from the seller's snapshot, which carries no
   * cycle boundaries): receipts outstanding from a finished cycle, or of unknown age, cannot be
   * dated any more.
   */
  #resynced(sellerId: string, tab: Tab): void {
    if (tab.status().outstanding === 0n) {
      this.#unsettledSince.delete(sellerId);
      return;
    }
    const since = this.#unsettledSince.get(sellerId);
    if (since === undefined || since === 'unknown' || cycleAt(tab.view, since) < cycleAt(tab.view, this.#nowAt())) this.#unsettledSince.set(sellerId, 'unknown');
  }

  /** After a settlement that covered every receipt of the cycles up to `coveredThrough`. */
  #covered(sellerId: string, tab: Tab, coveredThrough: number): void {
    if (tab.status().outstanding === 0n) {
      this.#unsettledSince.delete(sellerId);
      return;
    }
    const since = this.#unsettledSince.get(sellerId);
    if (since === undefined || since === 'unknown') return;
    const next = tab.view.openedAt + BigInt(coveredThrough + 1) * tab.view.cycleMs;
    if (since < next) this.#unsettledSince.set(sellerId, next);
  }

  /**
   * The next settlement deadline of every attached tab. A tab is due when a finished cycle holds
   * receipts no settlement has covered: from the time of Scout's oldest unsettled call, or a lane
   * whose last receipt answers a voucher of a finished cycle and is above what the chain recorded.
   * Receipts of the current cycle are not due before it ends, however old the last settlement is.
   */
  deadlines(nowMs: number): SettleDeadline[] {
    const out: SettleDeadline[] = [];
    const now = BigInt(Math.floor(nowMs));
    for (const [sellerId, held] of this.#held) {
      const origin = this.#originOf(sellerId);
      const tab = origin === undefined ? undefined : this.#o.client.tabAt(origin);
      if (tab === undefined || tab.tabId !== held.tabId) continue;
      const v = tab.view;
      const cycle = cycleAt(v, now);
      let dueCycle: number | null = null;
      let unknown = false;
      if (cycle >= 1 && tab.status().outstanding > 0n) {
        const since = this.#unsettledSince.get(sellerId);
        if (since === 'unknown') unknown = v.lastSettledCycle === null || v.lastSettledCycle < cycle - 1;
        else if (since !== undefined && cycleAt(v, since) < cycle) dueCycle = cycleAt(v, since);
        for (let lane = 0; lane < v.maxLanes; lane++) {
          const head = tab.laneHead(lane);
          if (head.voucherIssuedAt === null || head.cumulative <= (v.lanes[lane]?.chargedCumulative ?? 0n)) continue;
          const c = cycleAt(v, head.voucherIssuedAt);
          if (c < cycle && (dueCycle === null || c < dueCycle)) dueCycle = c;
        }
      }
      // The cycle whose end the deadline counts from: the due one; when Scout cannot tell, the
      // previous one (as if it were due); otherwise the current one, the next to settle.
      const endCycle = dueCycle ?? (unknown ? cycle - 1 : cycle);
      const end = v.openedAt + BigInt(endCycle + 1) * v.cycleMs;
      out.push({
        sellerId,
        tabId: held.tabId,
        status: v.status,
        cycle,
        settledThrough: v.lastSettledCycle,
        due: dueCycle !== null ? true : unknown ? null : false,
        dueCycle,
        onTimeUntil: Number(end + v.graceMs),
        reportableFrom: Number(end + v.graceMs + v.settleWindowMs),
      });
    }
    return out;
  }

  #originOf(sellerId: string): string | undefined {
    return this.#origins.get(sellerId);
  }

  #hold(seller: SellerConfig, held: HeldTab): void {
    this.#held.set(seller.id, held);
    this.#origins.set(seller.id, seller.origin);
  }

  /**
   * Follows the tab's on-chain status after a settlement or re-attach: Closed drops it, Defaulted
   * marks it. A Closed tab's record that cannot be removed from the file now is logged (the next
   * restore finds it Closed again); the caller's outcome stands.
   */
  async #follow(seller: SellerConfig, tab: Tab, maxPricePerCall: bigint): Promise<void> {
    if (tab.view.status === 'Closed') {
      this.#gone(seller);
      try {
        await this.#forget([{ sellerId: seller.id, origin: seller.origin, sellerToken: seller.token.toString(), tabId: tab.tabId.toString(), maxPricePerCall: maxPricePerCall.toString() }]);
      } catch (e) {
        this.#o.log?.('error', 'closed tab not removed from tabs.json', { seller: seller.id, tabId: tab.tabId, error: errorName(e) });
      }
      return;
    }
    this.#hold(seller, heldOf(tab, maxPricePerCall));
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
    // A saved tab with this seller that could not be attached yet may still owe: opening another
    // would replace its record, and nothing would settle it.
    const pending = this.#pending.get(seller.id);
    if (pending !== undefined) throw new PaymentError('tab_pending', `tab ${pending.rec.tabId} with ${seller.id} is saved but not attached yet (${pending.error})`);
    // `terms.limit` is a maximum: the client opens at the room the line leaves for this seller (a
    // seller with the same owner shares it) and refuses `no_room` under room for one call.
    const walletTask = this.#o.walletTask ?? (<T>(task: () => Promise<T>) => task());
    let opened: Awaited<ReturnType<BuyerClient['openTab']>>;
    try {
      opened = await walletTask(() =>
        this.#o.client.openTab({
          url: seller.origin,
          sellerToken: accept.sellerToken,
          limit: terms.limit,
          cycleMs: terms.cycleMs,
          maxLanes: terms.lanes,
          maxPricePerCall: accept.maxPricePerCall,
          payTo: accept.payTo,
        }),
      );
    } catch (e) {
      await this.#keepOpened(seller, accept, e);
      throw e;
    }
    const held: HeldTab = { tabId: opened.tab.tabId, maxPricePerCall: accept.maxPricePerCall, limit: opened.limit, outstanding: 0n };
    this.#hold(seller, held);
    this.#unsettledSince.delete(seller.id);
    // Replaces this seller's earlier record (its tab is gone); a record saved under another origin
    // or token for the same id stays, unattached, in case that tab still owes.
    const record: TabRecord = { sellerId: seller.id, origin: seller.origin, sellerToken: seller.token.toString(), tabId: held.tabId.toString(), maxPricePerCall: held.maxPricePerCall.toString() };
    await this.#o.state.update((all) => [...all.filter((r) => !recordMatches(r, seller)), record]);
    return { tabId: held.tabId, txHash: opened.openTx.txHash, limit: opened.limit };
  }

  /**
   * After an openTab that failed once its tab was open on chain (the client's error names it,
   * `details.tabId`; COR-15): records the tab and attaches it, so the next choice pays with it and
   * the settlement loop settles it, instead of another tab being opened. The error is still the
   * caller's.
   */
  async #keepOpened(seller: SellerConfig, accept: TabAccept, e: unknown): Promise<void> {
    if (!(e instanceof ClientError)) return;
    const tabId = e.details['tabId'];
    if (typeof tabId !== 'string' || !/^(0|[1-9][0-9]{0,19})$/.test(tabId)) return;
    const record: TabRecord = { sellerId: seller.id, origin: seller.origin, sellerToken: seller.token.toString(), tabId, maxPricePerCall: accept.maxPricePerCall.toString() };
    try {
      await this.#o.state.update((all) => [...all.filter((r) => !recordMatches(r, seller)), record]);
      await this.#attachRecord(record, seller);
      this.#o.log?.('warn', 'the openTab failed after its tab opened; the tab is saved and attached', { seller: seller.id, tabId, error: errorName(e) });
    } catch (err) {
      this.#o.log?.('error', 'a tab opened by a failed openTab could not be saved', { seller: seller.id, tabId, error: errorName(err) });
    }
  }

  async pay(seller: SellerConfig, method: PaymentMethod, pathAndQuery: string, json?: string): Promise<PaidResult> {
    const url = new URL(pathAndQuery, seller.origin);
    if (url.origin !== seller.origin) throw new PaymentError('wrong_origin', 'the path leaves the seller origin');
    const init = paidInit(json);
    if (method === 'tab') {
      const tab = this.#o.client.tabAt(seller.origin);
      if (tab === undefined || !this.#held.has(seller.id)) throw new PaymentError('no_tab', `no tab is held with ${seller.id}`);
      // The call's voucher is dated at or after this: its cycle is at least this time's.
      const startedAt = this.#nowAt();
      const res = await tab.fetch(url, init);
      if (!this.#unsettledSince.has(seller.id) && tab.status().outstanding > 0n) this.#unsettledSince.set(seller.id, startedAt);
      const header = res.headers.get(PAYMENT_RESPONSE_HEADER);
      let charged = 0n;
      let receipt: PaidReceipt | undefined;
      if (header !== null) {
        try {
          const pr = parsePaymentResponse(header);
          charged = pr.charged;
          receipt = { receipt: pr.receipt, sig: pr.sig, commitmentId: pr.commitmentId };
        } catch (e) {
          if (!(e instanceof ClientError)) throw e;
        }
      }
      const body = await readBody(res, MAX_PAID_RESPONSE_BYTES);
      return { method, status: res.status, body, charged, ...(receipt === undefined ? {} : { receipt }) };
    }
    const walletTask = this.#o.walletTask ?? (<T>(task: () => Promise<T>) => task());
    const { response, payment } = await walletTask(() => this.#o.client.payExact(url, init));
    const charged = payment !== null && payment.settlement?.success === true ? BigInt(payment.requirements.amount) : 0n;
    return { method, status: response.status, body: await readBody(response, MAX_PAID_RESPONSE_BYTES), charged };
  }

  async reprice(seller: SellerConfig, maxPricePerCall: bigint): Promise<HeldTab> {
    const held = this.#held.get(seller.id);
    if (held === undefined) throw new PaymentError('no_tab', `no tab is held with ${seller.id}`);
    const tab = await this.#o.client.attach(held.tabId, { url: seller.origin, maxPricePerCall });
    this.#resynced(seller.id, tab);
    if (tab.view.status !== 'Active') {
      // Closed: forgotten. Defaulted: kept (at its old price) so the settlement check cures it.
      await this.#follow(seller, tab, held.maxPricePerCall);
      throw new PaymentError('tab_not_active', `tab ${held.tabId} is ${tab.view.status}`);
    }
    const next = heldOf(tab, maxPricePerCall);
    this.#hold(seller, next);
    await this.#o.state.update((records) =>
      records.map((r) => (r.sellerId === seller.id && r.tabId === held.tabId.toString() ? { ...r, maxPricePerCall: maxPricePerCall.toString() } : r)),
    );
    return next;
  }

  /**
   * Settles the held tab, Active or Defaulted. A Defaulted tab takes no new calls, so it is settled
   * through the current cycle (everything receipted), which cures it once the settled total covers
   * what was reported. A seller whose saved tab is being attached again waits for that (the caller's
   * deadline bounds the wait). Throws `tab_pending` while the seller's saved tab is not attached,
   * and `settle_in_flight` while an earlier settlement with the seller still runs (one that passed
   * the caller's deadline), so settlements never queue up behind a stalled seller.
   */
  async settle(seller: SellerConfig, through: 'previous' | 'current'): Promise<SettlementSummary | null> {
    if (this.#settling.has(seller.id)) throw new PaymentError('settle_in_flight', `an earlier settlement with ${seller.id} has not finished`);
    this.#settling.add(seller.id);
    try {
      if (this.#pending.has(seller.id) && this.#reattaching !== null) await this.#reattaching;
      const pending = this.#pending.get(seller.id);
      if (pending !== undefined) throw new PaymentError('tab_pending', `tab ${pending.rec.tabId} with ${seller.id} is saved but not attached yet (${pending.error})`);
      const held = this.#held.get(seller.id);
      const tab = this.#o.client.tabAt(seller.origin);
      if (held === undefined || tab === undefined || tab.tabId !== held.tabId) return null;
      const effective = tab.view.status === 'Defaulted' ? 'current' : through;
      // The cycle when the settlement starts: it covers at least everything up to this one
      // (`current`) or the one before (`previous`).
      const cycle = cycleAt(tab.view, this.#nowAt());
      const s = await tab.settle({ through: effective });
      this.#covered(seller.id, tab, effective === 'current' ? cycle : cycle - 1);
      await this.#follow(seller, tab, held.maxPricePerCall);
      if (s === null) return null;
      return { sellerId: seller.id, tabId: held.tabId, cycle: s.cycle, amount: s.amount, acked: s.acked, txHash: s.txHash };
    } finally {
      this.#settling.delete(seller.id);
    }
  }
}

/** The held-tab record of an attached tab. */
function heldOf(tab: Tab, maxPricePerCall: bigint): HeldTab {
  return {
    tabId: tab.tabId,
    maxPricePerCall,
    limit: tab.view.limit,
    outstanding: tab.status().outstanding,
    ...(tab.view.status === 'Defaulted' ? { defaulted: true as const } : {}),
  };
}
