/**
 * Redemption: once per cycle the buyer's wallet sends one sponsored `tab_bureau.settleTab` that
 * attaches exactly the CCD due and forwards it to the tab's snapshot seller wallet in the same
 * transaction (spec/ccd-tab-v1.md §3.7; the facilitator's `POST /redeem`, services/facilitator/API.md).
 *
 * In x402 terms this is a facilitator `settle` of a `{ type: "redeem", tabId, transaction }`
 * payload. {@link x402Redeemer} lets @opentab/client's `SponsoredSender` route its redemptions
 * through any x402 facilitator that registers this scheme.
 */
import { AccountTransactionType, AccountTransactionV1, Parameter, ReceiveName } from '@concordium/web-sdk';
import { ClientError, type ClientChain, type FacilitatorPort, type RedeemResult } from '@opentab/client';
import {
  accountAddressToBase58,
  BUREAU_CONTRACT_NAME,
  type ContractAddress,
  decodeSettleTabParams,
  fromHex,
  type SettleTabParams,
  type TabView,
} from '@opentab/codec';
import type { FacilitatorClient } from '@x402/core/server';
import type { Network, PaymentPayload, PaymentRequirements } from '@x402/core/types';
import { BATCH_SETTLEMENT, CCD_ASSET, CCD_TAB_BINDING, REDEEM_PAYLOAD_TYPE, SETTLEMENT_PENDING } from '../constants.js';
import type { RedeemPayload } from '../types.js';

/** The facilitator's `/redeem` contract (@opentab/client's `HttpFacilitator` implements it). */
export type RedeemPort = Pick<FacilitatorPort, 'redeem'>;

/** The fields of a redemption transaction the binding checks. */
export interface DecodedRedeem {
  /** Base58check sender (the buyer wallet, or the line owner). */
  readonly sender: string;
  /** Base58check sponsor named in the header, null when unsponsored. */
  readonly sponsor: string | null;
  readonly contract: ContractAddress;
  /** `tab_bureau.<entrypoint>` */
  readonly receiveName: string;
  /** Attached microCCD. */
  readonly amount: bigint;
  readonly params: SettleTabParams;
}

/** Decodes the `/redeem` wire form (hex of web-sdk 12 `AccountTransactionV1.serialize`). Throws on anything else. */
export function decodeRedeemTransaction(hex: string): DecodedRedeem {
  const bytes = fromHex(hex);
  const copy = new Uint8Array(bytes.length);
  copy.set(bytes);
  const tx = AccountTransactionV1.deserialize(copy.buffer);
  if (tx.payload.type !== AccountTransactionType.Update) throw new Error('not a contract update');
  return {
    sender: tx.header.sender.address,
    sponsor: tx.header.sponsor?.address ?? null,
    contract: { index: tx.payload.address.index, subindex: tx.payload.address.subindex },
    receiveName: ReceiveName.toString(tx.payload.receiveName),
    amount: tx.payload.amount.microCcdAmount,
    params: decodeSettleTabParams(Uint8Array.from(Parameter.toBuffer(tx.payload.message))),
  };
}

/** `tab_bureau.settleTab` */
export const SETTLE_TAB = `${BUREAU_CONTRACT_NAME}.settleTab`;

/**
 * The amount `settleTab` must attach for `close` (spec §3.7): Σ over lanes of the larger of the
 * recorded and stated `charged_cumulative`, minus `settled_total`. Null when the close states a
 * lane out of range, regresses one, or its `total` is not that sum.
 */
export function amountDue(tab: Pick<TabView, 'lanes' | 'maxLanes' | 'settledTotal'>, close: SettleTabParams['close']): bigint | null {
  const lanes = tab.lanes.map((l) => l.chargedCumulative);
  let previous = -1;
  for (const st of close.lanes) {
    const recorded = tab.lanes[st.lane];
    if (st.lane <= previous || st.lane >= tab.maxLanes || recorded === undefined) return null;
    if (st.seq < recorded.seq || st.chargedCumulative < recorded.chargedCumulative) return null;
    previous = st.lane;
    lanes[st.lane] = st.chargedCumulative;
  }
  const total = lanes.reduce((a, b) => a + b, 0n);
  return total === close.total && total >= tab.settledTotal ? total - tab.settledTotal : null;
}

/** The requirement a redemption settles against: the amount due, to the tab's snapshot seller wallet. */
export function redeemRequirements(o: { network: Network; bureau: ContractAddress; payTo: string; amount: bigint }): PaymentRequirements {
  return {
    scheme: BATCH_SETTLEMENT,
    network: o.network,
    asset: CCD_ASSET,
    amount: o.amount.toString(),
    payTo: o.payTo,
    maxTimeoutSeconds: 300,
    extra: { binding: CCD_TAB_BINDING, bureau: { index: o.bureau.index.toString(), subindex: o.bureau.subindex.toString() } },
  };
}

export interface X402RedeemerOptions {
  /** An x402 facilitator (HTTP or local) that registers the batch-settlement facilitator scheme. */
  readonly facilitator: Pick<FacilitatorClient, 'settle'>;
  readonly network: Network;
  readonly bureau: ContractAddress;
  /** Reads the tab for its snapshot seller wallet (the requirement's `payTo`). */
  readonly chain: Pick<ClientChain, 'tabOf'>;
}

/**
 * A {@link RedeemPort} that redeems through x402 facilitator `settle`. A `settlement_pending`
 * answer becomes `finalization_timeout`, which `SponsoredSender` resends unchanged (the
 * facilitator is idempotent on the transaction).
 */
export function x402Redeemer(o: X402RedeemerOptions): RedeemPort {
  return {
    async redeem(tabId: bigint, transaction: string): Promise<RedeemResult> {
      let amount: bigint;
      try {
        amount = decodeRedeemTransaction(transaction).amount;
      } catch (e) {
        throw new ClientError('invalid_transaction', `not a redemption transaction: ${(e as Error).message}`);
      }
      const tab = await o.chain.tabOf(tabId);
      if (tab === null) throw new ClientError('tab_not_found', `tab ${tabId} does not exist`);
      const requirements = redeemRequirements({ network: o.network, bureau: o.bureau, payTo: accountAddressToBase58(tab.sellerWallet), amount });
      const payload: RedeemPayload = { type: REDEEM_PAYLOAD_TYPE, tabId: tabId.toString(), transaction };
      const paymentPayload: PaymentPayload = { x402Version: 2, accepted: requirements, payload: { ...payload } };
      const res = await o.facilitator.settle(paymentPayload, requirements);
      if (!res.success) {
        const code = res.errorReason === SETTLEMENT_PENDING ? 'finalization_timeout' : (res.errorReason ?? 'redeem_failed');
        throw new ClientError(code, res.errorMessage ?? code, { details: { txHash: res.transaction } });
      }
      const blockHash = res.extra?.['blockHash'];
      if (typeof blockHash !== 'string' || res.amount === undefined || !/^(0|[1-9][0-9]*)$/.test(res.amount)) {
        throw new ClientError('malformed_response', 'the facilitator settled without blockHash or amount');
      }
      return { txHash: res.transaction, blockHash, amount: BigInt(res.amount) };
    },
  };
}
