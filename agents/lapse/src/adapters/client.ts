/**
 * {@link LapseTabs} over @opentab/client: the seller's 402 offer (`discover`), the handshake and an
 * agent-sent sponsored `openTab`, or `attach` after a restart. The client's `Tab` is the
 * {@link LapseTab}: keyd signs every voucher and close, and settleTab goes through the
 * facilitator's `/redeem`.
 */
import type { OpenTabClient } from '@opentab/client';
import type { LapseTab, LapseTabs } from '../ports.js';

export interface ClientTabsOptions {
  readonly client: Pick<OpenTabClient, 'discover' | 'openTab' | 'attach'>;
  /** A priced seller URL whose 402 carries the ccd-tab/v1 offer. */
  readonly offerUrl: string;
  /** How the offer is asked for (default GET; POST sends `{}`). */
  readonly offerMethod?: 'GET' | 'POST';
  /** Meter's seller token; the offer must name it. */
  readonly sellerToken: bigint;
  /** Proposed tab limit (microCCD), cycle length and lanes. */
  readonly limit: bigint;
  readonly cycleMs: bigint;
  readonly maxLanes: number;
}

export function clientTabs(o: ClientTabsOptions): LapseTabs {
  const offer = async () => {
    const found = await o.client.discover(o.offerUrl, o.offerMethod === undefined ? {} : { method: o.offerMethod });
    if (found.sellerToken !== o.sellerToken) throw new Error(`the offer names seller ${found.sellerToken}, not the configured ${o.sellerToken}`);
    return found;
  };
  return {
    async openTab(): Promise<LapseTab> {
      const found = await offer();
      const { tab } = await o.client.openTab({
        url: o.offerUrl,
        sellerToken: o.sellerToken,
        payTo: found.payTo,
        limit: o.limit,
        cycleMs: o.cycleMs,
        maxLanes: o.maxLanes,
        maxPricePerCall: found.maxPricePerCall,
      });
      return tab;
    },
    async attach(tabId: bigint): Promise<LapseTab> {
      const found = await offer();
      return o.client.attach(tabId, { url: o.offerUrl, maxPricePerCall: found.maxPricePerCall });
    },
  };
}
