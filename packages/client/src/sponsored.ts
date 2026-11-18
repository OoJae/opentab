/**
 * Sends the buyer's sponsored bureau updates through the facilitator: `openTab` and `closeTab`
 * through `POST /sponsor/submit`, `settleTab` through `POST /redeem`.
 *
 * One worker per payer: updates from the same wallet run one at a time, so their nonces never race.
 * Each attempt reads the next nonce, dry-runs the call for its energy (`ceil(used × 1.2)`), signs
 * and sends. A `nonce_mismatch` rebuilds and re-signs; a `finalization_timeout` resends the same
 * transaction (the facilitator is idempotent on it and resumes waiting).
 */
import type { ContractAddress } from '@opentab/codec';
import type { AccountTxSigner } from '@opentab/keyd';
import { ClientError } from './errors.js';
import type { ClientChain, FacilitatorInfo, FacilitatorPort, RedeemResult, SubmitResult } from './ports.js';
import { energyWithMargin, signSponsoredUpdate } from './tx.js';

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
}

export class SponsoredSender {
  readonly #o: SponsoredSenderOptions;
  readonly #tails = new Map<string, Promise<unknown>>();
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
    return this.#serial(wallet.address, () =>
      this.#send(wallet, 'settleTab', parameter, amount, (hex) => this.#o.facilitator.redeem(tabId, hex)),
    );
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
  ): Promise<R> {
    const { chain, now } = this.#o;
    const { sponsor } = await this.info();
    const maxRebuilds = this.#o.maxRebuilds ?? 3;
    const maxResends = this.#o.maxResends ?? 5;
    for (let build = 0; ; build++) {
      const nonce = await chain.nextNonce(wallet.address);
      const used = await chain.dryRun({ invoker: wallet.address, entrypoint, parameter, amount });
      const hex = await signSponsoredUpdate({
        sender: wallet,
        sponsor,
        bureau: this.#o.bureau,
        entrypoint,
        parameter,
        amount,
        executionEnergy: energyWithMargin(used, this.#o.energyMarginPct ?? 20),
        nonce,
        expiry: BigInt(Math.floor(now() / 1000) + (this.#o.expirySeconds ?? 300)),
      });
      for (let resend = 0; ; resend++) {
        try {
          return await post(hex);
        } catch (e) {
          if (!(e instanceof ClientError)) throw e;
          if (e.code === 'finalization_timeout' && resend < maxResends) continue;
          if (e.code === 'nonce_mismatch' && build < maxRebuilds) break;
          throw e;
        }
      }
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
