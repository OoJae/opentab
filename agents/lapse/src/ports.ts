/**
 * Ports: the tab Lapse calls and settles through. `adapters/client.ts` implements them with
 * @opentab/client (keyd signs every voucher and close; the buyer wallet sends settleTab through
 * the facilitator); tests use fakes.
 */
import type { TabView } from '@opentab/codec';

/** The part of @opentab/client's `Settlement` Lapse reports. */
export interface CureSettlement {
  readonly cycle: number;
  readonly amount: bigint;
  readonly total: bigint;
  readonly acked: boolean;
  readonly txHash: string;
}

/** The part of @opentab/client's `Tab` Lapse uses. */
export interface LapseTab {
  readonly tabId: bigint;
  /** The tab as last read from the chain. */
  readonly view: TabView;
  /** Pays one request with a voucher (no chain transaction). */
  fetch(url: string): Promise<Response>;
  status(): { readonly receiptedTotal: bigint; readonly settledTotal: bigint; readonly outstanding: bigint; readonly calls: number };
  refresh(): Promise<TabView>;
  /** One sponsored settleTab; null when nothing is due. Only the cure calls it. */
  settle(opts: { readonly through: 'current' }): Promise<CureSettlement | null>;
}

/** Opens Lapse's tab with Meter (handshake + openTab), or attaches to it after a restart. */
export interface LapseTabs {
  openTab(): Promise<LapseTab>;
  attach(tabId: bigint): Promise<LapseTab>;
}
