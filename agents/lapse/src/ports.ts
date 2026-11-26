/**
 * Ports: the tab Lapse calls and settles through, and the chain reads it makes without contacting
 * the seller. `adapters/client.ts` implements the tab ports with @opentab/client (keyd signs every
 * voucher and close; the buyer wallet sends settleTab through the facilitator) and `main.ts` the
 * chain port over gRPC; tests use fakes.
 */
import type { Standing, TabView } from '@opentab/codec';

/** The part of @opentab/client's `Settlement` Lapse reports. */
export interface CureSettlement {
  readonly cycle: number;
  readonly amount: bigint;
  readonly total: bigint;
  readonly acked: boolean;
  readonly txHash: string;
}

/** One lane's last verified receipt (the part of @opentab/client's `TabStatus` lanes Lapse reads). */
export interface LaneStatus {
  readonly lane: number;
  readonly seq: bigint;
  readonly cumulative: bigint;
}

/** The part of @opentab/client's `Tab` Lapse uses. */
export interface LapseTab {
  readonly tabId: bigint;
  /** The tab as last read from the chain. */
  readonly view: TabView;
  /** Pays one request with a voucher (no chain transaction). */
  fetch(url: string): Promise<Response>;
  status(): {
    readonly receiptedTotal: bigint;
    readonly settledTotal: bigint;
    readonly outstanding: bigint;
    readonly calls: number;
    readonly lanes: readonly LaneStatus[];
  };
  refresh(): Promise<TabView>;
  /** One sponsored settleTab; null when nothing is due. Only the cure calls it. */
  settle(opts: { readonly through: 'current' }): Promise<CureSettlement | null>;
}

/** Opens Lapse's tab with Meter (handshake + openTab), or attaches to it after a restart. */
export interface LapseTabs {
  openTab(): Promise<LapseTab>;
  attach(tabId: bigint): Promise<LapseTab>;
}

/** The standing a seller reads for Lapse's line: its standing key's, and the owner account's for a T1/T2 line. */
export interface LineStanding {
  readonly own: Standing;
  /** The linked owner-account standing of a T1/T2 line; null for a T0 line (its key is the owner account). */
  readonly linked: Standing | null;
}

/** Chain reads that need no seller: the drill's previous tab and the line owner's flag. */
export interface LapseChain {
  /** tab_bureau `tabOf`; null when the tab does not exist. */
  tabOf(tabId: bigint): Promise<TabView | null>;
  /** The standing of Lapse's line (`LINE_ID`). Throws when the line does not exist. */
  lineStanding(): Promise<LineStanding>;
}
