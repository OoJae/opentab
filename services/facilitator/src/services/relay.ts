/**
 * POST /relay: send an allow-listed bureau call (`reportDefault` with a seller-signed ReportV1, or
 * `pruneExpired`) from the relay account R, which pays its own fee.
 */
import {
  AccountAddress,
  CcdAmount,
  ContractAddress as SdkContractAddress,
  Energy,
  Parameter,
  ReceiveName,
  SequenceNumber,
  Transaction,
  TransactionExpiry,
} from '@concordium/web-sdk';
import {
  accountAddressToBase58,
  BUREAU_CONTRACT_NAME,
  BUREAU_ENTRYPOINTS,
  decodePruneExpiredParams,
  decodeReportDefaultParams,
} from '@opentab/codec';
import { withMargin } from '../cost.js';
import { badRequest, FacilitatorError, forbidden, messageOf } from '../errors.js';
import { fingerprint } from '../hash.js';
import type { Pipeline, Prepared, Reply } from '../pipeline.js';
import { arrayBuffer } from '../tx/wire.js';

/** Entrypoints /relay sends. */
export const RELAY_ENTRYPOINTS: readonly string[] = [BUREAU_ENTRYPOINTS.reportDefault, BUREAU_ENTRYPOINTS.pruneExpired];

/** Most standing keys one relayed pruneExpired may carry. */
export const MAX_PRUNE_KEYS = 64;

export class RelayService {
  readonly #pipeline: Pipeline;

  constructor(pipeline: Pipeline) {
    this.#pipeline = pipeline;
  }

  async relay(entrypoint: string, parameter: Uint8Array): Promise<Reply> {
    if (!RELAY_ENTRYPOINTS.includes(entrypoint)) throw forbidden('entrypoint_not_allowed', `/relay does not send ${entrypoint}`);
    const hash = fingerprint(entrypoint, parameter);
    const key = `relay:${hash}`;
    // One queue for the relay account: its transactions are sent one nonce at a time. A recorded
    // relay is replayed by `run` before the parameter is checked against the chain again.
    return this.#pipeline.deps.queue.run(this.#pipeline.deps.relay.address, () =>
      this.#pipeline.run(key, hash, () => this.#prepare(entrypoint, parameter, key, hash)),
    );
  }

  /** Decodes the parameter strictly and returns the budget owner. */
  async #owner(entrypoint: string, parameter: Uint8Array): Promise<string> {
    if (entrypoint === BUREAU_ENTRYPOINTS.pruneExpired) {
      let keys;
      try {
        keys = decodePruneExpiredParams(parameter);
      } catch (e) {
        throw badRequest('invalid_parameter', `not a PruneParams: ${messageOf(e)}`);
      }
      if (keys.length === 0 || keys.length > MAX_PRUNE_KEYS) {
        throw badRequest('invalid_parameter', `pruneExpired takes 1..${MAX_PRUNE_KEYS} keys`);
      }
      return this.#pipeline.deps.relay.address;
    }
    let params;
    try {
      params = decodeReportDefaultParams(parameter);
    } catch (e) {
      throw badRequest('invalid_parameter', `not a ReportDefaultParams: ${messageOf(e)}`);
    }
    if (params.reportSig === null) throw badRequest('missing_report_sig', 'a relayed report needs the seller-signed ReportV1');
    const tab = await this.#pipeline.deps.chain.tabOf(params.tabId);
    if (tab === null) throw new FacilitatorError('tab_not_found', 404, `tab ${params.tabId} does not exist`);
    if (tab.status === 'Closed') throw new FacilitatorError('tab_closed', 409, `tab ${params.tabId} is closed`);
    return accountAddressToBase58(tab.sellerOwner);
  }

  async #prepare(entrypoint: string, parameter: Uint8Array, requestKey: string, requestHash: string): Promise<Prepared> {
    const pipeline = this.#pipeline;
    const { chain, relay, policy, now } = pipeline.deps;
    const owner = await this.#owner(entrypoint, parameter);
    const receiveName = `${BUREAU_CONTRACT_NAME}.${entrypoint}`;
    const used = await pipeline.dryRun({ invoker: relay.address, contract: policy.bureau, receiveName, parameter, amount: 0n });
    const nonce = await chain.getNextAccountNonce(relay.address);
    const expiry = BigInt(Math.floor(now() / 1000) + policy.buildExpirySeconds);
    const signable = Transaction.updateContract(
      {
        amount: CcdAmount.zero(),
        address: SdkContractAddress.create(policy.bureau.index, policy.bureau.subindex),
        receiveName: ReceiveName.fromString(receiveName),
        message: Parameter.fromBuffer(arrayBuffer(parameter)),
      },
      Energy.create(withMargin(used, policy.energyMarginPct)),
    )
      .addMetadata({
        sender: AccountAddress.fromBase58(relay.address),
        nonce: SequenceNumber.create(nonce),
        expiry: TransactionExpiry.fromEpochSeconds(expiry),
      })
      .build();
    const totalEnergy = Transaction.preFinalized(signable).header.energyAmount.value;
    pipeline.checkEnergyCap(totalEnergy);
    const quote = await pipeline.quote(totalEnergy, relay.address);
    const finalized = Transaction.finalize(Transaction.addSignature(signable, await relay.signAsSender(signable)));
    return {
      finalized,
      caps: pipeline.caps(relay.address),
      reservation: {
        kind: 'relay',
        requestKey,
        requestHash,
        owner,
        sender: relay.address,
        feePayer: relay.address,
        entrypoint,
        energyLimit: totalEnergy,
        costMicroCcd: quote.microCcd,
        costMicroEur: quote.microEur,
        amountMicroCcd: 0n,
        paidCalls: 0n,
      },
    };
  }
}
