/**
 * POST /redeem: co-sign and submit a client-signed, sponsored `tab_bureau.settleTab`.
 */
import { Parameter, ReceiveName } from '@concordium/web-sdk';
import {
  accountAddressToBase58,
  BUREAU_CONTRACT_NAME,
  BUREAU_ENTRYPOINTS,
  bytesEqual,
  decodeSettleTabParams,
  type ContractAddress,
  type SettleTabParams,
} from '@opentab/codec';
import { badRequest, FacilitatorError, forbidden } from '../errors.js';
import type { Pipeline, Prepared, Reply } from '../pipeline.js';
import { decodeSponsoredTransaction, updateContractPayload, withSponsorSignature, type DecodedSponsored } from '../tx/wire.js';
import { amountDue } from './settlement.js';

export const SETTLE_TAB = `${BUREAU_CONTRACT_NAME}.${BUREAU_ENTRYPOINTS.settleTab}`;

export interface RedeemRequest {
  readonly tabId: bigint;
  /** Hex wire form (tx/wire.ts). */
  readonly transaction: string;
}

/** Rejects a message that names another genesis or bureau. */
export function checkDomain(pipeline: Pipeline, genesis: Uint8Array, bureau: ContractAddress): void {
  const policy = pipeline.deps.policy;
  if (!bytesEqual(genesis, policy.genesis) || bureau.index !== policy.bureau.index || bureau.subindex !== policy.bureau.subindex) {
    throw forbidden('wrong_domain', 'the message names another genesis or bureau');
  }
}

export class RedeemService {
  readonly #pipeline: Pipeline;

  constructor(pipeline: Pipeline) {
    this.#pipeline = pipeline;
  }

  async redeem(request: RedeemRequest): Promise<Reply> {
    const tx = decodeSponsoredTransaction(request.transaction);
    const sender = tx.finalized.header.sender.address;
    const key = `redeem:${tx.clientHash}`;
    const hash = `${request.tabId}:${tx.clientHash}`;
    // The sender is authenticated before the request takes its queue lane or any budget.
    await this.#pipeline.verifySenderSignature(tx);
    return this.#pipeline.inLane(sender, () => this.#pipeline.run(key, hash, () => this.#prepare(request.tabId, tx, key, hash)));
  }

  async #prepare(tabId: bigint, tx: DecodedSponsored, requestKey: string, requestHash: string): Promise<Prepared> {
    const pipeline = this.#pipeline;
    const { chain, sponsor } = pipeline.deps;
    pipeline.checkClientHeader(tx);
    const payload = updateContractPayload(tx.finalized);
    pipeline.checkInstance(payload.address);
    if (ReceiveName.toString(payload.receiveName) !== SETTLE_TAB) {
      throw forbidden('entrypoint_not_allowed', `/redeem only sponsors ${SETTLE_TAB}`);
    }
    const parameter = Parameter.toBuffer(payload.message);
    let params: SettleTabParams;
    try {
      params = decodeSettleTabParams(parameter);
    } catch (e) {
      throw badRequest('invalid_parameter', `not a SettleTabParams: ${e instanceof Error ? e.message : String(e)}`);
    }
    const { close } = params;
    if (close.tabId !== tabId) throw badRequest('tab_id_mismatch', `the close is for tab ${close.tabId}, not ${tabId}`);
    checkDomain(pipeline, close.genesis, close.bureau);

    const tab = await chain.tabOf(tabId);
    if (tab === null) throw new FacilitatorError('tab_not_found', 404, `tab ${tabId} does not exist`);
    if (tab.status === 'Closed') throw new FacilitatorError('tab_closed', 409, `tab ${tabId} is closed`);
    const line = await chain.lineOf(tab.lineId);
    if (line === null) throw new FacilitatorError('line_not_found', 404, `line ${tab.lineId} does not exist`);
    const buyer = accountAddressToBase58(line.buyerWallet ?? line.owner);
    const sender = tx.finalized.header.sender.address;
    if (sender !== buyer) throw forbidden('sender_not_buyer', "the sender is not the tab's buyer wallet");
    if (pipeline.isOurAccount(accountAddressToBase58(tab.sellerWallet))) {
      throw forbidden('sponsor_as_payee', 'a facilitator account cannot be paid');
    }

    const { due, paidCalls } = amountDue(tab, close);
    if (due <= 0n) throw new FacilitatorError('nothing_due', 422, 'the close settles nothing new');
    const attached = payload.amount.microCcdAmount;
    if (attached !== due) {
      throw new FacilitatorError('amount_mismatch', 403, `attached ${attached} microCCD, due ${due}`, { due: due.toString() });
    }

    await pipeline.checkNonce(tx);
    const used = await pipeline.dryRun({
      invoker: sender,
      contract: pipeline.deps.policy.bureau,
      receiveName: SETTLE_TAB,
      parameter,
      amount: due,
    });
    pipeline.checkExecutionEnergy(tx.executionEnergy, used);
    const quote = await pipeline.quote(tx.totalEnergy, sponsor.address);
    const finalized = withSponsorSignature(tx.signable, await sponsor.signAsSponsor(tx.signable));
    return {
      finalized,
      reservation: {
        kind: 'redeem',
        requestKey,
        requestHash,
        owner: accountAddressToBase58(line.owner),
        sender,
        feePayer: sponsor.address,
        entrypoint: BUREAU_ENTRYPOINTS.settleTab,
        energyLimit: tx.totalEnergy,
        costMicroCcd: quote.microCcd,
        costMicroEur: quote.microEur,
        amountMicroCcd: due,
        paidCalls,
      },
    };
  }
}
