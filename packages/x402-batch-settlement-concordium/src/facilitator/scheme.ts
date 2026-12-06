/**
 * The facilitator side of `batch-settlement` on Concordium as an x402 `SchemeNetworkFacilitator`.
 *
 * - `verify` of a voucher payload runs the checks that need no seller receipts: domain, freshness
 *   (at most 120 s old, at most 15 s ahead), the tab is with the requirement's seller and the lane
 *   exists, the signature verifies against the line's pinned CIS-8 session key, the voucher is dated
 *   before the tab's credit stops (close_requested_at, valid_until), `max_price` covers the amount,
 *   and `check_spend` is Go for at least this lane's total. Lane continuity, idempotency and PastDue need the seller's
 *   receipts, so the seller (the resource server scheme over @opentab/seller) decides those; a
 *   valid answer here is not admission.
 * - `settle` never moves value for a voucher (value moves at redemption). It settles
 *   `{ type: "redeem", tabId, transaction }`: a buyer-signed sponsored `tab_bureau.settleTab`,
 *   checked here and forwarded to the facilitator's `/redeem`, which co-signs as sponsor, submits
 *   and waits for finalization. The CCD goes to the tab's snapshot seller wallet in that same
 *   transaction; `transaction` in the result is its hash.
 */
import { ClientError } from '@opentab/client';
import {
  accountAddressToBase58,
  bytesEqual,
  caip2FromGenesis,
  type ContractAddress,
  contractAddressEqual,
  sessionKeyScheme,
  sha256,
  toHex,
  verifySessionSignature,
} from '@opentab/codec';
import { type BureauPort, DEFAULT_MAX_FUTURE_SKEW_MS, parseTabPayment, SellerError, snakeCase, SpendGate } from '@opentab/seller';
import type { FacilitatorContext, Network, PaymentPayload, PaymentRequirements, SchemeNetworkFacilitator, SettleResponse, VerifyResponse } from '@x402/core/types';
import { BATCH_SETTLEMENT, CCD_ASSET, CCD_TAB_BINDING, CONCORDIUM_CAIP_FAMILY, SETTLEMENT_PENDING } from '../constants.js';
import { BindingError, isRedeemPayload, parseBatchRequirement, parseRedeemPayload, u64String } from '../types.js';
import { amountDue, type DecodedRedeem, decodeRedeemTransaction, type RedeemPort, SETTLE_TAB } from './redeem.js';

export interface BatchSettlementFacilitatorOptions {
  /** Chain genesis (32 bytes): the network is `ccd:` + its first 16 bytes. */
  readonly genesis: Uint8Array;
  /** The `tab_bureau` instance. */
  readonly bureau: ContractAddress;
  /**
   * `tab_bureau` views (@opentab/seller's `GrpcBureauReader`, or a fake): voucher and redemption
   * checks. Without them every voucher is invalid (`views_unavailable`) and every redemption refused.
   */
  readonly views?: BureauPort;
  /** The facilitator's `/redeem` (@opentab/client's `HttpFacilitator`). Without it, `settle` refuses. */
  readonly redeem?: RedeemPort;
  /**
   * The facilitator's sponsor accounts (base58check): listed in `/supported`, and a redemption must
   * name one of them as sponsor. Without any, every redemption is refused (`not_sponsored`).
   */
  readonly signers?: readonly string[];
  readonly now?: () => number;
  /** Largest accepted `now - issued_at`. Default 120 s, as the seller's. */
  readonly maxClockSkewMs?: number;
  /**
   * Largest accepted `issued_at - now`. Default 15 s, as the seller's (@opentab/seller
   * `DEFAULT_MAX_FUTURE_SKEW_MS`), and never more than `maxClockSkewMs`: the contract counts calls
   * only up to 60 s after a tab's credit stops.
   */
  readonly maxFutureSkewMs?: number;
}

type Checked<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly reason: string; readonly message: string };

const fail = (reason: string, message: string): { ok: false; reason: string; message: string } => ({ ok: false, reason, message });

export class BatchSettlementConcordiumFacilitatorScheme implements SchemeNetworkFacilitator {
  readonly scheme = BATCH_SETTLEMENT;
  readonly caipFamily = CONCORDIUM_CAIP_FAMILY;
  readonly network: Network;
  readonly #o: BatchSettlementFacilitatorOptions;
  readonly #gate: SpendGate | null;
  readonly #now: () => number;

  constructor(opts: BatchSettlementFacilitatorOptions) {
    if (opts.genesis.length !== 32) throw new RangeError('genesis must be 32 bytes');
    this.#o = opts;
    this.network = caip2FromGenesis(opts.genesis) as Network;
    this.#now = opts.now ?? Date.now;
    this.#gate = opts.views === undefined ? null : new SpendGate(opts.views, { now: this.#now });
  }

  /** `/supported` names the binding and the bureau instance this facilitator serves. */
  getExtra(network: Network): Record<string, unknown> | undefined {
    if (network !== this.network) return undefined;
    const b = this.#o.bureau;
    return { binding: CCD_TAB_BINDING, bureau: { index: b.index.toString(), subindex: b.subindex.toString() } };
  }

  getSigners(_network: string): string[] {
    return [...(this.#o.signers ?? [])];
  }

  async verify(payload: PaymentPayload, requirements: PaymentRequirements, _context?: FacilitatorContext): Promise<VerifyResponse> {
    const pre = this.#checkKind(payload, requirements);
    if (!pre.ok) return invalid(pre);
    if (isRedeemPayload(payload.payload)) {
      const r = await this.#checkRedeem(payload, requirements);
      return r.ok
        ? { isValid: true, payer: r.value.tx.sender, extra: { tabId: r.value.tabId.toString(), amount: r.value.tx.amount.toString() } }
        : invalid(r);
    }
    return this.#verifyVoucher(payload, requirements);
  }

  async settle(payload: PaymentPayload, requirements: PaymentRequirements, _context?: FacilitatorContext): Promise<SettleResponse> {
    const pre = this.#checkKind(payload, requirements);
    if (!pre.ok) return this.#failure(pre.reason, pre.message);
    if (!isRedeemPayload(payload.payload)) {
      return this.#failure('invalid_payload_type', 'a voucher is receipted by the seller; value moves when the buyer redeems the tab');
    }
    const checked = await this.#checkRedeem(payload, requirements);
    if (!checked.ok) return this.#failure(checked.reason, checked.message);
    const { tabId, transaction, tx } = checked.value;
    if (this.#o.redeem === undefined) return this.#failure('redeem_unavailable', 'this facilitator has no /redeem', tx.sender);
    try {
      const res = await this.#o.redeem.redeem(tabId, transaction);
      if (res.amount !== tx.amount) {
        return this.#failure('amount_mismatch', `redeemed ${res.amount}, the transaction attaches ${tx.amount}`, tx.sender, res.txHash);
      }
      return {
        success: true,
        transaction: res.txHash,
        network: this.network,
        payer: tx.sender,
        amount: res.amount.toString(),
        extra: { tabId: tabId.toString(), blockHash: res.blockHash },
      };
    } catch (e) {
      if (!(e instanceof ClientError)) throw e;
      const txHash = typeof e.details['txHash'] === 'string' ? e.details['txHash'] : '';
      // Submitted but not yet finalized: x402's non-terminal pending state; resending is idempotent.
      const reason = e.code === 'finalization_timeout' && txHash !== '' ? SETTLEMENT_PENDING : e.code;
      return this.#failure(reason, e.message, tx.sender, txHash);
    }
  }

  // -- checks -------------------------------------------------------------------

  #checkKind(payload: PaymentPayload, requirements: PaymentRequirements): Checked<null> {
    if (payload.x402Version !== 2) return fail('unsupported_version', `x402 v${payload.x402Version}`);
    if (requirements.scheme !== this.scheme) return fail('unsupported_scheme', `scheme ${requirements.scheme} is not ${this.scheme}`);
    if (requirements.network !== this.network) return fail('wrong_network', `network ${requirements.network} is not ${this.network}`);
    // The payload comes from the network: `accepted` may be missing whatever its type says.
    const accepted = payload.accepted as PaymentRequirements | undefined;
    if (accepted?.scheme !== requirements.scheme || accepted.network !== requirements.network) {
      return fail('accepted_mismatch', 'the payload accepted another scheme or network');
    }
    return { ok: true, value: null };
  }

  async #verifyVoucher(payload: PaymentPayload, requirements: PaymentRequirements): Promise<VerifyResponse> {
    let offer;
    let payment;
    try {
      offer = parseBatchRequirement(requirements, this.network, this.#o.bureau);
      payment = parseTabPayment(payload.payload);
    } catch (e) {
      if (e instanceof BindingError || e instanceof SellerError) return invalid({ reason: e.code, message: e.message });
      throw e;
    }
    const gate = this.#gate;
    if (gate === null) return invalid({ reason: 'views_unavailable', message: 'this facilitator cannot read tab_bureau' });
    const v = payment.voucher;
    if (!bytesEqual(v.genesis, this.#o.genesis) || !contractAddressEqual(v.bureau, this.#o.bureau)) {
      return invalid({ reason: 'wrong_domain', message: 'the voucher is for another chain or bureau' });
    }
    const now = BigInt(this.#now());
    const skew = BigInt(this.#o.maxClockSkewMs ?? 120_000);
    const ahead = BigInt(this.#o.maxFutureSkewMs ?? DEFAULT_MAX_FUTURE_SKEW_MS);
    if (now - v.issuedAt > skew || v.issuedAt - now > (ahead < skew ? ahead : skew)) {
      return invalid({ reason: 'voucher_stale', message: 'issued_at is too far from the clock' });
    }
    try {
      const tab = await gate.tab(v.tabId);
      if (tab === null) return invalid({ reason: 'unknown_tab', message: `tab ${v.tabId} does not exist` });
      if (tab.sellerToken !== offer.sellerToken) return invalid({ reason: 'wrong_seller', message: 'the tab is with another seller' });
      if (v.lane >= tab.maxLanes) return invalid({ reason: 'lane_out_of_range', message: `the tab has ${tab.maxLanes} lanes` });
      if (v.issuedAt < tab.openedAt) return invalid({ reason: 'voucher_stale', message: 'issued_at is before the tab opened' });
      const line = await gate.line(tab.lineId);
      if (line === null) return invalid({ reason: 'line_not_active', message: `line ${tab.lineId} does not exist` });
      // The scheme follows the line's pinned key (spec §2.0): ed25519, or EIP-191 for an EVM key.
      const k = line.sessionKey;
      if (sessionKeyScheme(k) === null) {
        return invalid({ reason: 'key_not_bound', message: 'the line does not pin a supported session key' });
      }
      if (!verifySessionSignature(k, payment.sig, payment.voucherBytes)) {
        return invalid({ reason: 'bad_signature', message: "the voucher is not signed by the line's session key" });
      }
      // Credit stops at the earlier of close_requested_at and valid_until (contract `buyer_close_at`).
      if (tab.closeRequestedAt !== null && v.issuedAt >= tab.closeRequestedAt) {
        return invalid({ reason: 'tab_not_active', message: "issued_at is at or after the tab's close request" });
      }
      if (v.issuedAt >= line.validUntil) return invalid({ reason: 'line_expired', message: "issued_at is at or after the line's valid_until" });
      if (v.maxPrice < offer.amount) return invalid({ reason: 'max_price_too_low', message: 'max_price does not cover the amount' });
      const decision = await gate.decision(v.tabId, v.ackedCumulative + offer.amount);
      if (!decision.go) return invalid({ reason: snakeCase(decision.reason), message: `check_spend refused this tab: ${decision.reason}` });
      return {
        isValid: true,
        payer: accountAddressToBase58(line.buyerWallet ?? line.owner),
        extra: { commitmentId: toHex(sha256(payment.voucherBytes)), tabId: v.tabId.toString(), lane: v.lane, seq: v.seq.toString() },
      };
    } catch (e) {
      return invalid({ reason: 'chain_unavailable', message: `the bureau could not be read: ${(e as Error).message}` });
    }
  }

  async #checkRedeem(
    payload: PaymentPayload,
    requirements: PaymentRequirements,
  ): Promise<Checked<{ tabId: bigint; transaction: string; tx: DecodedRedeem }>> {
    const extra = requirements.extra as { binding?: unknown; bureau?: { index?: unknown; subindex?: unknown } };
    const b = this.#o.bureau;
    if (extra.binding !== CCD_TAB_BINDING) return fail('invalid_extra', `extra.binding is not ${CCD_TAB_BINDING}`);
    if (extra.bureau?.index !== b.index.toString() || extra.bureau.subindex !== b.subindex.toString()) {
      return fail('wrong_bureau', 'the requirement names another tab_bureau instance');
    }
    if (requirements.asset !== CCD_ASSET) return fail('wrong_asset', `redemptions attach ${CCD_ASSET}`);
    const amount = u64String.safeParse(requirements.amount);
    if (!amount.success) return fail('invalid_amount', 'amount is not a u64 decimal');
    let r;
    try {
      r = parseRedeemPayload(payload.payload);
    } catch (e) {
      if (e instanceof BindingError) return fail(e.code, e.message);
      throw e;
    }
    let tx: DecodedRedeem;
    try {
      tx = decodeRedeemTransaction(r.transaction);
    } catch (e) {
      return fail('invalid_transaction', `not a version 1 settleTab transaction: ${(e as Error).message}`);
    }
    const close = tx.params.close;
    if (tx.receiveName !== SETTLE_TAB) return fail('entrypoint_not_allowed', `${tx.receiveName} is not ${SETTLE_TAB}`);
    if (!contractAddressEqual(tx.contract, b)) return fail('wrong_instance', 'the transaction calls another contract');
    // The facilitator pays the fee, so the transaction must name one of its own sponsor accounts.
    // Fail closed: with no sponsor account configured it cannot tell its own from a stranger's.
    const signers = this.#o.signers ?? [];
    if (tx.sponsor === null || !signers.includes(tx.sponsor)) {
      return fail('not_sponsored', "a redemption is sponsored by one of this facilitator's accounts");
    }
    if (close.tabId !== r.tabId) return fail('tab_id_mismatch', 'the close is for another tab');
    if (!bytesEqual(close.genesis, this.#o.genesis) || !contractAddressEqual(close.bureau, b)) return fail('wrong_domain', 'the close is for another chain or bureau');
    if (tx.amount === 0n) return fail('nothing_due', 'the transaction attaches nothing');
    if (tx.amount !== amount.data) return fail('amount_mismatch', `the transaction attaches ${tx.amount}, the requirement asks ${amount.data}`);
    // payTo and the amount due MUST be checked against the tab (spec): without views, refuse.
    if (this.#o.views === undefined) return fail('views_unavailable', 'this facilitator cannot read tab_bureau to check payTo and the amount due');
    let tab;
    try {
      tab = await this.#o.views.tabOf(r.tabId);
    } catch (e) {
      return fail('chain_unavailable', `the bureau could not be read: ${(e as Error).message}`);
    }
    if (tab === null) return fail('tab_not_found', `tab ${r.tabId} does not exist`);
    if (accountAddressToBase58(tab.sellerWallet) !== requirements.payTo) {
      return fail('payto_not_seller_wallet', "payTo is not the tab's snapshot seller wallet");
    }
    const due = amountDue(tab, close);
    if (due === null) return fail('total_mismatch', 'the close regresses a lane or its total is not the lane sum');
    if (due !== tx.amount) return fail('amount_mismatch', `${due} is due, the transaction attaches ${tx.amount}`);
    return { ok: true, value: { tabId: r.tabId, transaction: r.transaction, tx } };
  }

  #failure(reason: string, message: string, payer = '', transaction = ''): SettleResponse {
    return { success: false, errorReason: reason, errorMessage: message, payer, transaction, network: this.network };
  }
}

function invalid(c: { reason: string; message: string }): VerifyResponse {
  return { isValid: false, invalidReason: c.reason, invalidMessage: c.message };
}
