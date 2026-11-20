/**
 * Sends the buyer's sponsored bureau updates through the facilitator: `openTab` and `closeTab`
 * through `POST /sponsor/submit`, `settleTab` through `POST /redeem`.
 *
 * One worker per payer: updates from the same wallet run one at a time, so their nonces never race.
 * Each attempt reads the next nonce, dry-runs the call for its energy (`ceil(used × 1.2)`), signs
 * and sends. A `nonce_mismatch` rebuilds and re-signs; a `finalization_timeout` resends the same
 * transaction (the facilitator is idempotent on it and resumes waiting).
 *
 * A lost answer (`facilitator_unreachable`, or a 502/503/504 that did not come from the
 * facilitator, such as a proxy's while it restarts) leaves the outcome open: the facilitator may
 * have sent the transaction before it stopped. The sender reconciles. It reads the wallet's next
 * nonce on chain and sends the same signed transaction again, after waits of `delayMs` doubling to
 * `maxDelayMs`, up to `attempts` times within `budgetMs`. The facilitator keys the request by the transaction it
 * received ({@link sponsoredRequestKey}) and records the co-signed transaction's hash before it
 * sends it, so a restarted facilitator answers the resent request from its ledger: the transaction
 * on chain and its outcome, never a second transaction (the chain takes the nonce once). The
 * reconciliation ends with:
 * - the facilitator's answer: the real outcome, with the hash of the transaction on chain;
 * - `not_submitted` when the nonce is still unused and the transaction has expired: it never reached
 *   the chain and never can, so nothing was paid and a new request is safe;
 * - `submitted_unconfirmed` when the nonce is used on chain: this sender sends one transaction per
 *   wallet at a time, so the transaction it signed for that nonce was taken, but the facilitator has
 *   not answered with its hash and outcome yet;
 * - `facilitator_unreachable` when the nonce is unused and the transaction is still valid (or the
 *   chain could not be read).
 * Each of the three carries `requestKey`, `sender`, `nonce`, `expiry` and `chain` in its details.
 * The buyer cannot look the transaction up on chain by itself: its on-chain hash covers the
 * sponsor's signature, which only the facilitator makes. After `submitted_unconfirmed` or
 * `facilitator_unreachable`, {@link SponsoredSender.resendRedeem} sends the same redemption again
 * (`Tab.settle` does that first).
 */
import type { ContractAddress } from '@opentab/codec';
import type { AccountTxSigner } from '@opentab/keyd';
import { ClientError } from './errors.js';
import type { ClientChain, FacilitatorInfo, FacilitatorPort, RedeemResult, SubmitResult } from './ports.js';
import { energyWithMargin, signSponsoredUpdate, sponsoredRequestKey } from './tx.js';

/** How a request whose answer was lost is reconciled. */
export interface ReconcileOptions {
  /** Resends of the same transaction after a lost answer. Default 10. */
  readonly attempts?: number;
  /** Wait before the first resend, ms; each later wait doubles. Default 1 000. */
  readonly delayMs?: number;
  /** Longest wait, ms. Default 15 000 (the defaults wait about 105 s in all). */
  readonly maxDelayMs?: number;
  /**
   * No resend starts later than this after the first lost answer, ms (a facilitator that holds
   * requests until they time out would otherwise keep a caller for many minutes). Default 180 000.
   */
  readonly budgetMs?: number;
}

export interface SponsoredSenderOptions {
  readonly chain: ClientChain;
  readonly facilitator: FacilitatorPort;
  readonly bureau: ContractAddress;
  readonly now: () => number;
  /** Transaction expiry, seconds ahead. Default 300 (the facilitator accepts up to 600). */
  readonly expirySeconds?: number;
  /** Execution energy margin over the dry run, percent. Default 20. */
  readonly energyMarginPct?: number;
  /** Rebuilds after `nonce_mismatch`. Default 3. */
  readonly maxRebuilds?: number;
  /** Resends after `finalization_timeout`. Default 5. */
  readonly maxResends?: number;
  /** Reconciliation after a lost answer. */
  readonly reconcile?: ReconcileOptions;
  /** Waits between resends. Default a timer. */
  readonly sleep?: (ms: number) => Promise<void>;
}

/** Codes of a request whose outcome is still open after reconciliation: send it again later. */
export const UNRESOLVED_CODES: ReadonlySet<string> = new Set(['submitted_unconfirmed', 'facilitator_unreachable']);

/** Seconds past its expiry after which a transaction the chain does not have is taken as never sent. */
const EXPIRY_MARGIN_SECONDS = 30n;
/** Unanswered requests kept for {@link SponsoredSender.resendRedeem}. */
const MAX_UNANSWERED = 64;

/** A signed sponsored transaction this sender sent. */
interface Signed {
  readonly hex: string;
  readonly requestKey: string;
  readonly sender: string;
  readonly nonce: bigint;
  /** Unix seconds. */
  readonly expiry: bigint;
}

type ChainState = 'used' | 'unused' | 'expired' | 'unknown';

/** Whether the answer was lost after the request may have reached the facilitator. */
function lostAnswer(e: ClientError): boolean {
  return e.code === 'facilitator_unreachable' || (e.code === 'facilitator_error' && e.status !== null && e.status >= 502 && e.status <= 504);
}

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export class SponsoredSender {
  readonly #o: SponsoredSenderOptions;
  readonly #tails = new Map<string, Promise<unknown>>();
  readonly #unanswered = new Map<string, { readonly tx: Signed; readonly post: (hex: string) => Promise<RedeemResult> }>();
  #info: Promise<FacilitatorInfo> | undefined;

  constructor(opts: SponsoredSenderOptions) {
    this.#o = opts;
  }

  /** The facilitator's `/supported` answer (cached; a failure is retried next time). */
  info(): Promise<FacilitatorInfo> {
    this.#info ??= this.#o.facilitator
      .supported()
      .then((info) => {
        const b = this.#o.bureau;
        if (info.bureau.index !== b.index || info.bureau.subindex !== b.subindex) {
          throw new ClientError('wrong_facilitator', 'the facilitator sponsors another bureau instance');
        }
        return info;
      })
      .catch((e: unknown) => {
        this.#info = undefined;
        throw e;
      });
    return this.#info;
  }

  /** `POST /sponsor/submit` of an `openTab` or `closeTab` sent by `wallet`. */
  submit(wallet: AccountTxSigner, entrypoint: 'openTab' | 'closeTab', parameter: Uint8Array): Promise<SubmitResult> {
    return this.#serial(wallet.address, () => this.#send(wallet, entrypoint, parameter, 0n, (hex) => this.#o.facilitator.submit(hex)));
  }

  /** `POST /redeem` of a `settleTab` attaching `amount`, sent by `wallet`. */
  redeem(wallet: AccountTxSigner, tabId: bigint, parameter: Uint8Array, amount: bigint): Promise<RedeemResult> {
    const post = (hex: string): Promise<RedeemResult> => this.#o.facilitator.redeem(tabId, hex);
    return this.#serial(wallet.address, () => this.#send(wallet, 'settleTab', parameter, amount, post, (tx) => this.#remember(tx, post)));
  }

  /**
   * Sends a redemption whose outcome was left open (`submitted_unconfirmed` or
   * `facilitator_unreachable` with `details.requestKey`) again: the same signed transaction, in its
   * payer's queue, reconciled as the first time. Throws `unknown_request` when this sender holds no
   * such request (it was answered since, or this is another process).
   */
  resendRedeem(requestKey: string): Promise<RedeemResult> {
    const held = this.#unanswered.get(requestKey);
    if (held === undefined) return Promise.reject(new ClientError('unknown_request', `no unanswered redemption ${requestKey} is held here`));
    return this.#serial(held.tx.sender, async () => {
      try {
        const result = await this.#deliver(held.tx, held.post);
        this.#unanswered.delete(requestKey);
        return result;
      } catch (e) {
        if (!(e instanceof ClientError && UNRESOLVED_CODES.has(e.code))) this.#unanswered.delete(requestKey);
        throw e;
      }
    });
  }

  /**
   * Runs `task` in `payer`'s queue, after its earlier sponsored updates and before later ones (x402
   * exact payments use this: they spend the same wallet nonce).
   */
  exclusive<R>(payer: string, task: () => Promise<R>): Promise<R> {
    return this.#serial(payer, task);
  }

  async #send<R>(
    wallet: AccountTxSigner,
    entrypoint: string,
    parameter: Uint8Array,
    amount: bigint,
    post: (hex: string) => Promise<R>,
    unresolved?: (tx: Signed) => void,
  ): Promise<R> {
    const { chain, now } = this.#o;
    const { sponsor } = await this.info();
    const maxRebuilds = this.#o.maxRebuilds ?? 3;
    for (let build = 0; ; build++) {
      const nonce = await chain.nextNonce(wallet.address);
      const used = await chain.dryRun({ invoker: wallet.address, entrypoint, parameter, amount });
      const expiry = BigInt(Math.floor(now() / 1000) + (this.#o.expirySeconds ?? 300));
      const hex = await signSponsoredUpdate({
        sender: wallet,
        sponsor,
        bureau: this.#o.bureau,
        entrypoint,
        parameter,
        amount,
        executionEnergy: energyWithMargin(used, this.#o.energyMarginPct ?? 20),
        nonce,
        expiry,
      });
      const tx: Signed = { hex, requestKey: sponsoredRequestKey(hex), sender: wallet.address, nonce, expiry };
      try {
        return await this.#deliver(tx, post);
      } catch (e) {
        if (!(e instanceof ClientError)) throw e;
        if (e.code === 'nonce_mismatch' && build < maxRebuilds) continue;
        if (UNRESOLVED_CODES.has(e.code)) unresolved?.(tx);
        throw e;
      }
    }
  }

  /**
   * Posts one signed transaction until it has an answer: resends it after `finalization_timeout`,
   * and reconciles a lost answer (see the module comment).
   */
  async #deliver<R>(tx: Signed, post: (hex: string) => Promise<R>): Promise<R> {
    const maxResends = this.#o.maxResends ?? 5;
    const attempts = this.#o.reconcile?.attempts ?? 10;
    const maxDelay = this.#o.reconcile?.maxDelayMs ?? 15_000;
    let delay = this.#o.reconcile?.delayMs ?? 1_000;
    const budget = this.#o.reconcile?.budgetMs ?? 180_000;
    const sleep = this.#o.sleep ?? defaultSleep;
    let resends = 0;
    let lost = 0;
    /** When the first answer was lost (monotonic ms; the injected clock may stand still). */
    let lostSince: number | null = null;
    for (;;) {
      try {
        return await post(tx.hex);
      } catch (e) {
        if (!(e instanceof ClientError)) throw e;
        if (e.code === 'finalization_timeout' && resends < maxResends) {
          resends++;
          continue;
        }
        if (!lostAnswer(e)) throw e;
        // The facilitator may have sent the transaction before the answer was lost: ask the chain.
        const chain = await this.#chainState(tx);
        lostSince ??= performance.now();
        const outOfTime = performance.now() + delay - lostSince > budget;
        if (chain === 'expired' || lost >= attempts || outOfTime) throw this.#outcome(tx, chain, lost, e);
        lost++;
        await sleep(delay);
        delay = Math.min(delay * 2, maxDelay);
      }
    }
  }

  /** What the chain says of the transaction's nonce. */
  async #chainState(tx: Signed): Promise<ChainState> {
    let next: bigint;
    try {
      next = await this.#o.chain.nextNonce(tx.sender);
    } catch {
      return 'unknown';
    }
    if (next > tx.nonce) return 'used';
    return BigInt(Math.floor(this.#o.now() / 1000)) > tx.expiry + EXPIRY_MARGIN_SECONDS ? 'expired' : 'unused';
  }

  /** The error that reports a lost answer's outcome, as far as the chain can tell it. */
  #outcome(tx: Signed, chain: ChainState, resent: number, cause: ClientError): ClientError {
    const details = {
      requestKey: tx.requestKey,
      sender: tx.sender,
      nonce: tx.nonce.toString(),
      expiry: tx.expiry.toString(),
      chain,
      resent,
    };
    if (chain === 'expired') {
      return new ClientError(
        'not_submitted',
        `the facilitator did not answer, and the transaction never reached the chain: nonce ${tx.nonce} is unused and the transaction expired; nothing was sent, a new request is safe`,
        { details, cause },
      );
    }
    if (chain === 'used') {
      return new ClientError(
        'submitted_unconfirmed',
        `the facilitator did not answer after ${resent} resends, but nonce ${tx.nonce} of the wallet is used on chain (this sender sends one transaction per wallet at a time, so it is this one): send the same request again for its hash and outcome`,
        { details, cause },
      );
    }
    return new ClientError(
      'facilitator_unreachable',
      `the facilitator did not answer after ${resent} resends; the transaction is not on chain${chain === 'unknown' ? ' as far as the chain could be read' : ''} and stays valid until ${tx.expiry}: send the same request again`,
      { ...(cause.status === null ? {} : { status: cause.status }), details, cause },
    );
  }

  #remember(tx: Signed, post: (hex: string) => Promise<RedeemResult>): void {
    this.#unanswered.delete(tx.requestKey);
    this.#unanswered.set(tx.requestKey, { tx, post });
    while (this.#unanswered.size > MAX_UNANSWERED) {
      const oldest = this.#unanswered.keys().next().value;
      if (oldest === undefined) break;
      this.#unanswered.delete(oldest);
    }
  }

  /** Runs `task` after every earlier task of the same payer has finished. */
  #serial<R>(payer: string, task: () => Promise<R>): Promise<R> {
    const previous = this.#tails.get(payer) ?? Promise.resolve();
    const run = previous.then(task, task);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.#tails.set(payer, tail);
    void tail.then(() => {
      if (this.#tails.get(payer) === tail) this.#tails.delete(payer);
    });
    return run;
  }
}
