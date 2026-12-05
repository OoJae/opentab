/**
 * The proxy's tabs with its seller. Every tab the proxy opens or attaches is recorded (`--state`,
 * {@link FileTabRecords}) under the seller's origin, the buyer agent and its credit line, and kept
 * there until the tab is Closed: a record names the proxy process that holds the tab while it runs.
 * At start, and again on every settlement tick and before a paid call opens a tab, the proxy claims
 * every record of its key that no running proxy holds and that may still owe (all but the idle
 * ones), attaches those tabs and settles their finished cycles. So a tab opened by one session (two
 * MCP hosts at once, say) is settled by the next session to run, and two running proxies never pay
 * on one tab.
 *
 * A proxy holds only the tab it pays with and the tabs it still has to settle. Once a held tab owes
 * nothing (Active, nothing receipted beyond its settled total, no lane waiting for a resync) and is
 * not the one it pays with, it is released as idle; a proxy that needs a tab to pay with claims an
 * idle one before it opens a new one. So proxies that run at once share the tabs there are, and the
 * number of tabs stays at the number of proxies that pay at the same time.
 *
 * A tab is opened on the first paid call when the buyer allowed it (`open` terms) and no held or
 * idle tab may pay: the seller's offer is read from that call's unpaid answer, then @opentab/client
 * runs the handshake and the agent-sent sponsored `openTab`, as Scout does. Before the `openTab`, an
 * opening record is written; if the proxy stops before the tab is recorded, the next run finds the
 * tab among the line's open tabs with that seller (`lineTabs`) and records it.
 *
 * A held tab that is not Active (Closed, or Defaulted) pays nothing more. With `open` terms and no
 * `--tab`, a Defaulted one is kept only to settle what is still due on it, and the next paid call
 * opens a new tab (or pays with another Active one); a Defaulted tab whose settlement cures it (the
 * contract sets it Active again once the reported total is settled) may pay again. A Closed tab's
 * record is dropped. A `--tab`, or a tab held without `open` terms, is used as given: the seller
 * refuses what it cannot pay.
 *
 * Settlement is the buyer's duty: {@link TabKeeper.settle} settles the finished cycles (`previous`)
 * of every held tab, and the proxy calls it at start, on a timer while it runs and at exit. A cycle
 * left unsettled past its grace period is past due at the seller, and then reported in default.
 */
import { randomBytes } from 'node:crypto';
import { chmod, mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ClientError, cycleAt, type OpenedTab, type OpenTabRequest, parsePaymentRequired, type Settlement, type SettleOptions, type Tab } from '@opentab/client';
import { type ContractAddress, cycleEnd } from '@opentab/codec';
import { z } from 'zod';
import type { ProxyLog, SellerTools } from './buyer.js';
import { TOOL_CALL_TIMEOUT_MS } from './buyer.js';
import { paymentRequiredOf, type ToolResult } from './wire.js';

/** Whose tabs a record holds: the seller's origin, the buyer agent and its credit line. */
export interface TabRecordKey {
  readonly origin: string;
  readonly buyerToken: bigint;
  readonly lineId: bigint;
}

/** What the proxy remembers of a tab between runs. */
export interface TabRecord {
  readonly tabId: bigint;
  readonly sellerToken: bigint;
  /** The process id of the proxy that holds the tab (pays with it and settles it) while it runs; null when none does. */
  readonly holder: number | null;
  /**
   * When the holder last renewed its hold, ms since the epoch on this machine's clock (set with
   * every hold, and renewed on every settlement tick and before each settlement). A hold is a lease:
   * once its heartbeat is older than the lease (or missing), the holder counts as stopped even while
   * a process with its id runs, because a process id is reused after a crash, a kill or a reboot.
   */
  readonly heartbeat?: number;
  /**
   * A record of a version-1 file, which was keyed by the seller's origin only: the proxy of any line
   * with that seller may claim it, and does when the tab is its line's.
   */
  readonly unclaimed?: true;
  /**
   * Released with nothing owed on it (Active, nothing receipted beyond its settled total): a proxy
   * claims it only to pay with it, not to settle it. Never set on a held record.
   */
  readonly idle?: true;
}

/** An `openTab` under way: how its tab is found if the proxy stops before recording it. */
export interface OpeningRecord {
  readonly sellerToken: bigint;
  /** When the open started, ms since the epoch on this machine's clock. */
  readonly since: number;
  /** The proxy process that runs it. */
  readonly pid: number;
}

/** The records of one key, as {@link TabRecordStore.change} hands them to be edited in place. */
export interface TabRecords {
  tabs: TabRecord[];
  opening: OpeningRecord[];
}

export interface TabRecordStore {
  /**
   * Reads the records of `key` (with the unclaimed records of its origin), runs `edit` on them, and
   * writes back what it leaves, all under one lock: two proxies never lose each other's records.
   * `edit` must not wait on anything. Returns what `edit` returns.
   */
  change<T>(key: TabRecordKey, edit: (records: TabRecords) => T): Promise<T>;
}

/** A tab record with its key, as a store lists them; `buyerToken` and `lineId` are null for an unclaimed record. */
export interface TabRecordRow {
  readonly origin: string;
  readonly buyerToken: bigint | null;
  readonly lineId: bigint | null;
  readonly tabId: bigint;
  readonly sellerToken: bigint;
  readonly holder: number | null;
  readonly heartbeat?: number;
  readonly idle?: true;
}

/** An opening record with its key. */
export interface OpeningRow extends OpeningRecord {
  readonly origin: string;
  readonly buyerToken: bigint;
  readonly lineId: bigint;
}

/** Everything a store holds. */
export interface TabRecordRows {
  readonly tabs: readonly TabRecordRow[];
  readonly opening: readonly OpeningRow[];
}

const EMPTY: TabRecordRows = { tabs: [], opening: [] };

/** `edit` applied to the records of `key` in `rows`: the rows it leaves, and what it returned. */
function changeRows<T>(rows: TabRecordRows, key: TabRecordKey, edit: (records: TabRecords) => T): { rows: TabRecordRows; result: T } {
  const mine = (r: { origin: string; buyerToken: bigint | null; lineId: bigint | null }): boolean =>
    r.origin === key.origin && r.buyerToken === key.buyerToken && r.lineId === key.lineId;
  const unclaimedHere = (r: TabRecordRow): boolean => r.origin === key.origin && r.buyerToken === null;
  const records: TabRecords = {
    tabs: rows.tabs
      .filter((r) => mine(r) || unclaimedHere(r))
      .map((r) => ({
        tabId: r.tabId,
        sellerToken: r.sellerToken,
        holder: r.holder,
        ...(r.heartbeat === undefined ? {} : { heartbeat: r.heartbeat }),
        ...(r.buyerToken === null ? { unclaimed: true as const } : {}),
        ...(r.idle === true ? { idle: true as const } : {}),
      })),
    opening: rows.opening.filter(mine).map((r) => ({ sellerToken: r.sellerToken, since: r.since, pid: r.pid })),
  };
  const result = edit(records);
  // One record per tab: the last one `edit` left wins. Rows keep their places; new ones go last.
  const edited = new Map<bigint, TabRecord>();
  for (const t of records.tabs) {
    edited.delete(t.tabId);
    edited.set(t.tabId, t);
  }
  const rowOf = (t: TabRecord): TabRecordRow => ({
    origin: key.origin,
    buyerToken: t.unclaimed === true ? null : key.buyerToken,
    lineId: t.unclaimed === true ? null : key.lineId,
    tabId: t.tabId,
    sellerToken: t.sellerToken,
    holder: t.holder,
    // A heartbeat belongs to a hold: a released record carries none.
    ...(t.holder !== null && t.heartbeat !== undefined ? { heartbeat: t.heartbeat } : {}),
    ...(t.idle === true && t.holder === null ? { idle: true as const } : {}),
  });
  const tabs: TabRecordRow[] = [];
  const placed = new Set<bigint>();
  for (const r of rows.tabs) {
    if (!mine(r) && !unclaimedHere(r)) {
      tabs.push(r);
      continue;
    }
    const t = edited.get(r.tabId);
    if (t === undefined || placed.has(r.tabId)) continue;
    placed.add(r.tabId);
    tabs.push(rowOf(t));
  }
  for (const t of edited.values()) if (!placed.has(t.tabId)) tabs.push(rowOf(t));
  const opening = [
    ...rows.opening.filter((r) => !mine(r)),
    ...records.opening.map((p) => ({ origin: key.origin, buyerToken: key.buyerToken, lineId: key.lineId, sellerToken: p.sellerToken, since: p.since, pid: p.pid })),
  ];
  return { rows: { tabs, opening }, result };
}

/** Tab records in memory (tests, and a proxy that keeps nothing across runs). */
export class MemoryTabRecords implements TabRecordStore {
  #rows: TabRecordRows = EMPTY;

  async change<T>(key: TabRecordKey, edit: (records: TabRecords) => T): Promise<T> {
    const { rows, result } = changeRows(this.#rows, key, edit);
    this.#rows = rows;
    return result;
  }

  /** Every record held. */
  all(): TabRecordRows {
    return this.#rows;
  }

  /** The tab records of `key` (not the unclaimed ones of its origin). */
  list(key: TabRecordKey): TabRecord[] {
    return this.#rows.tabs
      .filter((r) => r.origin === key.origin && r.buyerToken === key.buyerToken && r.lineId === key.lineId)
      .map((r) => ({ tabId: r.tabId, sellerToken: r.sellerToken, holder: r.holder, ...(r.heartbeat === undefined ? {} : { heartbeat: r.heartbeat }), ...(r.idle === true ? { idle: true as const } : {}) }));
  }
}

/** Whether process `pid` runs on this machine (a signal-0 probe; a process of another user counts). */
export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

const U64 = z.string().regex(/^(0|[1-9][0-9]{0,19})$/);
const ORIGIN = z.string().min(1).max(2048);
const PID = z.number().int().positive();
const fileV1 = z.object({ version: z.literal(1), tabs: z.record(ORIGIN, z.object({ tabId: U64, sellerToken: U64 }).strict()) }).strict();
const fileV2 = z
  .object({
    version: z.literal(2),
    tabs: z
      .array(
        z
          .object({
            origin: ORIGIN,
            buyerToken: U64.nullable(),
            lineId: U64.nullable(),
            tabId: U64,
            sellerToken: U64,
            holder: PID.nullable(),
            heartbeat: z.number().int().nonnegative().optional(),
            idle: z.literal(true).optional(),
          })
          .strict(),
      )
      .max(4096),
    opening: z.array(z.object({ origin: ORIGIN, buyerToken: U64, lineId: U64, sellerToken: U64, since: z.number().int().nonnegative(), pid: PID }).strict()).max(1024),
  })
  .strict();

const big = (s: string | null): bigint | null => (s === null ? null : BigInt(s));

/** How long a lock file may stand before it is taken to be left by a process that died, ms (it is held for one read and write). */
const LOCK_STALE_MS = 30_000;
/** How long a break file may stand before it is taken to be left by a process that died while breaking a lock, ms (held for one read and one removal). */
const BREAK_STALE_MS = 5_000;
/** A lock file's text: the holder's process id, when it took the lock (ms), and a nonce unique to that change. */
const LOCK_TEXT = /^([0-9]{1,10}) ([0-9]{1,16})(?: [0-9a-f]{1,64})?\n?$/;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** A lock file as read: its text and its modification time (together, which lock it is). */
interface LockSeen {
  readonly text: string;
  readonly mtimeMs: number;
}

/** The lock file at `lock`, or null when there is none. */
async function readLock(lock: string): Promise<LockSeen | null> {
  let handle;
  try {
    handle = await open(lock, 'r');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
  try {
    const { mtimeMs } = await handle.stat();
    return { text: await handle.readFile('utf8'), mtimeMs };
  } finally {
    await handle.close();
  }
}

const sameLock = (a: LockSeen | null, b: LockSeen): boolean => a !== null && a.text === b.text && a.mtimeMs === b.mtimeMs;

export interface FileTabRecordsOptions {
  /** This process (default `process.pid`). */
  readonly pid?: number;
  /** Whether a process still runs (default {@link processAlive}): a lock of one that does not is broken. */
  readonly alive?: (pid: number) => boolean;
  /** How long a change waits for the lock, ms. Default 15 000. */
  readonly lockTimeoutMs?: number;
}

/**
 * Tab records in one JSON file (mode 600, version 2), written atomically. Every change re-reads the
 * file and writes it under a lock file beside it (`<file>.lock`, created exclusively), so proxies
 * that run at once never lose each other's records. A lock left by a process that stopped (or older
 * than 30 s) is broken by one process at a time (under `<file>.lock.break`), and only while it is
 * still the lock found stale; a change removes the lock at its end only while it is its own. A
 * version-1 file (one record per seller origin) is read as unclaimed records, and written as
 * version 2 by the first change to it.
 */
export class FileTabRecords implements TabRecordStore {
  readonly #file: string;
  readonly #pid: number;
  readonly #alive: (pid: number) => boolean;
  readonly #lockTimeoutMs: number;
  #tmp = 0;

  constructor(file: string, opts: FileTabRecordsOptions = {}) {
    this.#file = file;
    this.#pid = opts.pid ?? process.pid;
    this.#alive = opts.alive ?? processAlive;
    this.#lockTimeoutMs = opts.lockTimeoutMs ?? 15_000;
  }

  /** The file's path. */
  get file(): string {
    return this.#file;
  }

  /** Every record in the file, read without the lock (the file is only ever replaced whole). */
  async all(): Promise<TabRecordRows> {
    let raw: string;
    try {
      raw = await readFile(this.#file, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return EMPTY;
      throw e;
    }
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      throw new Error(`${this.#file} is not a tab record file`);
    }
    const v2 = fileV2.safeParse(json);
    if (v2.success) {
      return {
        tabs: v2.data.tabs.map((t) => ({
          origin: t.origin,
          buyerToken: big(t.buyerToken),
          lineId: big(t.lineId),
          tabId: BigInt(t.tabId),
          sellerToken: BigInt(t.sellerToken),
          holder: t.holder,
          ...(t.holder !== null && t.heartbeat !== undefined ? { heartbeat: t.heartbeat } : {}),
          ...(t.idle === true && t.holder === null ? { idle: true as const } : {}),
        })),
        opening: v2.data.opening.map((p) => ({ origin: p.origin, buyerToken: BigInt(p.buyerToken), lineId: BigInt(p.lineId), sellerToken: BigInt(p.sellerToken), since: p.since, pid: p.pid })),
      };
    }
    const v1 = fileV1.safeParse(json);
    if (v1.success) {
      return {
        tabs: Object.entries(v1.data.tabs).map(([origin, t]) => ({ origin, buyerToken: null, lineId: null, tabId: BigInt(t.tabId), sellerToken: BigInt(t.sellerToken), holder: null })),
        opening: [],
      };
    }
    throw new Error(`${this.#file} is not a tab record file`);
  }

  async change<T>(key: TabRecordKey, edit: (records: TabRecords) => T): Promise<T> {
    return this.#locked(async () => {
      const before = await this.all();
      const { rows, result } = changeRows(before, key, edit);
      const text = serialize(rows);
      if (text !== serialize(before)) await this.#write(text);
      return result;
    });
  }

  async #write(text: string): Promise<void> {
    const tmp = `${this.#file}.${this.#pid}.${this.#tmp++}.tmp`;
    await writeFile(tmp, text, { mode: 0o600 });
    await chmod(tmp, 0o600);
    await rename(tmp, this.#file);
  }

  async #locked<T>(run: () => Promise<T>): Promise<T> {
    await mkdir(path.dirname(this.#file), { recursive: true, mode: 0o700 });
    const lock = `${this.#file}.lock`;
    // This change's own lock text: at the end the lock is removed only while it still holds it.
    const token = `${this.#pid} ${Date.now()} ${randomBytes(8).toString('hex')}\n`;
    const deadline = Date.now() + this.#lockTimeoutMs;
    for (;;) {
      if (await this.#create(lock, token)) break;
      const seen = await readLock(lock);
      // Released meanwhile: try again at once.
      if (seen === null) continue;
      if (Date.now() > deadline) throw new Error(`${lock} is held by another process; remove it if no opentab-mcp runs`);
      if (this.#stale(seen)) {
        await this.#break(lock, seen);
        continue;
      }
      await sleep(10 + Math.random() * 30);
    }
    try {
      return await run();
    } finally {
      // Not a lock another process took after finding this one stale (it was held past 30 s).
      if ((await readLock(lock).catch(() => null))?.text === token) await rm(lock, { force: true });
    }
  }

  /** Creates `file` holding `text` if no such file exists; false if one does. */
  async #create(file: string, text: string): Promise<boolean> {
    let handle;
    try {
      handle = await open(file, 'wx', 0o600);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EEXIST') return false;
      throw e;
    }
    try {
      await handle.writeFile(text);
    } catch (e) {
      await handle.close().catch(() => undefined);
      await rm(file, { force: true });
      throw e;
    }
    await handle.close();
    return true;
  }

  /** Whether a lock was left by a process that stopped (or stands far longer than a change takes). */
  #stale(seen: LockSeen): boolean {
    const m = LOCK_TEXT.exec(seen.text);
    // Being written (created, not yet filled), or not ours: stale only once it is old.
    if (m === null) return Date.now() - seen.mtimeMs > LOCK_STALE_MS;
    const pid = Number(m[1]);
    return (pid !== this.#pid && !this.#alive(pid)) || Date.now() - Number(m[2]) > LOCK_STALE_MS;
  }

  /**
   * Removes the stale lock `seen`, one breaker at a time: two processes that both found it stale
   * would otherwise each remove it, the second removing the lock the first took meanwhile. A break
   * file left by a process that stopped while breaking is removed once it is old.
   */
  async #break(lock: string, seen: LockSeen): Promise<void> {
    const breaker = `${lock}.break`;
    if (!(await this.#create(breaker, `${this.#pid} ${Date.now()}\n`))) {
      const s = await stat(breaker).catch(() => null);
      if (s !== null && Date.now() - s.mtimeMs > BREAK_STALE_MS) await rm(breaker, { force: true });
      await sleep(5 + Math.random() * 10);
      return;
    }
    try {
      // Only the lock found stale: not one another process took since.
      if (sameLock(await readLock(lock), seen)) await rm(lock, { force: true });
    } finally {
      await rm(breaker, { force: true });
    }
  }
}

function serialize(rows: TabRecordRows): string {
  const s = (v: bigint | null): string | null => (v === null ? null : v.toString());
  return `${JSON.stringify(
    {
      version: 2,
      tabs: rows.tabs.map((t) => ({
        origin: t.origin,
        buyerToken: s(t.buyerToken),
        lineId: s(t.lineId),
        tabId: t.tabId.toString(),
        sellerToken: t.sellerToken.toString(),
        holder: t.holder,
        ...(t.holder !== null && t.heartbeat !== undefined ? { heartbeat: t.heartbeat } : {}),
        ...(t.idle === true ? { idle: true } : {}),
      })),
      opening: rows.opening.map((p) => ({ origin: p.origin, buyerToken: p.buyerToken.toString(), lineId: p.lineId.toString(), sellerToken: p.sellerToken.toString(), since: p.since, pid: p.pid })),
    },
    null,
    2,
  )}\n`;
}

/** The terms the proxy proposes when it opens a tab. */
export interface OpenTerms {
  /** microCCD. */
  readonly limit: bigint;
  readonly cycleMs: bigint;
  readonly maxLanes: number;
}

/** One of the line's tabs that are not Closed, as the chain shows it. */
export interface LineTab {
  readonly tabId: bigint;
  readonly sellerToken: bigint;
  /** Block time of its openTab, ms. */
  readonly openedAt: bigint;
}

/** A held tab with an amount receipted and not settled. */
export interface DueTab {
  readonly tabId: bigint;
  readonly status: Tab['view']['status'];
  /** microCCD receipted beyond the settled total. */
  readonly outstanding: bigint;
  /**
   * The first cycle that may hold a receipt not yet settled: the current one, or an earlier one when
   * no settlement of the finished cycles has succeeded since it ended (in this run; before that, the
   * chain's last settled cycle tells). With when it ends and when its grace period ends (ms): what
   * it receipts is due by then.
   */
  readonly cycle: number;
  /** Whether that cycle has ended: settle now (`--through previous`), before `settleBy`. */
  readonly finished: boolean;
  readonly cycleEndsAt: number;
  readonly settleBy: number;
}

/** Whether a held tab owes nothing and may be released: Active, nothing receipted beyond its settled total, no lane waiting for a resync. */
function idle(tab: Tab): boolean {
  if (tab.view.status !== 'Active') return false;
  const s = tab.status();
  return s.outstanding === 0n && !s.lanes.some((l) => l.blocked);
}

/** Attach errors that may pass by themselves (no answer, or a timeout), besides network and node errors. */
const PASSING_CODES = new Set(['seller_timeout', 'seller_unreachable', 'aborted']);

/**
 * Whether an attach failed for a reason that may pass: no answer from the seller, the node or keyd
 * (an error that is not the client's own), a timeout, or an HTTP 5xx, 408 or 429. A seller's other
 * answer (a 4xx: 401, 404 `unknown_tab`…), a malformed answer or a refused URL will not pass.
 */
function mayPass(e: unknown): boolean {
  if (!(e instanceof ClientError)) return true;
  if (e.status !== null) return e.status >= 500 || e.status === 408 || e.status === 429;
  return PASSING_CODES.has(e.code);
}

export interface TabKeeperOptions {
  /** The seller's origin. */
  readonly origin: string;
  /** The buyer agent and the line the client pays from: with the origin, the key of the records. */
  readonly buyerToken: bigint;
  readonly lineId: bigint;
  /** The buyer client (built with `toolCallFetch`). */
  readonly client: { openTab(req: OpenTabRequest): Promise<OpenedTab>; attach(tabId: bigint, opts: { url: string; maxPricePerCall: bigint }): Promise<Tab> };
  readonly seller: SellerTools;
  /** CAIP-2 network and bureau the offer must name. */
  readonly network: string;
  readonly bureau: ContractAddress;
  readonly records: TabRecordStore;
  /** Pay with this tab (`--tab`) instead of a recorded or new one. It is recorded too. */
  readonly tabId?: bigint;
  /** Open a tab on the first paid call when no held or idle tab may pay; null: never open one. */
  readonly open: OpenTerms | null;
  readonly maxPricePerCall: bigint;
  /**
   * The line's tabs that are not Closed, read from the chain: how the tab of an `openTab` that
   * finished without a record (the proxy stopped in between) is found by a later run. Without it,
   * such an open is only logged.
   */
  readonly lineTabs?: () => Promise<readonly LineTab[]>;
  /** The shell command that settles a tab by hand, for log lines. */
  readonly settleCommand?: (tabId: bigint, through: 'previous' | 'current') => string;
  /** This process (default `process.pid`) and whether another one still runs (default {@link processAlive}). */
  readonly pid?: number;
  readonly alive?: (pid: number) => boolean;
  /**
   * How long a hold lasts without a renewal, ms (default {@link DEFAULT_HOLD_LEASE_MS}). A proxy
   * renews its holds on every settlement tick and before each settlement, so this must be longer
   * than two ticks and than one settlement (closes and the sponsored reconcile take minutes).
   */
  readonly leaseMs?: number;
  /** ms since the epoch. Default `Date.now`. */
  readonly now?: () => number;
  readonly log?: ProxyLog;
}

/** The default hold lease: well over one settlement (about 4 minutes at most) and two default ticks (60 s each). */
export const DEFAULT_HOLD_LEASE_MS = 10 * 60_000;

/** A tab on chain may open this long before the local clock said its openTab started (clock skew). */
const OPENED_AT_SLACK_MS = 5 * 60_000;
/** An opening record whose tab is not found on chain is dropped this long after the open started. */
const OPENING_TTL_MS = 30 * 60_000;

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export class TabKeeper {
  readonly #o: TabKeeperOptions;
  readonly #key: TabRecordKey;
  readonly #pid: number;
  readonly #alive: (pid: number) => boolean;
  readonly #leaseMs: number;
  readonly #now: () => number;
  /** The tab calls are paid with (set by the first paid call, or by `--tab`). */
  #paying: Tab | null = null;
  /** Every tab this proxy holds and has attached: settled on every tick, paid with when it may pay. */
  readonly #held = new Map<bigint, Tab>();
  /**
   * Recorded tabs this proxy holds but could not attach (tried again on every claim): the reason,
   * whether the record is still unclaimed (a version-1 record, perhaps of another line), and whether
   * the reason may pass ({@link mayPass}): only then is no second tab opened beside it.
   */
  readonly #unattached = new Map<bigint, { readonly error: unknown; readonly unclaimed: boolean; readonly mayPass: boolean }>();
  /** Unclaimed records of another line (a version-1 file): left for that line's proxy. */
  readonly #notOurs = new Set<bigint>();
  /** Tabs this proxy is attaching now: no other claim of this proxy takes them meanwhile. */
  readonly #attaching = new Set<bigint>();
  /** Recorded tabs another running proxy held at the last claim, with its process id. */
  #elsewhere = new Map<bigint, number>();
  /** Tabs held by another running proxy that were already logged. */
  readonly #othersLogged = new Set<string>();
  /**
   * For each held tab, the first cycle that may hold a receipt not yet settled, as this run saw it:
   * the cycle of the last settlement that succeeded, or of a moment it owed nothing. A tab not in it
   * falls back to the chain's last settled cycle.
   */
  readonly #openFrom = new Map<bigint, number>();
  #started: Promise<void> | null = null;
  #claiming: Promise<void> | null = null;
  #pending: Promise<Tab> | null = null;
  /** The `since` of this proxy's openTab under way: its opening record is no orphan. */
  #opening: number | null = null;

  constructor(opts: TabKeeperOptions) {
    this.#o = opts;
    this.#key = { origin: opts.origin, buyerToken: opts.buyerToken, lineId: opts.lineId };
    this.#pid = opts.pid ?? process.pid;
    this.#alive = opts.alive ?? processAlive;
    const lease = opts.leaseMs ?? DEFAULT_HOLD_LEASE_MS;
    if (!Number.isSafeInteger(lease) || lease < 1) throw new RangeError('leaseMs must be a positive integer');
    this.#leaseMs = lease;
    this.#now = opts.now ?? Date.now;
  }

  /** The tab paid with now, else the newest held tab (one still being settled), if any. */
  held(): Tab | null {
    return this.#paying ?? this.#newestFirst()[0] ?? null;
  }

  /** Every tab this proxy holds, the one paid with first. */
  heldTabs(): Tab[] {
    const rest = this.#newestFirst().filter((t) => t !== this.#paying);
    return this.#paying === null ? rest : [this.#paying, ...rest];
  }

  /** Recorded tabs this proxy holds but could not attach yet (what is due on them is not known here). */
  unattached(): bigint[] {
    return [...this.#unattached.keys()];
  }

  /**
   * Each held tab with something receipted and not settled, with the first cycle that may hold it
   * and that cycle's deadline: the current cycle, or an earlier one whose settlement has not
   * succeeded (then `finished`, and due by `settleBy`, which may be near or past).
   */
  due(now: number = this.#now()): DueTab[] {
    return this.heldTabs().flatMap((tab) => {
      const { outstanding } = tab.status();
      if (outstanding === 0n) return [];
      return [{ tabId: tab.tabId, status: tab.view.status, outstanding, ...this.#deadline(tab, now) }];
    });
  }

  /** The first cycle of `tab` that may hold a receipt not yet settled at `now`, and its deadline. */
  #deadline(tab: Tab, now: number): Pick<DueTab, 'cycle' | 'finished' | 'cycleEndsAt' | 'settleBy'> {
    const v = tab.view;
    const current = cycleAt(v, BigInt(now));
    const from = this.#openFrom.get(tab.tabId) ?? (v.lastSettledCycle ?? -1) + 1;
    const cycle = Math.min(Math.max(from, 0), current);
    const end = cycleEnd(v.openedAt, cycle, v.cycleMs);
    return { cycle, finished: cycle < current, cycleEndsAt: Number(end), settleBy: Number(end + v.graceMs) };
  }

  /**
   * Notes that `tab` owed nothing for the cycles before the one at `at`: a settlement of the
   * finished cycles that started then succeeded, or nothing was outstanding then.
   */
  #clear(tab: Tab, at: number): void {
    const cycle = cycleAt(tab.view, BigInt(at));
    this.#openFrom.set(tab.tabId, Math.max(this.#openFrom.get(tab.tabId) ?? cycle, cycle));
  }

  #newestFirst(): Tab[] {
    return [...this.#held.values()].sort((a, b) => (a.tabId === b.tabId ? 0 : a.tabId < b.tabId ? 1 : -1));
  }

  /** Whether `tab` pays calls: an Active tab, or any tab when no other may be opened in its place. */
  #pays(tab: Tab): boolean {
    return tab.view.status === 'Active' || this.#o.tabId !== undefined || this.#o.open === null;
  }

  /** The held tab to pay with when none does: the newest Active one, else (no tab may be opened) the newest. */
  #candidate(): Tab | null {
    const tabs = this.#newestFirst();
    return tabs.find((t) => t.view.status === 'Active') ?? (this.#o.open === null ? (tabs[0] ?? null) : null);
  }

  /** Whether this proxy has `tabId` in hand: held, being attached, failed to attach, or left for another line. */
  #mine(tabId: bigint): boolean {
    return this.#held.has(tabId) || this.#attaching.has(tabId) || this.#unattached.has(tabId) || this.#notOurs.has(tabId);
  }

  /**
   * Whether another running proxy holds a record: its holder runs and renewed the hold within the
   * lease. A hold that was not renewed (its proxy was killed, crashed or the machine restarted, and
   * its process id may now be another process's) is taken over.
   */
  #heldByOther(t: TabRecord): boolean {
    if (t.holder === null || t.holder === this.#pid || t.heartbeat === undefined) return false;
    return Math.abs(this.#now() - t.heartbeat) < this.#leaseMs && this.#alive(t.holder);
  }

  /** A record of `tabId` held by this proxy from now. */
  #hold(tabId: bigint, sellerToken: bigint): TabRecord {
    return { tabId, sellerToken, holder: this.#pid, heartbeat: this.#now() };
  }

  /** Whether an opening record is an openTab another running proxy has under way (none takes longer than {@link OPENING_TTL_MS}). */
  #opensElsewhere(p: OpeningRecord): boolean {
    return p.pid !== this.#pid && this.#now() - p.since < OPENING_TTL_MS && this.#alive(p.pid);
  }

  /** Renews this proxy's holds (best effort: a hold not renewed lasts until its lease ends). */
  async #renew(): Promise<void> {
    const now = this.#now();
    await this.#o.records
      .change(this.#key, (r) => {
        r.tabs = r.tabs.map((t) => (t.holder === this.#pid ? { ...t, heartbeat: now } : t));
      })
      .catch((e: unknown) => this.#o.log?.('debug', 'the tab holds could not be renewed', { error: errorText(e) }));
  }

  /** The tab to pay with, attached or opened on first use; concurrent first calls share one. */
  ensure(tool: string, args: Record<string, unknown>): Promise<Tab> {
    const held = this.#paying;
    if (held !== null && this.#pays(held)) return Promise.resolve(held);
    this.#pending ??= this.#acquire(tool, args).then(
      (tab) => {
        this.#paying = tab;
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
   * Claims and attaches every recorded tab no running proxy holds and that may still owe, and the
   * `--tab` (at start, to settle what is due), then releases the ones that owe nothing. Returns the
   * tab paid with, else the newest held one; null when none is held. Throws only when the `--tab`
   * cannot be attached.
   */
  async attachKnown(): Promise<Tab | null> {
    await this.#start();
    return this.held();
  }

  #start(): Promise<void> {
    this.#started ??= this.#startOnce().catch((e: unknown) => {
      this.#started = null;
      throw e;
    });
    return this.#started;
  }

  async #startOnce(): Promise<void> {
    const o = this.#o;
    try {
      await this.#claim();
    } catch (e) {
      // Without records no tab is opened; a --tab still pays (and is recorded once the file works).
      if (o.tabId === undefined) throw e;
      o.log?.('warn', 'the tab records could not be read; the --tab pays, and the records are tried again on the next settlement', { error: errorText(e) });
    }
    if (o.tabId !== undefined && !this.#held.has(o.tabId)) {
      const tab = await o.client.attach(o.tabId, { url: o.origin, maxPricePerCall: o.maxPricePerCall });
      o.log?.('info', 'tab attached', { tabId: o.tabId.toString(), origin: o.origin, status: tab.view.status, given: true });
      this.#held.set(o.tabId, tab);
      this.#unattached.delete(o.tabId);
      if (tab.status().outstanding === 0n) this.#clear(tab, this.#now());
      try {
        const other = await o.records.change(this.#key, (r) => {
          const at = r.tabs.find((t) => t.tabId === o.tabId && t.unclaimed !== true);
          r.tabs = [...r.tabs.filter((t) => t.tabId !== o.tabId), this.#hold(tab.tabId, tab.view.sellerToken)];
          return at !== undefined && this.#heldByOther(at) ? at.holder : null;
        });
        if (other !== null) o.log?.('warn', 'the --tab is held by another running proxy too: two proxies paying on one tab collide on its lanes', { tabId: o.tabId.toString(), pid: other });
      } catch (e) {
        o.log?.('warn', 'the --tab could not be recorded', { tabId: o.tabId.toString(), error: errorText(e) });
      }
    }
    if (o.tabId !== undefined) this.#paying = this.#held.get(o.tabId) ?? null;
    await this.#releaseIdle();
  }

  /** {@link #claimOnce}, one at a time: a caller while one runs gets that one. */
  #claim(): Promise<void> {
    this.#claiming ??= this.#claimOnce().finally(() => {
      this.#claiming = null;
    });
    return this.#claiming;
  }

  /**
   * Re-reads the records under the lock and claims every tab of this key that no running proxy
   * holds and that may still owe (an idle record is claimed only to pay with it, by
   * {@link #claimIdle}); attaches the claimed tabs and those whose attach failed before; finds the
   * tabs of opens that stopped before their record.
   */
  async #claimOnce(): Promise<void> {
    const o = this.#o;
    // Attaches that failed before this claim are tried once more below.
    const retry = [...this.#unattached.entries()];
    const { claimed, others, orphans, opensElsewhere } = await o.records.change(this.#key, (r) => {
      const claimed: { tabId: bigint; unclaimed: boolean }[] = [];
      const others = new Map<bigint, number>();
      const now = this.#now();
      r.tabs = r.tabs.map((t) => {
        // This proxy's own holds are renewed on every claim (every settlement tick).
        if (this.#mine(t.tabId)) return t.holder === this.#pid ? { ...t, heartbeat: now } : t;
        if (this.#heldByOther(t)) {
          others.set(t.tabId, t.holder as number);
          return t;
        }
        if (t.idle === true && t.holder === null) return t;
        claimed.push({ tabId: t.tabId, unclaimed: t.unclaimed === true });
        // Held from now on, an unclaimed record too: no other proxy attaches it meanwhile. It stays
        // unclaimed until its attach shows the tab is this line's.
        return { ...this.#hold(t.tabId, t.sellerToken), ...(t.unclaimed === true ? { unclaimed: true as const } : {}) };
      });
      return {
        claimed,
        others,
        // Opens whose proxy stopped before recording a tab (this proxy's own, but the one under way).
        orphans: r.opening.filter((p) => (p.pid === this.#pid ? p.since !== this.#opening : !this.#opensElsewhere(p))),
        // A tab another running proxy is opening now would look like an orphan's: wait for its record.
        opensElsewhere: r.opening.some((p) => this.#opensElsewhere(p)),
      };
    });
    this.#elsewhere = others;
    for (const [tabId, pid] of others) {
      const seen = `${tabId}:${pid}`;
      if (this.#othersLogged.has(seen)) continue;
      this.#othersLogged.add(seen);
      o.log?.('info', 'a recorded tab is held by another running proxy, which pays with it and settles it', { tabId: tabId.toString(), pid });
    }
    for (const { tabId, unclaimed } of claimed) await this.#attach(tabId, unclaimed);
    for (const [tabId, { unclaimed }] of retry) if (this.#unattached.has(tabId)) await this.#attach(tabId, unclaimed);
    // Not while this proxy opens a tab itself: the new tab would look like an orphan's.
    if (orphans.length > 0 && !opensElsewhere && this.#opening === null) await this.#findOrphans(orphans);
  }

  /** Claims one idle record (the newest) to pay with, and attaches it. False when there is none left. */
  async #claimIdle(): Promise<boolean> {
    const tabId = await this.#o.records.change(this.#key, (r) => {
      const pick = r.tabs.filter((t) => t.idle === true && !this.#mine(t.tabId) && !this.#heldByOther(t)).sort((a, b) => (a.tabId < b.tabId ? 1 : a.tabId > b.tabId ? -1 : 0))[0];
      if (pick === undefined) return null;
      r.tabs = r.tabs.map((t) => (t.tabId === pick.tabId ? this.#hold(t.tabId, t.sellerToken) : t));
      return pick.tabId;
    });
    if (tabId === null) return false;
    this.#o.log?.('info', 'an idle recorded tab is claimed to pay with', { tabId: tabId.toString() });
    await this.#attach(tabId, false);
    return true;
  }

  /**
   * Attaches a recorded tab this proxy claimed. A record the chain shows stale (the tab is on
   * another line, or does not exist) or a Closed tab's is dropped; one that fails otherwise stays
   * held and is tried again on every claim.
   */
  async #attach(tabId: bigint, unclaimed: boolean): Promise<void> {
    const o = this.#o;
    this.#attaching.add(tabId);
    try {
      let tab: Tab;
      try {
        tab = await o.client.attach(tabId, { url: o.origin, maxPricePerCall: o.maxPricePerCall });
      } catch (e) {
        await this.#attachFailed(tabId, unclaimed, e);
        return;
      }
      this.#unattached.delete(tabId);
      o.log?.('info', 'tab attached', { tabId: tabId.toString(), origin: o.origin, status: tab.view.status });
      if (tab.view.status === 'Closed') {
        await this.#drop(tabId);
        return;
      }
      this.#held.set(tabId, tab);
      if (tab.status().outstanding === 0n) this.#clear(tab, this.#now());
      if (tab.view.status !== 'Active') {
        o.log?.('warn', 'a held tab is not Active: it pays no calls while another may, and is still settled', { tabId: tabId.toString(), status: tab.view.status });
      }
      if (unclaimed) {
        await o.records.change(this.#key, (r) => {
          r.tabs = [...r.tabs.filter((t) => t.tabId !== tabId), this.#hold(tabId, tab.view.sellerToken)];
        });
      }
    } finally {
      this.#attaching.delete(tabId);
    }
  }

  async #attachFailed(tabId: bigint, unclaimed: boolean, e: unknown): Promise<void> {
    const o = this.#o;
    const code = e instanceof ClientError ? e.code : null;
    // The client's own reading of the chain (no HTTP status): not a seller's answer, which may be wrong or behind.
    const chainSays = e instanceof ClientError && e.status === null && (code === 'wrong_line' || code === 'unknown_tab');
    if (chainSays && unclaimed && code === 'wrong_line') {
      // A record of the version-1 file for another line: released for that line's proxy.
      this.#unattached.delete(tabId);
      this.#notOurs.add(tabId);
      o.log?.('debug', 'an unclaimed tab record is of another line; left for its proxy', { tabId: tabId.toString(), error: errorText(e) });
      await o.records.change(this.#key, (r) => {
        r.tabs = r.tabs.map((t) => (t.tabId === tabId && t.unclaimed === true && t.holder === this.#pid ? { ...t, holder: null } : t));
      });
      return;
    }
    if (chainSays) {
      o.log?.('warn', 'a tab record is stale and is dropped', { tabId: tabId.toString(), code, error: errorText(e) });
      this.#unattached.delete(tabId);
      await this.#drop(tabId);
      return;
    }
    const passes = mayPass(e);
    if (!this.#unattached.has(tabId)) {
      o.log?.(
        'warn',
        passes
          ? 'a recorded tab could not be attached; tried again on the next settlement or paid call, and no second tab is opened while it may still pay'
          : 'the seller refuses a recorded tab; it is tried again on every settlement and stays recorded, and another tab may pay meanwhile',
        { tabId: tabId.toString(), error: errorText(e), ...(e instanceof ClientError && e.status !== null ? { status: e.status } : {}) },
      );
    }
    this.#unattached.set(tabId, { error: e, unclaimed, mayPass: passes });
  }

  /** Forgets a tab: its record (a Closed tab, or a stale record) and, if held, the tab. */
  async #drop(tabId: bigint): Promise<void> {
    const tab = this.#held.get(tabId);
    this.#held.delete(tabId);
    this.#openFrom.delete(tabId);
    if (tab !== undefined && this.#paying === tab) this.#paying = null;
    await this.#o.records.change(this.#key, (r) => {
      r.tabs = r.tabs.filter((t) => t.tabId !== tabId);
    });
  }

  /**
   * Releases, as idle, the held tabs this proxy neither pays with nor owes on ({@link idle}; the
   * `--tab` is kept): a proxy that needs a tab to pay with claims one (this one too). Not while a
   * paid call is getting its tab, which may be one of them.
   */
  async #releaseIdle(): Promise<void> {
    if (this.#pending !== null) return;
    const free = [...this.#held.values()].filter((t) => t !== this.#paying && t.tabId !== this.#o.tabId && idle(t));
    if (free.length === 0) return;
    for (const t of free) this.#held.delete(t.tabId);
    const ids = new Set(free.map((t) => t.tabId));
    try {
      await this.#o.records.change(this.#key, (r) => {
        r.tabs = r.tabs.map((t) => (ids.has(t.tabId) && t.holder === this.#pid ? { tabId: t.tabId, sellerToken: t.sellerToken, holder: null, idle: true as const } : t));
      });
    } catch (e) {
      for (const t of free) if (!this.#held.has(t.tabId)) this.#held.set(t.tabId, t);
      this.#o.log?.('warn', 'idle tabs could not be released; they stay held by this proxy', { error: errorText(e) });
      return;
    }
    for (const t of free) this.#openFrom.delete(t.tabId);
    this.#o.log?.('debug', 'tabs that owe nothing are released for any proxy to pay with', { tabIds: [...ids].map(String) });
  }

  /**
   * Records the tabs of opens whose proxy stopped before recording them: the line's open tabs with
   * that seller, opened since the open started, that no record names. An open whose tab is not
   * found is looked for again until {@link OPENING_TTL_MS} after it started.
   */
  async #findOrphans(orphans: readonly OpeningRecord[]): Promise<void> {
    const o = this.#o;
    if (o.lineTabs === undefined) {
      for (const p of orphans) {
        o.log?.('warn', 'an openTab of an earlier run was not recorded; find its tab among the line open tabs (`opentab line status`)', { lineId: o.lineId.toString(), sellerToken: p.sellerToken.toString(), since: new Date(p.since).toISOString() });
      }
      return;
    }
    let onChain: readonly LineTab[];
    try {
      onChain = await o.lineTabs();
    } catch (e) {
      o.log?.('warn', "the line's open tabs could not be read; an unrecorded open is looked for again on the next settlement", { error: errorText(e) });
      return;
    }
    const now = this.#now();
    const found: LineTab[] = [];
    const expired: OpeningRecord[] = [];
    await o.records.change(this.#key, (r) => {
      const known = new Set(r.tabs.map((t) => t.tabId));
      const keep: OpeningRecord[] = [];
      for (const p of r.opening) {
        if (!orphans.some((q) => q.pid === p.pid && q.since === p.since)) {
          keep.push(p);
          continue;
        }
        // A tab this proxy holds but could not record (its record write failed) is recorded here too.
        const match = onChain.filter((t) => t.sellerToken === p.sellerToken && Number(t.openedAt) >= p.since - OPENED_AT_SLACK_MS && !known.has(t.tabId));
        for (const t of match) {
          r.tabs.push(this.#hold(t.tabId, t.sellerToken));
          known.add(t.tabId);
          found.push(t);
        }
        if (match.length > 0) continue;
        if (now - p.since < OPENING_TTL_MS) keep.push(p);
        else expired.push(p);
      }
      r.opening = keep;
    });
    for (const p of expired) {
      o.log?.('warn', 'no tab was found for an openTab of an earlier run; its record is dropped (check the line open tabs with `opentab line status`)', { lineId: o.lineId.toString(), sellerToken: p.sellerToken.toString(), since: new Date(p.since).toISOString() });
    }
    for (const t of found) {
      if (this.#held.has(t.tabId)) {
        o.log?.('info', 'a held tab whose record could not be written is recorded', { tabId: t.tabId.toString() });
        continue;
      }
      o.log?.('warn', 'found a tab that an earlier run opened without recording it; it is recorded, attached and settled', { tabId: t.tabId.toString() });
      await this.#attach(t.tabId, false);
    }
  }

  async #acquire(tool: string, args: Record<string, unknown>): Promise<Tab> {
    const o = this.#o;
    const url = o.origin;
    await this.#start();
    const held = this.#paying;
    if (held !== null) {
      if (this.#pays(held)) return held;
      // It stopped being Active while held (a settlement's chain read saw it Closed or Defaulted).
      o.log?.('warn', 'the tab is no longer Active: another held tab or a new one pays (a Defaulted tab is still settled)', { tabId: held.tabId.toString(), status: held.view.status });
      this.#paying = null;
      if (held.view.status === 'Closed') await this.#drop(held.tabId);
    }
    // Records written since (a proxy that stopped released its tabs), and attaches that failed before.
    await this.#claim();
    let next = this.#candidate();
    // Then the idle tabs (released by a proxy, this one too, with nothing owed), one at a time.
    while (next === null && (await this.#claimIdle())) next = this.#candidate();
    if (next !== null) return next;
    const blocked = [...this.#unattached.entries()].find(([, u]) => u.mayPass && !u.unclaimed);
    if (blocked !== undefined) {
      // It may still pay: no second tab is opened beside it.
      throw new ClientError('tab_unavailable', `recorded tab ${blocked[0]} could not be attached (${errorText(blocked[1].error)}); no new tab is opened while it may still pay`);
    }
    const elsewhere = [...this.#elsewhere.entries()];
    const pids = [...new Set(elsewhere.map(([, pid]) => pid))];
    if (o.open === null) {
      if (elsewhere.length > 0) {
        throw new ClientError(
          'tabs_held',
          `every tab recorded with ${o.origin} for this agent and line is held by another running opentab-mcp (process ${pids.join(', ')}), which pays with it; stop that MCP host, or pass --open-limit to let this proxy open its own tab`,
          { details: { tabIds: elsewhere.map(([tabId]) => tabId.toString()), pids } },
        );
      }
      throw new ClientError('no_tab', `no tab with ${o.origin}: pass --tab <id>, or --open-limit to let this proxy open one`);
    }
    if (elsewhere.length > 0) o.log?.('info', 'every recorded tab is held by another running proxy; this proxy opens its own', { pids });
    // The offer: the unpaid answer of the call that needs the tab (a 402 before any upstream work).
    const unpaid = (await o.seller.callTool({ name: tool, arguments: args }, undefined, { timeout: TOOL_CALL_TIMEOUT_MS })) as ToolResult;
    const required = paymentRequiredOf(unpaid);
    if (required === null) throw new ClientError('no_tab_offer', `${tool} answered without an x402 PaymentRequired`);
    const { batch } = parsePaymentRequired(Buffer.from(JSON.stringify(required), 'utf8').toString('base64'));
    if (batch === null) throw new ClientError('no_tab_offer', `${tool} offers no ccd-tab/v1 batch-settlement`);
    if (batch.network !== o.network) throw new ClientError('wrong_network', `the offer is on ${batch.network}`);
    if (batch.bureau.index !== o.bureau.index || batch.bureau.subindex !== o.bureau.subindex) throw new ClientError('wrong_bureau', 'the offer names another bureau instance');
    if (new URL(batch.termsUrl).origin !== new URL(o.origin).origin) throw new ClientError('wrong_origin', 'the offer names terms on another origin');
    // Written before the openTab: if this proxy stops before the tab is recorded, a later run finds it.
    const since = this.#now();
    const mark: OpeningRecord = { sellerToken: batch.sellerToken, since, pid: this.#pid };
    const isMark = (p: OpeningRecord): boolean => p.pid === mark.pid && p.since === mark.since;
    this.#opening = since;
    let opened: OpenedTab;
    try {
      await o.records.change(this.#key, (r) => {
        r.opening.push(mark);
      });
      opened = await o.client.openTab({
        url,
        sellerToken: batch.sellerToken,
        payTo: batch.payTo,
        limit: o.open.limit,
        cycleMs: o.open.cycleMs,
        maxLanes: o.open.maxLanes,
        maxPricePerCall: o.maxPricePerCall,
      });
    } catch (e) {
      await this.#openFailed(e, mark, isMark);
      throw e;
    } finally {
      this.#opening = null;
    }
    const tab = opened.tab;
    this.#held.set(tab.tabId, tab);
    this.#clear(tab, this.#now());
    try {
      await o.records.change(this.#key, (r) => {
        r.opening = r.opening.filter((p) => !isMark(p));
        r.tabs = [...r.tabs.filter((t) => t.tabId !== tab.tabId), this.#hold(tab.tabId, batch.sellerToken)];
      });
    } catch (e) {
      // Its opening record stays: the next claim (this run's or a later one's) finds the tab on chain.
      o.log?.('error', 'the tab opened but could not be recorded; it is looked for on chain on the next settlement', { tabId: tab.tabId.toString(), error: errorText(e) });
    }
    o.log?.('info', 'tab opened', { tabId: tab.tabId.toString(), origin: o.origin, limit: opened.limit.toString(), openTx: opened.openTx.txHash });
    return tab;
  }

  /**
   * After a failed openTab: a tab the error names as open on chain is recorded (the next paid call
   * attaches it); an open that may still have opened one (the error carries its agreement hash)
   * keeps its opening record, so the tab is looked for on chain; any other drops it.
   */
  async #openFailed(e: unknown, mark: OpeningRecord, isMark: (p: OpeningRecord) => boolean): Promise<void> {
    const o = this.#o;
    const details = e instanceof ClientError ? e.details : {};
    const named = typeof details['tabId'] === 'string' && /^(0|[1-9][0-9]{0,19})$/.test(details['tabId']) ? BigInt(details['tabId']) : null;
    const mayHaveOpened = named === null && typeof details['agreementHash'] === 'string';
    try {
      await o.records.change(this.#key, (r) => {
        if (!mayHaveOpened) r.opening = r.opening.filter((p) => !isMark(p));
        if (named !== null) r.tabs = [...r.tabs.filter((t) => t.tabId !== named), this.#hold(named, mark.sellerToken)];
      });
    } catch (re) {
      o.log?.('error', 'the tab records could not be updated after a failed openTab', { error: errorText(re) });
      return;
    }
    if (named !== null) o.log?.('warn', 'the openTab failed after the tab opened; the tab is recorded and the next paid call attaches it', { tabId: named.toString(), error: errorText(e) });
    else if (mayHaveOpened) o.log?.('warn', 'the openTab may still have opened a tab; it is looked for on chain on the next settlement', { error: errorText(e) });
  }

  /**
   * Settles every held tab (`previous`: the finished cycles), the one paid with first, after
   * claiming the records released or written since and attaching what could not be attached before.
   * Returns the first settlement made; null when nothing was due. A tab that is Closed afterwards is
   * dropped, and the tabs that owe nothing afterwards (but the one paid with) are released as idle.
   * A settlement that fails is logged with its deadline and the command that settles the tab by
   * hand, the other tabs are still settled, and the first failure is thrown at the end.
   */
  async settle(opts: SettleOptions = { through: 'previous' }): Promise<Settlement | null> {
    const o = this.#o;
    try {
      await this.#start();
      await this.#claim();
    } catch (e) {
      o.log?.('warn', 'the tab records could not be read or a tab attached; held tabs are settled, the rest is tried again on the next settlement', { error: errorText(e) });
    }
    let first: Settlement | null = null;
    let failure: unknown = null;
    for (const tab of this.heldTabs()) {
      const at = this.#now();
      // Nothing receipted beyond what was settled: no chain read on every tick while idle.
      if (tab.status().outstanding === 0n) {
        this.#clear(tab, at);
        continue;
      }
      // A settlement can take minutes (closes, then the sponsored reconcile): the hold is renewed
      // first, so no other proxy takes the tab over meanwhile.
      await this.#renew();
      try {
        const s = await tab.settle(opts);
        this.#clear(tab, at);
        if (s !== null) o.log?.('info', 'tab settled', { tabId: tab.tabId.toString(), cycle: s.cycle, amount: s.amount.toString(), acked: s.acked, txHash: s.txHash, status: tab.view.status });
        first ??= s;
      } catch (e) {
        failure ??= e;
        const d = this.#deadline(tab, this.#now());
        o.log?.('error', 'settlement failed; settle the tab before its grace period ends', {
          tabId: tab.tabId.toString(),
          through: opts.through === 'current' ? 'current' : 'previous',
          cycle: d.cycle,
          settleBy: new Date(d.settleBy).toISOString(),
          error: errorText(e),
          ...(o.settleCommand === undefined ? {} : { command: o.settleCommand(tab.tabId, 'previous') }),
        });
      }
      if (tab.view.status === 'Closed') await this.#drop(tab.tabId).catch(() => undefined);
    }
    await this.#releaseIdle();
    if (failure !== null) throw failure;
    return first;
  }

  /**
   * Releases this proxy's hold on its tabs (at exit): the next proxy to run claims and settles the
   * ones that may still owe; the ones that owe nothing are released as idle, for a proxy to pay with.
   */
  async release(): Promise<void> {
    const free = new Set([...this.#held.values()].filter(idle).map((t) => t.tabId));
    await this.#o.records.change(this.#key, (r) => {
      r.tabs = r.tabs.map((t) => {
        if (t.holder !== this.#pid) return t;
        return free.has(t.tabId) ? { tabId: t.tabId, sellerToken: t.sellerToken, holder: null, idle: true as const } : { ...t, holder: null };
      });
    });
  }
}
