/**
 * x402 `exact` on Concordium testnet: @x402/core 2.31.0's `x402Facilitator` with
 * @x402/concordium 2.31.0's `ExactConcordiumScheme`, behind the OpenTab policy layer, the
 * per-payer queue, payment-identifier idempotency and the EUR budgets.
 *
 * Restarts: the scheme submits inside its own `settle`, so the transaction hash is written to the
 * ledger row from inside it, just before submission (`SponsorFacilitatorSigner.submitting`). A
 * process that stops after the node took the transfer leaves a `reserved` row with that hash; a
 * retry of the same payment (in the payer's queue) or `recover()` at start asks the node and
 * records the settlement instead of settling again, and a row the node never saw is released so the
 * payment can be settled. One signed transfer executes at most once (its nonce), so nothing is
 * transferred twice.
 *
 * Reasons: every `invalidReason` and `errorReason` is a bare snake_case code (API.md). The scheme's
 * own reasons carry details after a colon (`amount_mismatch: required 5, got 1`); the code is kept
 * and the detail moves to the message, except where the detail is the text of an internal error,
 * which is logged and replaced by a fixed message. A transfer that fails on chain answers
 * `transaction_rejected`, and one that is not final in time `finalization_timeout`, the same codes
 * a retry after a restart answers.
 */
import { ExactConcordiumScheme } from '@x402/concordium/exact/facilitator';
import { x402Facilitator } from '@x402/core/facilitator';
import type { Network, PaymentPayload, PaymentRequirements, SettleResponse, SupportedResponse, VerifyResponse } from '@x402/core/types';
import type { TxOutcome } from '../chain/port.js';
import { microCcdToMicroEur } from '../cost.js';
import { FacilitatorError, messageOf } from '../errors.js';
import { reservationReleased, type Pipeline } from '../pipeline.js';
import { checkExactPolicy, checkRequirements, paymentKey, type ExactCheck, type PaymentKey } from './policy.js';
import { SponsorFacilitatorSigner, type Submission } from './signerAdapter.js';

function isNetwork(value: string): value is Network {
  return /^[a-z0-9-]+:[A-Za-z0-9*_-]+$/.test(value);
}

/**
 * Scheme reasons whose detail is the text of an internal error (a node or database message): the
 * answer keeps the code with this message, and the detail is logged.
 */
const INTERNAL_DETAIL: Readonly<Record<string, string>> = {
  invalid_transaction_format: 'signedTransaction does not parse',
  signature_verification_failed: 'the sender signature could not be checked',
  sponsor_signing_failed: 'the sponsor could not co-sign the transfer',
  submission_failed: 'the node did not accept the transfer',
  finalization_failed: 'the transfer is not final yet; retry the same payment',
};

/** A scheme reason (`code` or `code: detail`) as its code and detail; anything else is `fallback`. */
export function splitReason(text: string | undefined, fallback: string): { readonly code: string; readonly detail: string | null } {
  if (text === undefined || text.trim() === '') return { code: fallback, detail: null };
  const colon = text.indexOf(':');
  const head = (colon < 0 ? text : text.slice(0, colon)).trim();
  const tail = colon < 0 ? '' : text.slice(colon + 1).trim();
  if (!/^[a-z][a-z0-9_]{0,63}$/.test(head)) return { code: fallback, detail: null };
  return { code: head, detail: tail === '' ? null : tail };
}

export class ExactService {
  readonly #pipeline: Pipeline;
  readonly #signer: SponsorFacilitatorSigner;
  readonly #facilitator: x402Facilitator;
  readonly #network: Network;

  constructor(pipeline: Pipeline) {
    this.#pipeline = pipeline;
    const { policy, chain, sponsor } = pipeline.deps;
    if (!isNetwork(policy.network)) throw new Error(`invalid CAIP-2 network ${policy.network}`);
    this.#network = policy.network;
    this.#signer = new SponsorFacilitatorSigner(chain, sponsor, this.#network);
    const scheme = new ExactConcordiumScheme({
      signer: this.#signer,
      requireFinalization: true,
      finalizationTimeoutMs: policy.finalizationTimeoutMs,
      maxExpiryOffsetSeconds: policy.maxExpirySeconds,
    });
    this.#facilitator = new x402Facilitator().register(this.#network, scheme);
  }

  /** x402 SupportedResponse, each kind's extra carrying our sponsor, relay and bureau. */
  supported(): SupportedResponse {
    const { sponsor, relay, policy } = this.#pipeline.deps;
    const base = this.#facilitator.getSupported();
    return {
      kinds: base.kinds.map((kind) => ({
        x402Version: kind.x402Version,
        scheme: kind.scheme,
        network: kind.network as Network,
        extra: {
          ...kind.extra,
          feePayer: sponsor.address,
          sponsor: sponsor.address,
          relay: relay.address,
          bureau: { index: policy.bureau.index.toString(), subindex: policy.bureau.subindex.toString() },
        },
      })),
      extensions: [...base.extensions, 'payment-identifier'],
      signers: base.signers,
    };
  }

  async verify(payload: PaymentPayload, requirements: PaymentRequirements): Promise<VerifyResponse> {
    let check: ExactCheck;
    try {
      const key = paymentKey(payload);
      const existing = await this.#pipeline.deps.ledger.find(key.requestKey);
      if (existing !== null) {
        if (existing.requestHash !== key.requestHash && existing.status !== 'released') return this.#invalid(conflict());
        if (existing.status === 'finalized' && existing.txHash !== null) {
          // Reported only to the requirements the settlement paid: a seller whose payee or price
          // differs gets the policy's reason (`accepted_mismatch`, ...), not "settled".
          checkRequirements(this.#pipeline, payload, requirements);
          return { isValid: true, payer: existing.sender, extra: { settled: true, transaction: existing.txHash } };
        }
      }
      check = await checkExactPolicy(this.#pipeline, payload, requirements);
    } catch (e) {
      return this.#invalid(e);
    }
    try {
      const quote = await this.#pipeline.quote(check.totalEnergy, this.#pipeline.deps.sponsor.address);
      await this.#checkBudget(check.payer, quote.microEur);
    } catch (e) {
      return this.#invalid(e, check.payer);
    }
    const result = await this.#facilitator.verify(payload, requirements);
    if (result.isValid) return result;
    const { code, message } = this.#reason(result.invalidReason, 'verification_failed', result.invalidMessage);
    return { ...result, invalidReason: code, invalidMessage: message };
  }

  async settle(payload: PaymentPayload, requirements: PaymentRequirements): Promise<SettleResponse> {
    let check: ExactCheck;
    try {
      // A recorded settlement is replayed before any chain state is consulted again, and only to the
      // requirements it paid (as `/verify` reports it): another payee or price gets the policy's reason.
      const replay = await this.#replay(paymentKey(payload));
      if (replay !== null) {
        checkRequirements(this.#pipeline, payload, requirements);
        return replay;
      }
      // The policy verifies the sender signature: a forged payment takes no lane and no budget.
      check = await checkExactPolicy(this.#pipeline, payload, requirements);
    } catch (e) {
      return this.#failure(e);
    }
    try {
      return await this.#pipeline.inLane(check.payer, () => this.#settle(check, payload, requirements));
    } catch (e) {
      return this.#failure(e, check.payer);
    }
  }

  /**
   * The recorded response for this payment key, or null. A payment id whose earlier attempt never
   * reached the chain (released) may be retried with a rebuilt transaction; any other reuse with a
   * different payment is a conflict.
   */
  async #replay(key: PaymentKey): Promise<SettleResponse | null> {
    const existing = await this.#pipeline.deps.ledger.find(key.requestKey);
    if (existing === null || existing.status === 'released') return null;
    if (existing.requestHash !== key.requestHash) throw conflict();
    if (existing.response === null || (existing.status !== 'finalized' && existing.status !== 'rejected')) return null;
    this.#pipeline.deps.metrics.inc('facilitator_idempotent_replays_total', { kind: 'exact' });
    return JSON.parse(existing.response) as SettleResponse;
  }

  async #settle(check: ExactCheck, payload: PaymentPayload, requirements: PaymentRequirements): Promise<SettleResponse> {
    const { ledger, sponsor, metrics } = this.#pipeline.deps;
    const replay = await this.#replay(check);
    if (replay !== null) return replay;
    const existing = await ledger.find(check.requestKey);
    if (existing !== null && (existing.status === 'reserved' || existing.status === 'submitted')) {
      // An earlier attempt (a stopped process) left this payment unfinished: follow its transaction
      // to the outcome. Only a reservation the node never saw is released and settled again.
      const resumed = await this.#resume(check, existing.id);
      if (resumed !== null) return resumed;
    }
    const quote = await this.#pipeline.quote(check.totalEnergy, sponsor.address);
    const reservation = {
      kind: 'exact',
      requestKey: check.requestKey,
      requestHash: check.requestHash,
      owner: check.payer,
      sender: check.payer,
      feePayer: sponsor.address,
      entrypoint: null,
      energyLimit: check.totalEnergy,
      costMicroCcd: quote.microCcd,
      costMicroEur: quote.microEur,
      amountMicroCcd: check.asset === 'CCD' ? check.amount : 0n,
      paidCalls: 1n,
    } as const;
    const id = await ledger.reserve(reservation, this.#pipeline.limitsFor(reservation));
    const submission: Submission = {
      beforeSubmit: async (txHash) => {
        // Released meanwhile (another process's recovery): send nothing.
        if (!(await ledger.sending(id, txHash))) throw reservationReleased();
      },
      txHash: null,
      uncertain: false,
    };
    let raw: SettleResponse;
    try {
      raw = await this.#signer.submitting(submission, () => this.#facilitator.settle(payload, requirements));
    } catch (e) {
      // Once the hash is written the transfer may be on chain: the row stays for a retry or recover().
      if (submission.txHash === null) await ledger.release(id, 'settle_failed');
      throw e;
    }
    if (raw.transaction === '') {
      if (submission.refused !== undefined) {
        // Nothing was sent. (When another process's recovery released the row, this changes nothing.)
        await ledger.release(id, 'settle_failed');
        return this.#failure(submission.refused, check.payer);
      }
      if (submission.uncertain && submission.txHash !== null) {
        // The node refused to answer whether it took the transfer: keep the reservation and its hash.
        this.#pipeline.deps.log('warn', 'exact submission failed and its status cannot be read', { txHash: submission.txHash, reason: raw.errorReason ?? null });
        return {
          ...raw,
          errorReason: 'chain_unavailable',
          errorMessage: `the submission failed and the node cannot say whether it has ${submission.txHash}; retry the same payment`,
          transaction: submission.txHash,
        };
      }
      const result = this.#settled(raw, undefined);
      await ledger.release(id, result.errorReason ?? 'settle_failed');
      metrics.inc('facilitator_transactions_total', { kind: 'exact', outcome: 'not_submitted' });
      return result;
    }
    const outcome = this.#signer.takeOutcome(raw.transaction);
    const result = this.#settled(raw, outcome);
    await ledger.submitted(id, result.transaction);
    if (outcome !== undefined) {
      let costMicroEur = quote.microEur;
      try {
        costMicroEur = microCcdToMicroEur(outcome.feeMicroCcd, await this.#pipeline.rates());
      } catch {
        // Keep the estimate; the CCD fee is exact either way.
      }
      await ledger.settle(id, {
        status: outcome.ok ? 'finalized' : 'rejected',
        blockHash: outcome.blockHash,
        energyUsed: outcome.energyUsed,
        costMicroCcd: outcome.feeMicroCcd,
        costMicroEur,
        errorCode: result.success ? null : (result.errorReason ?? 'settle_failed'),
        response: JSON.stringify(result),
      });
      metrics.inc('facilitator_fees_micro_ccd_total', { payer: 'sponsor' }, outcome.feeMicroCcd);
      await this.#pipeline.checkFloat(sponsor.address).catch(() => undefined);
    }
    metrics.inc('facilitator_transactions_total', { kind: 'exact', outcome: result.success ? 'finalized' : 'failed' });
    if (result.success) metrics.inc('facilitator_paid_calls_total', { kind: 'exact' });
    return result;
  }

  /**
   * The scheme's SettleResponse with its reason normalized. `outcome` is the transfer's finalized
   * outcome when the wait for it returned: a failed wait with an outcome is a transfer rejected on
   * chain, one without is a transfer not final in time.
   */
  #settled(raw: SettleResponse, outcome: TxOutcome | undefined): SettleResponse {
    if (raw.success) return raw;
    const { code } = splitReason(raw.errorReason, 'settle_failed');
    if (code === 'finalization_failed' || code === 'finalization_timeout') {
      if (outcome !== undefined && !outcome.ok) {
        return { ...raw, errorReason: 'transaction_rejected', errorMessage: `the transfer was rejected on chain: ${outcome.rejectReason ?? 'unknown'}` };
      }
      if (code === 'finalization_failed') this.#pipeline.deps.log('warn', 'exact finalization wait ended', { reason: raw.errorReason ?? null, transaction: raw.transaction });
      return { ...raw, errorReason: 'finalization_timeout', errorMessage: 'the transfer is not final yet; retry the same payment' };
    }
    const reason = this.#reason(raw.errorReason, 'settle_failed', raw.errorMessage);
    return { ...raw, errorReason: reason.code, errorMessage: reason.message };
  }

  /** A scheme reason as a bare code and a message safe to answer with. */
  #reason(text: string | undefined, fallback: string, message: string | undefined): { code: string; message: string } {
    const { code, detail } = splitReason(text, fallback);
    const fixed = INTERNAL_DETAIL[code];
    if (fixed !== undefined) {
      if (detail !== null) this.#pipeline.deps.log('warn', 'exact scheme refused a payment', { reason: code, detail });
      return { code, message: fixed };
    }
    return { code, message: detail ?? message ?? code };
  }

  /**
   * Resolves the unfinished row of this payment (run in the payer's queue): the recorded
   * SettleResponse once its transaction is final, a failure naming the transaction while it is not
   * final yet, or null when the row was released (the node never saw it).
   */
  async #resume(check: ExactCheck, id: bigint): Promise<SettleResponse | null> {
    const row = await this.#pipeline.deps.ledger.find(check.requestKey);
    if (row === null || row.id !== id) return null;
    let reply;
    try {
      reply = await this.#pipeline.resume(row);
    } catch (e) {
      const txHash = e instanceof FacilitatorError ? e.details['txHash'] : undefined;
      if (typeof txHash !== 'string') throw e;
      return { ...this.#failure(e, check.payer), transaction: txHash };
    }
    return reply === null ? null : (reply.body as unknown as SettleResponse);
  }

  /** Read-only budget check for /verify (the reservation happens in /settle). */
  async #checkBudget(owner: string, microEur: bigint): Promise<void> {
    const { ledger, sponsor } = this.#pipeline.deps;
    await ledger.checkLimits(this.#pipeline.limitsFor({ kind: 'exact', owner, feePayer: sponsor.address, entrypoint: null }), microEur);
  }

  /** The code and a message safe to answer with: an unexpected error is logged and answers a generic message. */
  #describe(error: unknown): { code: string; message: string } {
    if (error instanceof FacilitatorError) return { code: error.code, message: error.message };
    this.#pipeline.deps.log('error', 'exact: unexpected error', { error: messageOf(error) });
    return { code: 'internal_error', message: 'internal error' };
  }

  #invalid(error: unknown, payer = ''): VerifyResponse {
    const { code, message } = this.#describe(error);
    return { isValid: false, invalidReason: code, invalidMessage: message, payer };
  }

  #failure(error: unknown, payer = ''): SettleResponse {
    const { code, message } = this.#describe(error);
    return { success: false, errorReason: code, errorMessage: message, transaction: '', network: this.#network, payer };
  }
}

function conflict(): FacilitatorError {
  return new FacilitatorError('payment_id_conflict', 409, 'this payment id was used for a different payment');
}
