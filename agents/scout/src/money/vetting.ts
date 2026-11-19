/**
 * Seller vetting before any payment: the registry agent must be Active with an agentWallet that is
 * not its owner account, every accept in the seller's 402 must pay that wallet, the tab accept must
 * name this seller's token, and the owner's payment standing must not be flagged. Unreadable
 * standing fails closed.
 */
import { IndexerApiError } from '@opentab/indexer-client';
import type { SellerConfig } from '../config.js';
import type { ChainReader, IndexerPort } from '../ports.js';
import type { SellerOffer } from './offers.js';
import type { VetResult } from './policy.js';

export interface VetDeps {
  readonly chain: ChainReader;
  readonly indexer: IndexerPort;
  readonly now: () => number;
}

/** Vets `seller` and its `offer`. Never throws: read failures become reasons. */
export async function vetSeller(seller: SellerConfig, offer: SellerOffer, deps: VetDeps): Promise<VetResult> {
  const reasons: string[] = [];
  let agent;
  try {
    agent = await deps.chain.agentOf(seller.token);
  } catch {
    return { ok: false, reasons: ['chain_unavailable: agentOf could not be read'], wallet: null, owner: null, registered: false };
  }
  if (agent === null) return { ok: false, reasons: ['agent_not_found'], wallet: null, owner: null, registered: false };
  const wallet = agent.agentWallet;
  const owner = agent.ownerAccount;
  if (agent.status !== 'Active') reasons.push('agent_revoked');
  if (wallet === null) reasons.push('no_agent_wallet');
  else if (wallet === owner) reasons.push('wallet_is_owner');
  if (offer.tab !== null && offer.tab.payTo !== wallet) reasons.push('tab_pay_to_not_registry_wallet');
  if (offer.tab !== null && offer.tab.sellerToken !== seller.token) reasons.push('tab_names_another_seller');
  if (offer.exact !== null && offer.exact.payTo !== wallet) reasons.push('exact_pay_to_not_registry_wallet');

  let registered = false;
  try {
    const record = await deps.indexer.seller(seller.token);
    registered = record.view.wallet === wallet;
    if (!registered) reasons.push('bureau_wallet_differs');
  } catch (e) {
    if (!(e instanceof IndexerApiError && e.status === 404)) reasons.push('seller_record_unavailable');
  }
  try {
    const standing = await deps.indexer.standing(owner);
    if (standing.flagUntil !== null && Date.parse(standing.flagUntil) > deps.now()) reasons.push('owner_flagged');
  } catch (e) {
    if (!(e instanceof IndexerApiError && e.status === 404)) reasons.push('standing_unavailable');
  }
  return { ok: reasons.length === 0, reasons, wallet, owner, registered };
}
