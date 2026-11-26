/**
 * The room for a new tab: the largest limit `openTab` would accept on this line with this seller,
 * from fresh chain reads, before any handshake. {@link planOpenTab} runs `openTab`'s checks that
 * need no signature in the contract's order (the handshake's `checkTerms`: lanes, cycle bounds,
 * buyer tier and standing, the seller's daily new-tab budget, at most 32 open tabs a line), then
 * bounds the limit (codec `tabLimitBounds`): the seller policy's `max_tab_limit`, the line's
 * `per_seller_max` and headroom, and `per_seller_max` less the limits of the line's open tabs with
 * the same seller owner or the same seller token. Sellers with one owner share that room.
 *
 * The requested limit is a maximum: the tab opens at the smaller of it and the room, and is
 * refused (`no_room`) when the room is under the caller's minimum.
 */
import {
  bytesEqual,
  countsAgainstSeller,
  type LineView,
  type SellerView,
  type Standing,
  type StandingKey,
  type TabLimitBounds,
  tabLimitBounds,
  type TabView,
} from '@opentab/codec';
import { checkTerms, type TermsProblemCode } from '@opentab/handshake';
import { ClientError } from './errors.js';

/** The chain state the room of a new tab depends on, as the views return it. */
export interface OpenTabFacts {
  readonly lineId: bigint;
  readonly line: LineView;
  readonly sellerToken: bigint;
  /** `sellerOf(sellerToken)`: the contract compares its `owner` and caps the limit at its policy. */
  readonly seller: SellerView;
  /** `standingOf(line.standingKey)`: its `k` is what the seller's `min_buyer_k` is compared with. */
  readonly lineStanding: Standing;
  /** The line's open tabs that `tabOf` returned (the contract skips the others too). */
  readonly openTabs: readonly { readonly tabId: bigint; readonly view: TabView }[];
  /** The time the plan is judged at (ms), for the daily budget. */
  readonly nowMs: bigint;
}

export interface OpenTabAsk {
  /** The most the tab may hold, microCCD. */
  readonly limit: bigint;
  /** The smallest tab worth opening, microCCD: less room than this is refused. */
  readonly minLimit: bigint;
  readonly cycleMs: bigint;
  readonly maxLanes: number;
}

/** An open tab of the line that counts against the seller's per-seller room. */
export interface CountedTab {
  readonly tabId: bigint;
  readonly sellerToken: bigint;
  readonly limit: bigint;
  readonly sameOwner: boolean;
  readonly sameToken: boolean;
}

/** Why a tab cannot be opened: a `checkTerms` code, or `no_room` (the limit bound). */
export type OpenTabRefusal = Exclude<TermsProblemCode, 'limit_out_of_range'> | 'no_room';

export type OpenTabPlan =
  | { readonly ok: true; readonly limit: bigint; readonly bounds: TabLimitBounds; readonly counted: readonly CountedTab[] }
  | {
      readonly ok: false;
      readonly code: OpenTabRefusal;
      readonly message: string;
      readonly bounds: TabLimitBounds;
      readonly counted: readonly CountedTab[];
    };

/** Whether and how large a tab can be opened now (see the module comment). */
export function planOpenTab(f: OpenTabFacts, ask: OpenTabAsk): OpenTabPlan {
  if (ask.limit <= 0n) throw new RangeError('limit must be positive');
  // The tabs `tabLimitBounds` counts (codec `countsAgainstSeller`), and why each one counts.
  const counted: CountedTab[] = [];
  for (const { tabId, view } of f.openTabs) {
    if (!countsAgainstSeller(view, f.seller.owner, f.sellerToken)) continue;
    counted.push({ tabId, sellerToken: view.sellerToken, limit: view.limit, sameOwner: bytesEqual(view.sellerOwner, f.seller.owner), sameToken: view.sellerToken === f.sellerToken });
  }
  const bounds = tabLimitBounds({
    line: f.line,
    policyMax: f.seller.policy.maxTabLimit,
    sellerOwner: f.seller.owner,
    sellerToken: f.sellerToken,
    otherTabs: f.openTabs.map((t) => t.view),
  });
  const limit = ask.limit < bounds.ceiling ? ask.limit : bounds.ceiling;
  const no = (code: OpenTabRefusal, message: string): OpenTabPlan => ({ ok: false, code, message, bounds, counted });
  // checkTerms ends with the limit bound less the per-seller sum; the room check below covers it
  // with the sum (its limit_out_of_range can only mean a room of 0 here).
  const problem = checkTerms({ terms: { limit, cycleMs: ask.cycleMs, maxLanes: ask.maxLanes }, line: f.line, lineStanding: f.lineStanding, seller: f.seller, nowMs: f.nowMs });
  if (problem !== null && problem.code !== 'limit_out_of_range') {
    return no(problem.code, `seller ${f.sellerToken} on line ${f.lineId}: ${problem.message}`);
  }
  if (bounds.ceiling === 0n || bounds.ceiling < ask.minLimit) {
    return no('no_room', describeRoom(f, ask.minLimit, bounds, counted));
  }
  return { ok: true, limit, bounds, counted };
}

function describeTab(t: CountedTab): string {
  const why = t.sameOwner && t.sameToken ? 'same seller' : t.sameOwner ? 'same owner' : 'same token';
  return `tab ${t.tabId} (seller ${t.sellerToken}, ${why}) ${t.limit}`;
}

/** The refusal message: the room, the minimum, each bound and the tabs counted against the seller. */
function describeRoom(f: OpenTabFacts, minLimit: bigint, b: TabLimitBounds, counted: readonly CountedTab[]): string {
  const tabs = counted.length === 0 ? 'none' : counted.map(describeTab).join(', ');
  return (
    `line ${f.lineId} has room for at most ${b.ceiling} microCCD with seller ${f.sellerToken}, under the minimum ${minLimit}: ` +
    `policy max_tab_limit ${b.policyMax}, per_seller_max ${b.perSellerMax}, ` +
    `line headroom ${b.lineHeadroom} (line_limit ${f.line.lineLimit} less open_total ${f.line.openTotal}), ` +
    `per-seller room ${b.perSellerRoom} (per_seller_max less ${b.exposure} on the open tabs counted against the seller: ${tabs})`
  );
}

/** A refused plan as a ClientError; its details hold every bound (decimal microCCD) and counted tab. */
export function openTabRefused(f: OpenTabFacts, minLimit: bigint, plan: Extract<OpenTabPlan, { ok: false }>): ClientError {
  const b = plan.bounds;
  return new ClientError(plan.code, plan.message, {
    details: {
      lineId: f.lineId.toString(),
      sellerToken: f.sellerToken.toString(),
      room: b.ceiling.toString(),
      minLimit: minLimit.toString(),
      policyMax: b.policyMax.toString(),
      perSellerMax: b.perSellerMax.toString(),
      lineHeadroom: b.lineHeadroom.toString(),
      exposure: b.exposure.toString(),
      perSellerRoom: b.perSellerRoom.toString(),
      counted: plan.counted.map((t) => ({ tabId: t.tabId.toString(), sellerToken: t.sellerToken.toString(), limit: t.limit.toString(), sameOwner: t.sameOwner, sameToken: t.sameToken })),
    },
  });
}

/** The reads a room needs: the bureau views of the buyer client and the handshake. */
export interface OpenTabReads {
  lineOf(lineId: bigint): Promise<LineView | null>;
  tabOf(tabId: bigint): Promise<TabView | null>;
  sellerOf(tokenId: bigint): Promise<SellerView | null>;
  standingOf(key: StandingKey): Promise<Standing>;
}

/** A read that failed for any other reason than a ClientError becomes `chain_unavailable`. */
async function read<T>(what: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (e) {
    throw e instanceof ClientError ? e : new ClientError('chain_unavailable', `${what} could not be read`, { cause: e });
  }
}

/**
 * Reads the facts of a new tab on `lineId` with `sellerToken`: the line and the seller record
 * together, then the line's standing and each open tab one at a time (a line holds at most 32).
 * Throws `line_not_found` or `seller_not_registered` when a record is missing.
 */
export async function readOpenTabFacts(reads: OpenTabReads, lineId: bigint, sellerToken: bigint, nowMs: bigint): Promise<OpenTabFacts> {
  const [line, seller] = await Promise.all([read('lineOf', () => reads.lineOf(lineId)), read('sellerOf', () => reads.sellerOf(sellerToken))]);
  if (line === null) throw new ClientError('line_not_found', `line ${lineId} does not exist`);
  if (seller === null) throw new ClientError('seller_not_registered', `seller ${sellerToken} is not registered in the bureau`);
  const lineStanding = await read('standingOf', () => reads.standingOf(line.standingKey));
  const openTabs: { tabId: bigint; view: TabView }[] = [];
  for (const tabId of line.openTabs) {
    const view = await read(`tabOf(${tabId})`, () => reads.tabOf(tabId));
    if (view !== null) openTabs.push({ tabId, view });
  }
  return { lineId, line, sellerToken, seller, lineStanding, openTabs, nowMs };
}
