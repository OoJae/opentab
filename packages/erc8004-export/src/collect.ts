/**
 * Collects the tab_bureau events a buyer's standing is computed from, at the end of a window.
 *
 * The node is the source of truth; the indexer only locates transactions:
 *
 * 1. L(B): every line, read with `lineOf` at the window's end block (line ids are sequential), kept
 *    when its `buyer_token` is B. T(B,*): every tab, read with `tabOf` there, kept when its line is
 *    in L(B). Both lists come from the node alone.
 * 2. For each tab in T(B,*), the indexer names the transactions that touched it; each one is read
 *    from the node, must be finalized and successful, and only the events the node returns are used.
 * 3. The tab views cross-check the located events: a tab's last settled cycle and time must be a
 *    located `TabSettled`, and a Defaulted tab must have an uncured located `DefaultReported`. A
 *    mismatch means the indexer missed something, and is reported as a problem (the export stops).
 */
import type { StandingKey, TabView } from '@opentab/codec';
import type { BlockRef, CcdReads } from './ccd.js';
import { lastBlockBefore } from './ccd.js';
import { WINDOW_MS } from './constants.js';
import type { FeedbackWindow } from './feedback.js';
import type { StandingEvent } from './standing.js';

/** Where a tab's transactions are (the indexer). Tests use a fake. */
export interface BureauEventLocator {
  /** Hashes of the transactions that logged events for `tabId`, oldest first. */
  tabTxs(tabId: bigint): Promise<readonly string[]>;
}

/** The {@link BureauEventLocator} over an indexer client (`GET /v1/bureau/tabs/:id`). */
export function indexerLocator(client: { tab(tabId: bigint): Promise<{ events: readonly { txHash: string }[] }> }): BureauEventLocator {
  return {
    async tabTxs(tabId) {
      const rec = await client.tab(tabId);
      return [...new Set(rec.events.map((e) => e.txHash))];
    },
  };
}

export interface CollectedEvents {
  readonly buyerLines: ReadonlySet<bigint>;
  /** The buyer's standing keys (one per line; usually the owner account). */
  readonly standingKeys: readonly StandingKey[];
  readonly tabs: ReadonlyMap<bigint, TabView>;
  readonly events: readonly StandingEvent[];
  /** Why the events cannot be trusted to be complete; empty when they can. */
  readonly problems: readonly string[];
  /** Node reads made (for reports). */
  readonly reads: number;
}

/** Stop scanning ids after this many absent ones in a row. */
const ABSENT_RUN = 3n;
const MAX_IDS = 100_000n;

async function scan<T>(read: (id: bigint) => Promise<T | null>): Promise<Map<bigint, T>> {
  const out = new Map<bigint, T>();
  let absent = 0n;
  for (let id = 0n; id < MAX_IDS && absent < ABSENT_RUN; id++) {
    const v = await read(id);
    if (v === null) absent++;
    else {
      absent = 0n;
      out.set(id, v);
    }
  }
  return out;
}

const standingKeyId = (k: StandingKey): string => JSON.stringify(k, (_k, v: unknown) => (v instanceof Uint8Array ? Array.from(v) : typeof v === 'bigint' ? v.toString() : v));

export async function collectStandingEvents(ccd: CcdReads, locator: BureauEventLocator, buyerToken: bigint, toBlock: BlockRef): Promise<CollectedEvents> {
  let reads = 0;
  const lines = await scan(async (id) => (reads++, ccd.lineOf(id, toBlock.hash)));
  const buyerLines = new Set<bigint>();
  const keys = new Map<string, StandingKey>();
  for (const [id, line] of lines) {
    if (line.buyerToken !== buyerToken) continue;
    buyerLines.add(id);
    keys.set(standingKeyId(line.standingKey), line.standingKey);
  }
  const allTabs = await scan(async (id) => (reads++, ccd.tabOf(id, toBlock.hash)));
  const tabs = new Map([...allTabs].filter(([, t]) => buyerLines.has(t.lineId)));
  const problems: string[] = [];
  const events = new Map<string, StandingEvent>();
  for (const tabId of tabs.keys()) {
    let hashes: readonly string[];
    try {
      hashes = await locator.tabTxs(tabId);
    } catch (e) {
      problems.push(`the indexer could not list tab ${tabId}'s transactions: ${(e as Error).message}`);
      continue;
    }
    for (const hash of hashes) {
      reads++;
      const tx = await ccd.bureauTx(hash);
      if (tx === null) {
        problems.push(`transaction ${hash} (tab ${tabId}) is not finalized on the node`);
        continue;
      }
      if (!tx.ok) {
        problems.push(`transaction ${hash} (tab ${tabId}) failed on chain`);
        continue;
      }
      if (tx.blockHeight > toBlock.height) continue;
      tx.events.forEach((event, index) => {
        events.set(`${tx.hash}:${index}`, { event, txHash: tx.hash, blockHash: tx.blockHash, blockHeight: tx.blockHeight, blockTime: tx.blockTime, index });
      });
    }
  }
  const list = [...events.values()];
  for (const [tabId, tab] of tabs) {
    const mine = list.filter((e) => 'tabId' in e.event && e.event.tabId === tabId);
    if (!mine.some((e) => e.event.type === 'TabOpened')) problems.push(`no TabOpened located for tab ${tabId}`);
    if (tab.lastSettledCycle !== null) {
      const last = mine.find((e) => e.event.type === 'TabSettled' && e.event.cycle === tab.lastSettledCycle && e.blockTime === tab.lastSettledAt);
      if (last === undefined) problems.push(`tab ${tabId}'s last settlement (cycle ${tab.lastSettledCycle}) was not located`);
    }
    let open = false;
    for (const e of [...mine].sort((a, b) => (a.blockHeight < b.blockHeight ? -1 : a.blockHeight > b.blockHeight ? 1 : a.index - b.index))) {
      if (e.event.type === 'DefaultReported') open = true;
      if (e.event.type === 'DefaultCured') open = false;
    }
    if ((tab.status === 'Defaulted') !== open) problems.push(`tab ${tabId} is ${tab.status} on chain, but the located events say ${open ? 'an uncured default' : 'no open default'}`);
  }
  return { buyerLines, standingKeys: [...keys.values()], tabs, events: list, problems, reads };
}

/** The 30-day window ending at `toMs`, with its boundary blocks. */
export async function windowAt(ccd: Pick<CcdReads, 'finalizedBlock' | 'blockAtHeight'>, toMs: bigint): Promise<{ window: FeedbackWindow; toBlock: BlockRef }> {
  const fromMs = toMs - WINDOW_MS;
  const toBlock = await lastBlockBefore(ccd, toMs);
  const beforeFrom = await lastBlockBefore(ccd, fromMs);
  return { window: { fromMs, toMs, fromHeight: beforeFrom.height + 1n, toHeight: toBlock.height, toBlock: toBlock.hash }, toBlock };
}

/** Problems with a claimed window's boundary blocks (empty when they are right). */
export async function checkWindowBlocks(ccd: Pick<CcdReads, 'blockAtHeight'>, w: FeedbackWindow): Promise<string[]> {
  const problems: string[] = [];
  if (w.toMs - w.fromMs !== WINDOW_MS) problems.push('the window is not 30 days');
  const to = await ccd.blockAtHeight(w.toHeight);
  if (to.hash !== w.toBlock) problems.push(`block ${w.toHeight} is ${to.hash}, not ${w.toBlock}`);
  if (to.timeMs >= w.toMs) problems.push(`block ${w.toHeight} is not before the window's end`);
  const after = await ccd.blockAtHeight(w.toHeight + 1n);
  if (after.timeMs < w.toMs) problems.push(`block ${w.toHeight + 1n} is also before the window's end`);
  const from = await ccd.blockAtHeight(w.fromHeight);
  if (from.timeMs < w.fromMs) problems.push(`block ${w.fromHeight} is before the window's start`);
  if (w.fromHeight > 0n) {
    const before = await ccd.blockAtHeight(w.fromHeight - 1n);
    if (before.timeMs >= w.fromMs) problems.push(`block ${w.fromHeight - 1n} is also in the window`);
  }
  return problems;
}
