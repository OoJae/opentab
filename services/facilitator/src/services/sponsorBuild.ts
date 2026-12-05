/**
 * POST /sponsor/build: a sponsor-first transaction for Browser Wallet `sendSponsoredTransaction`.
 * The facilitator dry-runs the call, builds the sponsored UpdateContract with energy = dry run +
 * margin, signs it as the sponsor, and returns it twice: as web-sdk JSON for
 * `Transaction.signableFromJSON` (Browser Wallet) and as hex of the unsigned body with the sponsor
 * signature beside it. The owner's wallet adds the sender signature and submits it. Only allow-listed (bureau, entrypoint) pairs, sent by the owner, are built.
 *
 * Anyone may ask for a build naming any account (the wallet signs later), so a build never waits in
 * that account's queue lane, which its settlements and payments use: builds have a lane of their
 * own per account, and the request is checked before it takes it.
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
  decodeIdParams,
  decodeOpenLineParams,
  decodeRegisterSellerParams,
  type ContractAddress,
} from '@opentab/codec';
import { canonicalAccount } from '../account.js';
import { withMargin } from '../cost.js';
import { badRequest, FacilitatorError, forbidden, messageOf } from '../errors.js';
import { fingerprint } from '../hash.js';
import type { Pipeline, Reply } from '../pipeline.js';
import { arrayBuffer, encodeUnsignedV1, jsonSafe, SPONSOR_SIGNATURES } from '../tx/wire.js';
import { checkDomain } from './redeem.js';

/** Entrypoints /sponsor/build builds for the owner's Browser Wallet. */
export const BUILD_ENTRYPOINTS: readonly string[] = [
  BUREAU_ENTRYPOINTS.openLine,
  BUREAU_ENTRYPOINTS.registerSeller,
  BUREAU_ENTRYPOINTS.closeLine,
];

/** A cached build is handed out again only while it has at least this long left. */
const MIN_REMAINING_SECONDS = 60n;

export interface BuildRequest {
  readonly sender: string;
  readonly contract: ContractAddress;
  readonly entrypoint: string;
  readonly parameter: Uint8Array;
}

export class SponsorBuildService {
  readonly #pipeline: Pipeline;

  constructor(pipeline: Pipeline) {
    this.#pipeline = pipeline;
  }

  async build(request: BuildRequest): Promise<Reply> {
    const pipeline = this.#pipeline;
    const { sender, entrypoint, parameter } = request;
    if (pipeline.isOurAccount(sender)) throw forbidden('sponsor_as_sender', 'a facilitator account cannot be the sender');
    pipeline.checkInstance(request.contract);
    if (!BUILD_ENTRYPOINTS.includes(entrypoint)) {
      throw forbidden('entrypoint_not_allowed', `/sponsor/build does not build ${entrypoint}`);
    }
    await this.#checkParameter(entrypoint, parameter, sender);
    // One build at a time per account (one build per nonce), in a lane apart from the account's
    // own: a build sends nothing, so it neither waits for nor holds up a settlement or payment.
    return pipeline.deps.queue.run(buildLane(sender), () => this.#build(request));
  }

  async #build(request: BuildRequest): Promise<Reply> {
    const pipeline = this.#pipeline;
    const { chain, sponsor, ledger, policy, now } = pipeline.deps;
    const { sender, entrypoint, parameter } = request;
    const nonce = await chain.getNextAccountNonce(sender);
    // One build per account and nonce, whichever alias names it: only one of them can execute.
    const requestKey = `build:${canonicalAccount(sender)}:${nonce}`;
    const requestHash = fingerprint(entrypoint, parameter);
    const existing = await ledger.find(requestKey);
    const nowSeconds = BigInt(Math.floor(now() / 1000));
    if (existing?.status === 'built' && existing.requestHash === requestHash && existing.response !== null) {
      const cached = JSON.parse(existing.response) as Reply;
      if (BigInt(String(cached.body['expiry'])) >= nowSeconds + MIN_REMAINING_SECONDS) return cached;
    }

    const receiveName = `${BUREAU_CONTRACT_NAME}.${entrypoint}`;
    const used = await pipeline.dryRun({ invoker: sender, contract: policy.bureau, receiveName, parameter, amount: 0n });
    const expiry = nowSeconds + BigInt(policy.buildExpirySeconds);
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
        sender: AccountAddress.fromBase58(sender),
        nonce: SequenceNumber.create(nonce),
        expiry: TransactionExpiry.fromEpochSeconds(expiry),
      })
      .addSponsor(AccountAddress.fromBase58(sponsor.address), SPONSOR_SIGNATURES)
      .build();
    const totalEnergy = Transaction.preFinalized(signable).header.energyAmount.value;
    pipeline.checkEnergyCap(totalEnergy);
    const quote = await pipeline.quote(totalEnergy, sponsor.address);
    const sponsorSignature = await sponsor.signAsSponsor(signable);
    const sponsored = Transaction.addSponsorSignature(signable, sponsorSignature);
    const reply: Reply = {
      status: 200,
      body: {
        transaction: encodeUnsignedV1(Transaction.preFinalized(signable)),
        sponsorSignature,
        sponsoredTransaction: jsonSafe(Transaction.toJSON(sponsored)),
        expiry: Number(expiry),
        nonce: nonce.toString(),
        energy: totalEnergy.toString(),
        sponsor: sponsor.address,
      },
    };
    const reservation = {
      kind: 'sponsor_build',
      requestKey,
      requestHash,
      owner: sender,
      sender,
      feePayer: sponsor.address,
      entrypoint,
      energyLimit: totalEnergy,
      costMicroCcd: quote.microCcd,
      costMicroEur: quote.microEur,
      amountMicroCcd: 0n,
      paidCalls: 0n,
    } as const;
    const id = await ledger.reserve(reservation, pipeline.limitsFor(reservation), 'built');
    await ledger.saveResponse(id, JSON.stringify(reply));
    pipeline.deps.metrics.inc('facilitator_transactions_total', { kind: 'sponsor_build', outcome: 'built' });
    return reply;
  }

  /**
   * Strict parameter decoding, plus the sender checks the parameter allows before a dry run. Only a
   * decoding failure is `400 invalid_parameter`; a line that cannot be read is `503
   * chain_unavailable`, without the node's error text.
   */
  async #checkParameter(entrypoint: string, parameter: Uint8Array, sender: string): Promise<void> {
    const decode = <T>(read: (bytes: Uint8Array) => T): T => {
      try {
        return read(parameter);
      } catch (e) {
        throw badRequest('invalid_parameter', `not a ${entrypoint} parameter: ${messageOf(e)}`);
      }
    };
    if (entrypoint === BUREAU_ENTRYPOINTS.openLine) {
      const { terms } = decode(decodeOpenLineParams);
      checkDomain(this.#pipeline, terms.genesis, terms.bureau);
      if (accountAddressToBase58(terms.owner) !== sender) throw forbidden('sender_not_owner', 'the terms name another owner');
    } else if (entrypoint === BUREAU_ENTRYPOINTS.registerSeller) {
      decode(decodeRegisterSellerParams);
    } else {
      const lineId = decode(decodeIdParams);
      let line;
      try {
        line = await this.#pipeline.deps.chain.lineOf(lineId);
      } catch (e) {
        throw this.#pipeline.unavailable('cannot read the line', e);
      }
      if (line === null) throw new FacilitatorError('line_not_found', 404, `line ${lineId} does not exist`);
      if (accountAddressToBase58(line.owner) !== sender) throw forbidden('sender_not_owner', 'only the line owner closes it');
    }
  }
}

/** The queue lane of builds naming `sender` (every alias of the account shares it). */
export function buildLane(sender: string): string {
  return `build:${canonicalAccount(sender)}`;
}
