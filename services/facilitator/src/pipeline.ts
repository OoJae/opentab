/**
 * What every sponsored or relayed transaction goes through: the shared checks (our sponsor, not
 * our account as sender, expiry, nonce, sender signature, dry run, energy), the budget
 * reservation, submission, finalization, and the ledger record that makes retries idempotent.
 */
import { AccountTransactionV1, type AccountInfo, type Transaction } from '@concordium/web-sdk';
import { BUREAU_ENTRYPOINTS, bureauErrorName, type ContractAddress } from '@opentab/codec';
import { canonicalAccount, sameAccount } from './account.js';
import { isNotFound, type ChainPort, type ChainRates, type DryRunRequest, type TxOutcome } from './chain/port.js';
import type { Policy } from './config.js';
import { energyToMicroCcd, energyToMicroEur, microCcdToMicroEur, withMargin } from './cost.js';
import { FacilitatorError, badRequest, forbidden, messageOf } from './errors.js';
import type { Ledger, LedgerRow, Limit, Reservation, SpendScope, TxKind } from './ledger/ledger.js';
import type { Logger, Metrics } from './metrics.js';
import type { KeyedQueue } from './queue.js';
import type { AccountTxSigner } from './signer.js';
import { type DecodedSponsored, transactionHash } from './tx/wire.js';

/** Everything the services share. */
export interface Deps {
  readonly chain: ChainPort;
  readonly ledger: Ledger;
  readonly sponsor: AccountTxSigner;
  readonly relay: AccountTxSigner;
  readonly policy: Policy;
  readonly queue: KeyedQueue;
  readonly metrics: Metrics;
  readonly log: Logger;
  /** Milliseconds since the epoch. */
  readonly now: () => number;
}

/** An HTTP reply: what a route answers, and what the ledger replays to an idempotent retry. */
export interface Reply {
  readonly status: 200 | 422;
  readonly body: Readonly<Record<string, unknown>>;
}

/** A transaction ready to submit, with its ledger reservation (its limits: {@link Pipeline.limitsFor}). */
export interface Prepared {
  readonly reservation: Reservation;
  readonly finalized: Transaction.Finalized;
}

/** A quote for a transaction's worst-case fee. */
export interface Quote {
  readonly microCcd: bigint;
  readonly microEur: bigint;
}

/** What {@link Pipeline.recover} did with the rows a stopped process left. */
export interface RecoveryReport {
  /** Submitted (or found on chain) and now recorded as finalized. */
  readonly finalized: number;
  /** Found on chain and recorded as rejected. */
  readonly rejected: number;
  /** Reserved, never reached the node: released (they no longer count against a budget). */
  readonly released: number;
  /**
   * Not resolved yet: the node could not be asked, the transaction is not finalized yet, or the
   * row is a reservation without a known transaction that changed less than
   * `policy.recoveryGraceMs` ago (another process, such as the previous deployment, may still be
   * sending it). Run recovery again later.
   */
  readonly pending: number;
}

/**
 * Kinds whose rows a stopped process may leave unfinished: those {@link Pipeline.run} creates, and
 * x402 `exact` payments (the scheme submits inside its own `settle`; `ExactService` writes the
 * hash ahead of that submission). Builds are signed for a wallet to submit and are not resumed.
 */
const RECOVERABLE: readonly TxKind[] = ['redeem', 'sponsor_submit', 'relay', 'exact'];

/**
 * The kinds the sponsor pays for besides `/redeem`. Together they stop at the sponsor cap less
 * `policy.redeemReservedDailyMicroEur`, so they can never use up what honest settlements need.
 */
export const SPONSOR_SHARED_KINDS: readonly TxKind[] = ['exact', 'sponsor_submit', 'sponsor_build'];

const RATES_TTL_MS = 60_000;

export class Pipeline {
  readonly deps: Deps;
  #rates: { at: number; value: ChainRates } | null = null;

  constructor(deps: Deps) {
    this.deps = deps;
  }

  /**
   * The accounts this service pays from (or an alias of one): never a sender or a payee of anything
   * it sponsors.
   */
  isOurAccount(address: string): boolean {
    return sameAccount(address, this.deps.sponsor.address) || sameAccount(address, this.deps.relay.address);
  }

  /** Rejects an instance other than the allow-listed bureau. */
  checkInstance(address: ContractAddress): void {
    const bureau = this.deps.policy.bureau;
    if (address.index !== bureau.index || address.subindex !== bureau.subindex) {
      throw forbidden('wrong_instance', `contract <${address.index},${address.subindex}> is not the allow-listed bureau`);
    }
  }

  /** Rejects an expiry in the past or further out than the policy allows. */
  checkExpiry(expirySeconds: bigint): void {
    const now = BigInt(Math.floor(this.deps.now() / 1000));
    if (expirySeconds <= now) throw badRequest('transaction_expired', 'transaction expiry has passed');
    if (expirySeconds > now + BigInt(this.deps.policy.maxExpirySeconds)) {
      throw badRequest('expiry_too_far', `expiry may be at most ${this.deps.policy.maxExpirySeconds} s from now`);
    }
  }

  /** Rejects a total energy limit above the cap. */
  checkEnergyCap(totalEnergy: bigint): void {
    if (totalEnergy > this.deps.policy.energyCap) {
      throw forbidden('energy_over_cap', `energy ${totalEnergy} exceeds the cap of ${this.deps.policy.energyCap} NRG`);
    }
  }

  /**
   * Header checks every client-signed sponsored transaction must pass: our sponsor, a sender that
   * is not one of our accounts, expiry and the energy cap.
   */
  checkClientHeader(tx: DecodedSponsored): void {
    const { header } = tx.finalized;
    if (header.sponsor?.address !== this.deps.sponsor.address) {
      throw forbidden('not_sponsored_by_us', 'the transaction names a different sponsor');
    }
    if (this.isOurAccount(header.sender.address)) {
      throw forbidden('sponsor_as_sender', 'a facilitator account cannot be the sender');
    }
    this.checkExpiry(header.expiry.expiryEpochSeconds);
    this.checkEnergyCap(tx.totalEnergy);
  }

  /**
   * The sender's account as the node has it: 403 `invalid_sender_signature` for an account that
   * does not exist, 503 `chain_unavailable` when the node cannot be asked.
   */
  async senderAccount(address: string): Promise<AccountInfo> {
    try {
      return await this.deps.chain.getAccountInfo(address);
    } catch (e) {
      if (isNotFound(e)) throw forbidden('invalid_sender_signature', 'the sender account does not exist');
      throw this.unavailable('cannot read the sender account', e);
    }
  }

  /**
   * Verifies the sender signature of a client-signed transaction against the sender's keys on
   * chain (403 `invalid_sender_signature`). Run it before the request takes the sender's queue
   * lane or any budget, so a forged transaction naming someone else's account occupies neither.
   */
  async verifySenderSignature(tx: DecodedSponsored): Promise<void> {
    const { header } = tx.finalized;
    const info = await this.senderAccount(header.sender.address);
    let valid: boolean;
    try {
      valid = await AccountTransactionV1.verifySignature(
        { version: 1, header, payload: tx.finalized.payload },
        tx.finalized.signatures.sender,
        info,
      );
    } catch {
      valid = false;
    }
    if (!valid) throw forbidden('invalid_sender_signature', 'the sender signature does not verify');
  }

  /** The transaction's nonce must be the sender's next nonce (409 `nonce_mismatch`, so the client rebuilds). */
  async checkNonce(tx: DecodedSponsored): Promise<void> {
    const { header } = tx.finalized;
    const next = await this.deps.chain.getNextAccountNonce(header.sender.address);
    if (header.nonce.value !== next) {
      throw new FacilitatorError('nonce_mismatch', 409, `sender nonce is ${next}, transaction has ${header.nonce.value}`, {
        expectedNonce: next.toString(),
      });
    }
  }

  /**
   * Runs `task` in the queue lane of `account`. Every alias of one account shares the lane: they
   * share one nonce.
   */
  inLane<T>(account: string, task: () => Promise<T>): Promise<T> {
    return this.deps.queue.run(canonicalAccount(account), task);
  }

  /**
   * A 503 `chain_unavailable` whose message names what failed and nothing of the node's own error
   * text, which is logged instead.
   */
  unavailable(what: string, e: unknown, details: Record<string, string | number | null> = {}): FacilitatorError {
    this.deps.log('warn', what, { error: messageOf(e), ...details });
    return new FacilitatorError('chain_unavailable', 503, `${what}; retry the same request`, details);
  }

  /** Dry-runs a contract update; returns the execution energy it used or a 422 `dry_run_failed`. */
  async dryRun(request: Omit<DryRunRequest, 'energy'>): Promise<bigint> {
    const res = await this.deps.chain.dryRun({ ...request, energy: this.deps.policy.energyCap });
    if (res.ok) return res.usedEnergy;
    const name = res.rejectCode === null ? null : bureauErrorName(res.rejectCode);
    throw new FacilitatorError('dry_run_failed', 422, `dry run rejected: ${name ?? res.reason}`, {
      rejectCode: res.rejectCode,
      reason: res.reason,
      bureauError: name,
    });
  }

  /**
   * A client-built transaction's execution energy must cover the dry run and may exceed it by at
   * most the margin plus the slack.
   */
  checkExecutionEnergy(executionEnergy: bigint, used: bigint): void {
    if (executionEnergy < used) {
      throw badRequest('energy_too_low', `execution energy ${executionEnergy} is below the dry run's ${used} NRG`);
    }
    const max = withMargin(used, this.deps.policy.energyMarginPct) + this.deps.policy.energySlack;
    if (executionEnergy > max) {
      throw forbidden('energy_over_margin', `execution energy ${executionEnergy} exceeds dry run + margin (${max} NRG)`);
    }
  }

  /** The chain's exchange rates, cached for a minute; 503 `chain_unavailable` when unreachable. */
  async rates(): Promise<ChainRates> {
    const now = this.deps.now();
    if (this.#rates !== null && now - this.#rates.at < RATES_TTL_MS) return this.#rates.value;
    try {
      const value = await this.deps.chain.getBlockChainParameters();
      this.#rates = { at: now, value };
      return value;
    } catch (e) {
      throw this.unavailable('cannot read the chain parameters', e);
    }
  }

  /**
   * Worst-case fee of `totalEnergy`, after checking that `feePayer` can pay it. Updates the
   * low-float alarm.
   */
  async quote(totalEnergy: bigint, feePayer: string): Promise<Quote> {
    const rates = await this.rates();
    const quote = { microCcd: energyToMicroCcd(totalEnergy, rates), microEur: energyToMicroEur(totalEnergy, rates) };
    const balance = await this.checkFloat(feePayer);
    if (balance < quote.microCcd) {
      throw new FacilitatorError('insufficient_float', 503, `fee payer ${feePayer} cannot cover ${quote.microCcd} microCCD`);
    }
    return quote;
  }

  /** Reads a fee payer's available balance and sets the low-float gauge; returns the balance. */
  async checkFloat(feePayer: string): Promise<bigint> {
    const info = await this.deps.chain.getAccountInfo(feePayer);
    const balance = info.accountAvailableBalance.microCcdAmount;
    const role = feePayer === this.deps.sponsor.address ? 'sponsor' : 'relay';
    const low = balance < this.deps.policy.lowFloatMicroCcd;
    const was = this.deps.metrics.value('facilitator_low_float', { account: role }) === 1n;
    this.deps.metrics.set('facilitator_balance_micro_ccd', balance, { account: role });
    this.deps.metrics.set('facilitator_low_float', low ? 1n : 0n, { account: role });
    if (low && !was) this.deps.log('warn', 'low float', { account: role, address: feePayer, balanceMicroCcd: balance.toString() });
    return balance;
  }

  /**
   * The daily limits a reservation must fit, each over its own pool of today's rows. Owner budgets
   * count every alias of the owner's account together.
   * - `/redeem`: the owner's redeem budget and the whole sponsor cap.
   * - x402 exact, `/sponsor/submit`, `/sponsor/build`: the owner's budget for these kinds, their
   *   shared cap (the sponsor cap less what is reserved for `/redeem`) and the whole sponsor cap.
   * - relayed `reportDefault`: the seller owner's relay budget and the report cap (the relay cap
   *   less the prune cap). An owner not in `policy.relayReservedOwners` gets the small per-owner
   *   relay budget and stops at the report cap less `policy.relayReservedDailyMicroEur`, so no
   *   seller owner can use up the reports of the operator's own sellers.
   * - relayed `pruneExpired`: the prune cap only (the relay account itself is the owner).
   */
  limitsFor(r: Pick<Reservation, 'kind' | 'owner' | 'feePayer' | 'entrypoint'>): Limit[] {
    const p = this.deps.policy;
    const owner = (kinds: readonly TxKind[], microEur = p.ownerDailyMicroEur): Limit => ({
      code: 'owner_budget_exceeded',
      message: `daily sponsorship budget of ${r.owner} is used up`,
      microEur,
      scope: { owner: r.owner, kinds },
    });
    const cap = (microEur: bigint, scope: SpendScope, message: string): Limit => ({
      code: 'global_cap_exceeded',
      message,
      microEur: microEur > 0n ? microEur : 0n,
      scope,
    });
    const feePayer = r.feePayer;
    if (feePayer === this.deps.relay.address) {
      if (r.entrypoint === BUREAU_ENTRYPOINTS.pruneExpired) {
        return [cap(p.pruneDailyMicroEur, { feePayer, entrypoints: [BUREAU_ENTRYPOINTS.pruneExpired] }, 'the daily cap of relayed pruneExpired calls is used up')];
      }
      const reports = { feePayer, entrypoints: [BUREAU_ENTRYPOINTS.reportDefault] };
      const reportCap = p.relayDailyMicroEur - p.pruneDailyMicroEur;
      if (p.relayReservedOwners.some((o) => sameAccount(o, r.owner))) {
        return [owner(['relay']), cap(reportCap, reports, 'the daily cap of relayed reports is used up')];
      }
      const reserved = p.relayReservedOwners.length > 0 ? p.relayReservedDailyMicroEur : 0n;
      return [
        owner(['relay'], p.relayOwnerDailyMicroEur),
        cap(reportCap - reserved, reports, 'the daily cap of relayed reports is used up'),
      ];
    }
    const whole = cap(p.sponsorDailyMicroEur, { feePayer }, 'the daily sponsorship cap is used up');
    if (r.kind === 'redeem') return [owner(['redeem']), whole];
    return [
      owner(SPONSOR_SHARED_KINDS),
      cap(
        p.sponsorDailyMicroEur - p.redeemReservedDailyMicroEur,
        { feePayer, kinds: SPONSOR_SHARED_KINDS },
        'the daily sponsorship cap for this kind of transaction is used up (the rest is kept for settlements)',
      ),
      whole,
    ];
  }

  /**
   * The recorded reply of `existing`, the ledger row of this request's key, when it is finished;
   * null while it is not. 409 `request_conflict` when the key was used for a different request.
   */
  replay(existing: LedgerRow, requestHash: string): Reply | null {
    if (existing.requestHash !== requestHash) {
      throw new FacilitatorError('request_conflict', 409, 'this request key was used for a different request');
    }
    if (existing.response !== null && (existing.status === 'finalized' || existing.status === 'rejected')) {
      this.deps.metrics.inc('facilitator_idempotent_replays_total', { kind: existing.kind });
      return JSON.parse(existing.response) as Reply;
    }
    return null;
  }

  /**
   * Runs one idempotent request: replays a recorded reply, resumes waiting for a submitted
   * transaction, resumes or releases a reservation an earlier attempt left, or prepares, reserves,
   * submits and waits.
   *
   * The transaction hash is recorded before the transaction is sent. A process that stops after
   * the node took the transaction therefore leaves a `reserved` row with that hash, and the next
   * attempt asks the node for it instead of preparing again (a second preparation would see the
   * used nonce or nothing due, and a relay would send a second transaction).
   *
   * Nothing is sent when the reservation was released before its hash could be recorded (another
   * process's recovery took it for abandoned): 409 `reservation_released`, and a retry prepares it
   * again.
   */
  async run(requestKey: string, requestHash: string, prepare: () => Promise<Prepared>): Promise<Reply> {
    const { ledger } = this.deps;
    const existing = await ledger.find(requestKey);
    if (existing !== null) {
      const recorded = this.replay(existing, requestHash);
      if (recorded !== null) return recorded;
      if (existing.status === 'submitted' && existing.txHash !== null) return this.#await(existing, existing.txHash);
      if (existing.status === 'reserved') {
        const resumed = await this.#resume(existing);
        if (resumed !== null) return resumed;
      }
    }
    const prepared = await prepare();
    const id = await ledger.reserve(prepared.reservation, this.limitsFor(prepared.reservation));
    const expected = transactionHash(prepared.finalized);
    if (!(await ledger.sending(id, expected))) throw reservationReleased();
    let txHash: string;
    try {
      txHash = await this.deps.chain.sendTransaction(prepared.finalized);
    } catch (e) {
      // The node may have taken it although the call failed (a lost answer): ask before releasing.
      let onChain: boolean;
      try {
        onChain = await this.#onChain(expected);
      } catch {
        throw this.unavailable('the submission failed and the node cannot say whether it has the transaction', e, { txHash: expected });
      }
      if (!onChain) {
        await ledger.release(id, 'submission_failed');
        this.deps.metrics.inc('facilitator_transactions_total', { kind: prepared.reservation.kind, outcome: 'submission_failed' });
        this.deps.log('warn', 'the node did not accept a transaction', { kind: prepared.reservation.kind, txHash: expected, error: messageOf(e) });
        throw new FacilitatorError('submission_failed', 502, 'the node did not accept the transaction');
      }
      this.deps.log('warn', 'submission answered with an error, but the node has the transaction', { txHash: expected, error: messageOf(e) });
      txHash = expected;
    }
    if (txHash !== expected) this.deps.log('warn', 'the node named another transaction hash', { expected, txHash });
    await ledger.submitted(id, txHash);
    const row = await ledger.find(requestKey);
    if (row === null) throw new Error(`ledger row ${requestKey} vanished`);
    return this.#await(row, txHash);
  }

  /**
   * Resolves the rows a stopped process left (call once at start, before or while serving). Every
   * row is handled in its sender's queue, so it never races a request for the same transaction:
   * - `submitted`: waits for the outcome and records it, as a retry would;
   * - `reserved` with a recorded hash the node has: recorded as submitted, then the same;
   * - any other `reserved` row never reached the node: released.
   * A row the node cannot be asked about, or whose transaction is not final within the
   * finalization timeout, stays as it is (`pending`); a retry or the next start resolves it.
   */
  async recover(): Promise<RecoveryReport> {
    const counts = { finalized: 0, rejected: 0, released: 0, pending: 0 };
    for (const row of await this.deps.ledger.unfinished(RECOVERABLE)) {
      try {
        const outcome = await this.inLane(row.sender, () => this.#recoverRow(row.requestKey));
        if (outcome !== 'skipped') counts[outcome]++;
      } catch (e) {
        counts.pending++;
        this.deps.log('warn', 'recovery deferred', { kind: row.kind, requestKey: row.requestKey, txHash: row.txHash, error: messageOf(e) });
      }
    }
    if (counts.finalized + counts.rejected + counts.released + counts.pending > 0) this.deps.log('info', 'ledger recovered', counts);
    return counts;
  }

  async #recoverRow(requestKey: string): Promise<'finalized' | 'rejected' | 'released' | 'skipped'> {
    const row = await this.deps.ledger.find(requestKey);
    if (row === null || (row.status !== 'submitted' && row.status !== 'reserved')) return 'skipped';
    const reply = await this.resume(row);
    if (reply === null) return 'released';
    return reply.status === 200 ? 'finalized' : 'rejected';
  }

  /**
   * Resolves a row an earlier attempt left unfinished (call it in the row's sender queue): a
   * `submitted` row, or a `reserved` row whose recorded hash the node has, is followed to its
   * outcome, which is recorded and returned; a `reserved` row the node never saw is released
   * (null), so the request may be prepared again. For an x402 `exact` row the reply's body is the
   * x402 `SettleResponse` the ledger keeps.
   */
  async resume(row: LedgerRow): Promise<Reply | null> {
    if (row.status === 'submitted' && row.txHash !== null) return this.#await(row, row.txHash);
    if (row.status === 'reserved') return this.#resume(row);
    return null;
  }

  /**
   * A `reserved` row an earlier attempt left: follows its transaction to the outcome when the node
   * has it; otherwise releases the row (it never reached the chain) and returns null.
   *
   * A row this process did not reserve that changed less than `policy.recoveryGraceMs` ago is
   * left alone (409 `request_in_progress`): during a deploy the previous process is still serving,
   * and may be about to send it. The release itself happens only if the row is still as it was
   * read: when its owner recorded a hash (or an outcome) meanwhile, the row is resolved as it is now.
   */
  async #resume(row: LedgerRow, reread = false): Promise<Reply | null> {
    if (row.txHash !== null && (await this.#onChain(row.txHash))) {
      this.deps.log('warn', 'resuming a transaction an interrupted attempt submitted', { kind: row.kind, txHash: row.txHash });
      await this.deps.ledger.submitted(row.id, row.txHash);
      return this.#await(row, row.txHash);
    }
    if (!this.deps.ledger.isMine(row.id) && row.ageMs < this.deps.policy.recoveryGraceMs) throw requestInProgress();
    if (await this.deps.ledger.release(row.id, 'abandoned', row.txHash)) return null;
    // Changed since it was read: another process is sending it, or has recorded what became of it.
    const current = await this.deps.ledger.find(row.requestKey);
    if (current === null || current.status === 'released') return null;
    if (reread) throw requestInProgress();
    if (current.status === 'reserved') return this.#resume(current, true);
    if (current.status === 'submitted' && current.txHash !== null) return this.#await(current, current.txHash);
    const recorded = recordedReply(current);
    if (recorded === null) throw requestInProgress();
    return recorded;
  }

  /**
   * Whether the node has the transaction (pending or finalized). A chain port without a status
   * read answers false. Throws 503 `chain_unavailable` when the node cannot be asked, so nothing is
   * released on a guess.
   */
  async #onChain(txHash: string): Promise<boolean> {
    const chain = this.deps.chain;
    if (chain.transactionStatus === undefined) return false;
    try {
      return (await chain.transactionStatus(txHash)) !== 'unknown';
    } catch (e) {
      throw this.unavailable(`cannot read the status of ${txHash}`, e, { txHash });
    }
  }

  async #await(row: LedgerRow, txHash: string): Promise<Reply> {
    let outcome: TxOutcome;
    try {
      outcome = await this.deps.chain.waitForFinalization(txHash, this.deps.policy.finalizationTimeoutMs);
    } catch (e) {
      this.deps.log('warn', 'finalization wait ended', { kind: row.kind, txHash, error: messageOf(e) });
      throw new FacilitatorError('finalization_timeout', 504, 'not finalized yet; retry the same request', { txHash });
    }
    const reply = row.kind === 'exact' ? exactReplyFor(this.deps.policy.network, row.sender, outcome) : replyFor(row.kind, outcome, row.amountMicroCcd);
    let costMicroEur = row.costMicroEur;
    try {
      costMicroEur = microCcdToMicroEur(outcome.feeMicroCcd, await this.rates());
    } catch {
      // Keep the estimate when the rate cannot be read; the CCD fee is exact either way.
    }
    await this.deps.ledger.settle(row.id, {
      status: outcome.ok ? 'finalized' : 'rejected',
      blockHash: outcome.blockHash,
      energyUsed: outcome.energyUsed,
      costMicroCcd: outcome.feeMicroCcd,
      costMicroEur,
      errorCode: outcome.ok ? null : 'transaction_rejected',
      // An exact row keeps the x402 SettleResponse, which ExactService replays.
      response: JSON.stringify(row.kind === 'exact' ? reply.body : reply),
    });
    this.deps.metrics.inc('facilitator_transactions_total', { kind: row.kind, outcome: outcome.ok ? 'finalized' : 'rejected' });
    this.deps.metrics.inc('facilitator_fees_micro_ccd_total', { payer: row.feePayer === this.deps.sponsor.address ? 'sponsor' : 'relay' }, outcome.feeMicroCcd);
    if (outcome.ok) this.deps.metrics.inc('facilitator_paid_calls_total', { kind: row.kind }, row.paidCalls);
    await this.checkFloat(row.feePayer).catch(() => undefined);
    this.deps.log(outcome.ok ? 'info' : 'warn', 'transaction finalized', {
      kind: row.kind,
      txHash,
      ok: outcome.ok,
      feeMicroCcd: outcome.feeMicroCcd.toString(),
    });
    return reply;
  }
}

export { sameAccount } from './account.js';

/** The 409 of a reservation another process may still be sending. */
function requestInProgress(): FacilitatorError {
  return new FacilitatorError('request_in_progress', 409, 'another process may still be sending this transaction; retry the same request in a minute');
}

/**
 * The reply a finished row recorded, as {@link Pipeline.resume} returns it (an exact row keeps the
 * x402 `SettleResponse`, which becomes the body); null for a row that is not finished.
 */
function recordedReply(row: LedgerRow): Reply | null {
  if (row.response === null || (row.status !== 'finalized' && row.status !== 'rejected')) return null;
  const parsed = JSON.parse(row.response) as unknown;
  if (row.kind === 'exact') return { status: row.status === 'finalized' ? 200 : 422, body: parsed as Record<string, unknown> };
  return parsed as Reply;
}

/** The 409 of a reservation released (by another process's recovery) before it was sent. */
export function reservationReleased(): FacilitatorError {
  return new FacilitatorError(
    'reservation_released',
    409,
    'the reservation was released before the transaction was sent; nothing was sent, retry the same request',
  );
}

/**
 * The x402 `SettleResponse` (as a reply body) for an exact payment followed to its outcome after a
 * stop: what the scheme's `settle` answers once its transfer is final. The transfer's recipient is
 * not checked again: the facilitator co-signed this very transaction only after the policy and the
 * scheme verified it pays `payTo`, and a retry with another transaction is a `payment_id_conflict`.
 */
export function exactReplyFor(network: string, payer: string, outcome: TxOutcome): Reply {
  if (!outcome.ok) {
    return {
      status: 422,
      body: {
        success: false,
        errorReason: 'transaction_rejected',
        errorMessage: `the transfer was rejected on chain: ${outcome.rejectReason ?? 'unknown'}`,
        transaction: outcome.txHash,
        network,
        payer,
      },
    };
  }
  return { status: 200, body: { success: true, network, transaction: outcome.txHash, payer } };
}

/** The reply for a finalized transaction of `kind`. */
export function replyFor(kind: TxKind, outcome: TxOutcome, amountMicroCcd: bigint): Reply {
  if (!outcome.ok) {
    const name = outcome.rejectCode === null ? null : bureauErrorName(outcome.rejectCode);
    return {
      status: 422,
      body: {
        error: 'transaction_rejected',
        message: `the transaction was rejected on chain: ${name ?? outcome.rejectReason ?? 'unknown'}`,
        txHash: outcome.txHash,
        blockHash: outcome.blockHash,
        rejectCode: outcome.rejectCode,
        bureauError: name,
      },
    };
  }
  const body: Record<string, unknown> = { txHash: outcome.txHash, blockHash: outcome.blockHash };
  if (kind === 'redeem') body['amount'] = amountMicroCcd.toString();
  return { status: 200, body };
}
