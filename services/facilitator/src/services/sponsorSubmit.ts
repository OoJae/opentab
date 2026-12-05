/**
 * POST /sponsor/submit: co-sign and submit a client-signed, sponsored UpdateContract to an
 * allow-listed bureau entrypoint (`openTab`, `closeTab`), sent by a party of the tab.
 */
import { Parameter, ReceiveName } from '@concordium/web-sdk';
import {
  accountAddressToBase58,
  BUREAU_CONTRACT_NAME,
  BUREAU_ENTRYPOINTS,
  decodeIdParams,
  decodeOpenTabParams,
} from '@opentab/codec';
import { badRequest, FacilitatorError, forbidden, messageOf } from '../errors.js';
import type { Pipeline, Prepared, Reply } from '../pipeline.js';
import { decodeSponsoredTransaction, updateContractPayload, withSponsorSignature, type DecodedSponsored } from '../tx/wire.js';
import { checkDomain } from './redeem.js';

/** Entrypoints /sponsor/submit sponsors on the allow-listed bureau instance. */
export const SUBMIT_ENTRYPOINTS: readonly string[] = [BUREAU_ENTRYPOINTS.openTab, BUREAU_ENTRYPOINTS.closeTab];

export class SponsorSubmitService {
  readonly #pipeline: Pipeline;

  constructor(pipeline: Pipeline) {
    this.#pipeline = pipeline;
  }

  async submit(transaction: string): Promise<Reply> {
    const tx = decodeSponsoredTransaction(transaction);
    const sender = tx.finalized.header.sender.address;
    const key = `submit:${tx.clientHash}`;
    // The sender is authenticated before the request takes its queue lane or any budget.
    await this.#pipeline.verifySenderSignature(tx);
    return this.#pipeline.inLane(sender, () => this.#pipeline.run(key, tx.clientHash, () => this.#prepare(tx, key)));
  }

  async #prepare(tx: DecodedSponsored, requestKey: string): Promise<Prepared> {
    const pipeline = this.#pipeline;
    const { sponsor } = pipeline.deps;
    pipeline.checkClientHeader(tx);
    const payload = updateContractPayload(tx.finalized);
    pipeline.checkInstance(payload.address);
    const receiveName = ReceiveName.toString(payload.receiveName);
    const entrypoint = receiveName.startsWith(`${BUREAU_CONTRACT_NAME}.`) ? receiveName.slice(BUREAU_CONTRACT_NAME.length + 1) : '';
    if (!SUBMIT_ENTRYPOINTS.includes(entrypoint)) {
      throw forbidden('entrypoint_not_allowed', `/sponsor/submit does not sponsor ${receiveName}`);
    }
    if (payload.amount.microCcdAmount !== 0n) throw forbidden('nonzero_amount', 'these entrypoints take no CCD');
    const parameter = Parameter.toBuffer(payload.message);
    const sender = tx.finalized.header.sender.address;
    const owner = entrypoint === BUREAU_ENTRYPOINTS.openTab ? await this.#openTabOwner(parameter, sender) : await this.#closeTabOwner(parameter, sender);

    await pipeline.checkNonce(tx);
    const used = await pipeline.dryRun({ invoker: sender, contract: pipeline.deps.policy.bureau, receiveName, parameter, amount: 0n });
    pipeline.checkExecutionEnergy(tx.executionEnergy, used);
    const quote = await pipeline.quote(tx.totalEnergy, sponsor.address);
    const finalized = withSponsorSignature(tx.signable, await sponsor.signAsSponsor(tx.signable));
    return {
      finalized,
      reservation: {
        kind: 'sponsor_submit',
        requestKey,
        requestHash: tx.clientHash,
        owner,
        sender,
        feePayer: sponsor.address,
        entrypoint,
        energyLimit: tx.totalEnergy,
        costMicroCcd: quote.microCcd,
        costMicroEur: quote.microEur,
        amountMicroCcd: 0n,
        paidCalls: 0n,
      },
    };
  }

  /** openTab: the sender must be the line's owner or buyer wallet; the budget owner is the line owner. */
  async #openTabOwner(parameter: Uint8Array, sender: string): Promise<string> {
    let agreement;
    try {
      agreement = decodeOpenTabParams(parameter).agreement;
    } catch (e) {
      throw badRequest('invalid_parameter', `not an OpenTabParams: ${messageOf(e)}`);
    }
    checkDomain(this.#pipeline, agreement.genesis, agreement.bureau);
    const line = await this.#pipeline.deps.chain.lineOf(agreement.lineId);
    if (line === null) throw new FacilitatorError('line_not_found', 404, `line ${agreement.lineId} does not exist`);
    const owner = accountAddressToBase58(line.owner);
    const parties = [owner, ...(line.buyerWallet === null ? [] : [accountAddressToBase58(line.buyerWallet)])];
    if (!parties.includes(sender)) throw forbidden('sender_not_party', 'only the line owner or buyer wallet may open its tabs');
    return owner;
  }

  /**
   * closeTab: the sender must be a party of the tab (line owner, buyer wallet, seller owner or
   * seller wallet); the budget owner is the seller owner for the seller side, else the line owner.
   */
  async #closeTabOwner(parameter: Uint8Array, sender: string): Promise<string> {
    let tabId: bigint;
    try {
      tabId = decodeIdParams(parameter);
    } catch (e) {
      throw badRequest('invalid_parameter', `not a tab id: ${messageOf(e)}`);
    }
    const { chain } = this.#pipeline.deps;
    const tab = await chain.tabOf(tabId);
    if (tab === null) throw new FacilitatorError('tab_not_found', 404, `tab ${tabId} does not exist`);
    const sellerOwner = accountAddressToBase58(tab.sellerOwner);
    if (sender === sellerOwner || sender === accountAddressToBase58(tab.sellerWallet)) return sellerOwner;
    const line = await chain.lineOf(tab.lineId);
    if (line === null) throw new FacilitatorError('line_not_found', 404, `line ${tab.lineId} does not exist`);
    const owner = accountAddressToBase58(line.owner);
    if (sender === owner || (line.buyerWallet !== null && sender === accountAddressToBase58(line.buyerWallet))) return owner;
    throw forbidden('sender_not_party', 'only a party of the tab may close it');
  }
}
