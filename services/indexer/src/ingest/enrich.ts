/**
 * Chain reads that turn tab_bureau's id-only events into records: the seller, line and tab views and
 * the standing (standingOf, capOf) of every key a block touched, all read at the end of that block.
 * Ids come from the events and from the parameters of the bureau call (closeTab, raiseLimit,
 * clearFlag, resolveDefault and pruneExpired change state without naming it in an event).
 */
import {
  BUREAU_ENTRYPOINTS,
  decodeClearFlagParams,
  decodeIdParams,
  decodePruneExpiredParams,
  decodeRaiseLimitParams,
  decodeReportDefaultParams,
  decodeResolveDefaultParams,
  decodeSettleTabParams,
  type LineView,
  type SellerView,
  type Standing,
  type StandingKey,
  type TabView,
} from '@opentab/codec';
import type { BureauReader } from '../bureau/reader.js';
import { accountKey, formatStandingKey } from '../bureau/views.js';
import { messageOf } from '../log.js';
import { type BureauCall, type DecodedTx, EventDecodeError } from './decode.js';
import type { FetchedBlock } from './fetch.js';

export interface StandingSnapshot {
  readonly key: StandingKey;
  readonly standing: Standing;
  /** capOf(key, tier), or null when the key's tier is unknown. */
  readonly cap: bigint | null;
  readonly tier: number | null;
}

export interface BlockEnrichment {
  readonly sellers: ReadonlyMap<bigint, SellerView>;
  readonly lines: ReadonlyMap<bigint, LineView>;
  readonly tabs: ReadonlyMap<bigint, TabView>;
  /** By standing-key text. */
  readonly standing: ReadonlyMap<string, StandingSnapshot>;
  /**
   * Standing keys each transaction's bureau call acted on without naming them in an event:
   * clearFlag and pruneExpired parameters, and the keys of the line a resolveDefault resolved.
   */
  readonly callKeys: ReadonlyMap<string, readonly StandingKey[]>;
}

export const EMPTY_ENRICHMENT: BlockEnrichment = {
  sellers: new Map(),
  lines: new Map(),
  tabs: new Map(),
  standing: new Map(),
  callKeys: new Map(),
};

/** Looks up a known line's tier for a subject key (from the database). */
export type TierLookup = (keyText: string) => Promise<number | null>;

interface Ids {
  sellers: Set<bigint>;
  lines: Set<bigint>;
  tabs: Set<bigint>;
  keys: Map<string, StandingKey>;
  callKeys: Map<string, StandingKey[]>;
  /** resolveDefault transactions and the tab they resolve (its line's keys are cleared). */
  resolved: Map<string, bigint>;
}

function decodeCall<T>(call: BureauCall, txHash: string, decode: (b: Uint8Array) => T): T {
  try {
    return decode(call.parameter);
  } catch (e) {
    throw new EventDecodeError(`tx ${txHash}: undecodable ${call.entrypoint} parameter: ${messageOf(e)}`);
  }
}

/** Ids named by a successful bureau call's parameters. */
function callIds(d: DecodedTx, ids: Ids): void {
  const call = d.bureauCall;
  if (call === null || d.tx.kind !== 'update') return;
  const h = d.tx.hash;
  const keys: StandingKey[] = [];
  switch (call.entrypoint) {
    case BUREAU_ENTRYPOINTS.settleTab:
      ids.tabs.add(decodeCall(call, h, decodeSettleTabParams).close.tabId);
      break;
    case BUREAU_ENTRYPOINTS.reportDefault:
      ids.tabs.add(decodeCall(call, h, decodeReportDefaultParams).tabId);
      break;
    case BUREAU_ENTRYPOINTS.closeTab:
      ids.tabs.add(decodeCall(call, h, decodeIdParams));
      break;
    case BUREAU_ENTRYPOINTS.closeLine:
      ids.lines.add(decodeCall(call, h, decodeIdParams));
      break;
    case BUREAU_ENTRYPOINTS.raiseLimit:
      ids.tabs.add(decodeCall(call, h, decodeRaiseLimitParams).tabId);
      break;
    case BUREAU_ENTRYPOINTS.resolveDefault: {
      const tabId = decodeCall(call, h, decodeResolveDefaultParams).tabId;
      ids.tabs.add(tabId);
      ids.resolved.set(h, tabId);
      break;
    }
    case BUREAU_ENTRYPOINTS.clearFlag:
      keys.push(decodeCall(call, h, decodeClearFlagParams).key);
      break;
    case BUREAU_ENTRYPOINTS.pruneExpired:
      keys.push(...decodeCall(call, h, decodePruneExpiredParams));
      break;
    default:
      break;
  }
  if (keys.length > 0) {
    ids.callKeys.set(h, keys);
    for (const k of keys) ids.keys.set(formatStandingKey(k), k);
  }
}

function eventIds(d: DecodedTx, ids: Ids): void {
  for (const ev of d.events) {
    if (ev.source !== 'bureau') continue;
    const e = ev.event;
    switch (e.type) {
      case 'SellerRegistered':
        ids.sellers.add(e.tokenId);
        break;
      case 'LineOpened':
      case 'CapStepped':
      case 'LineClosed':
        ids.lines.add(e.lineId);
        break;
      case 'TabOpened':
        ids.tabs.add(e.tabId);
        ids.lines.add(e.lineId);
        ids.sellers.add(e.sellerToken);
        break;
      case 'TabSettled':
      case 'DefaultReported':
      case 'DefaultCured':
      case 'TabClosed':
        ids.tabs.add(e.tabId);
        break;
      case 'FlagCleared':
      case 'ParamsChanged':
        break;
    }
  }
}

/** The standing keys a line answers for: its own key and, for T1/T2, the owner's account key. */
export function lineKeys(line: LineView): StandingKey[] {
  return line.tier === 0 ? [line.standingKey] : [line.standingKey, accountKey(line.owner)];
}

/** Reads every record the block's bureau activity touched, at the end of the block. */
export async function enrichBlock(fb: FetchedBlock, reader: BureauReader, tierOf: TierLookup): Promise<BlockEnrichment> {
  const ids: Ids = { sellers: new Set(), lines: new Set(), tabs: new Set(), keys: new Map(), callKeys: new Map(), resolved: new Map() };
  for (const d of fb.txs) {
    eventIds(d, ids);
    callIds(d, ids);
  }
  if (ids.sellers.size + ids.lines.size + ids.tabs.size + ids.keys.size === 0) return EMPTY_ENRICHMENT;

  const tabs = new Map<bigint, TabView>();
  for (const id of ids.tabs) {
    const view = await reader.tabOf(id, fb.hash);
    if (view === null) continue;
    tabs.set(id, view);
    ids.lines.add(view.lineId);
  }
  const lines = new Map<bigint, LineView>();
  for (const id of ids.lines) {
    const view = await reader.lineOf(id, fb.hash);
    if (view === null) continue;
    lines.set(id, view);
    for (const k of lineKeys(view)) ids.keys.set(formatStandingKey(k), k);
  }
  for (const [txHash, tabId] of ids.resolved) {
    const tab = tabs.get(tabId);
    const line = tab === undefined ? undefined : lines.get(tab.lineId);
    if (line !== undefined) ids.callKeys.set(txHash, lineKeys(line));
  }
  const sellers = new Map<bigint, SellerView>();
  for (const id of ids.sellers) {
    const view = await reader.sellerOf(id, fb.hash);
    if (view !== null) sellers.set(id, view);
  }
  const standing = new Map<string, StandingSnapshot>();
  for (const [text, key] of ids.keys) {
    let tier: number | null = key.kind === 'account' ? 0 : null;
    if (tier === null) {
      const line = [...lines.values()].find((l) => formatStandingKey(l.standingKey) === text);
      tier = line?.tier ?? (await tierOf(text));
    }
    const s = await reader.standingOf(key, fb.hash);
    const cap = tier === null ? null : await reader.capOf(key, tier, fb.hash);
    standing.set(text, { key, standing: s, cap, tier });
  }
  return { sellers, lines, tabs, standing, callKeys: ids.callKeys };
}
