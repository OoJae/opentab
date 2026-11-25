/**
 * The contract-ops run's journal: every transaction noted before it is sent, and the record on disk
 * that keeps them (record.ts). closeLine and pruneExpired cannot be repeated, so no hash that went
 * out may be lost with the run:
 *
 * - each transaction is noted, and the partial record rewritten, after it is signed and before it is
 *   sent ({@link noting}); a transaction whose note cannot be written is never sent;
 * - the partial record is rewritten after each leg, and with the error when the run fails;
 * - a run that finishes writes the complete record and then removes the partial one.
 *
 * The files are written through {@link JournalFiles}, so tests drive the journal without a disk or a
 * chain. run.ts gives it the real files in `e2e/runs`.
 */
import type { OwnerSigner } from '@opentab/onboard';
import type { PartialRun, SentTx } from './record.js';

/** The partial record's reason while the run is still going (rewritten when it ends). */
export const IN_PROGRESS = 'the run had not finished when this record was written; it is rewritten when the run ends';

/** Where the journal keeps the record. `R` is what writing the complete record hands back to the run. */
export interface JournalFiles<R> {
  /** Writes the record's files: the complete record when `partial` is null, else the partial one. */
  readonly write: (partial: PartialRun | null, sent: readonly SentTx[]) => Promise<R>;
  /** Removes the files of the partial record (`partial`) or of the complete one, where they exist. */
  readonly remove: (partial: boolean) => Promise<void>;
}

/** What {@link RunJournal.fail} did with the record. */
export type FailOutcome<R> =
  /** The complete record was written before the failure: it stands. */
  | { readonly kind: 'complete' }
  /** Nothing was sent: there is nothing to record. */
  | { readonly kind: 'nothing sent' }
  | { readonly kind: 'partial written'; readonly stoppedIn: string; readonly record: R }
  /** The partial record could not be written: `sent` is every hash handed to the node, for the log. */
  | { readonly kind: 'unwritten'; readonly sent: readonly string[]; readonly error: unknown };

export class RunJournal<R> {
  readonly #files: JournalFiles<R>;
  /** The step the run is in, for `stoppedIn`. */
  readonly #stepNow: () => string;
  readonly #sent: SentTx[] = [];
  #complete = false;

  constructor(files: JournalFiles<R>, stepNow: () => string) {
    this.#files = files;
    this.#stepNow = stepNow;
  }

  /** Every transaction noted, in the order signed. */
  get sent(): readonly SentTx[] {
    return this.#sent;
  }

  /** Rewrites the partial record, saying the run is still going. */
  async persist(): Promise<void> {
    await this.#files.write({ stoppedIn: this.#stepNow(), reason: IN_PROGRESS }, this.#sent);
  }

  /**
   * Notes `tx`, signed and about to be sent, and rewrites the partial record. When the record cannot
   * be written the note is withdrawn and the error thrown, so the caller does not send it: every hash
   * the journal lists was handed to the node.
   */
  async note(tx: SentTx): Promise<void> {
    this.#sent.push(tx);
    try {
      await this.persist();
    } catch (e) {
      this.#sent.pop();
      throw e;
    }
  }

  /** Writes the complete record, then removes the partial one. */
  async finish(): Promise<R> {
    const out = await this.#files.write(null, this.#sent);
    this.#complete = true;
    await this.#files.remove(true);
    return out;
  }

  /**
   * After the run failed with `error`: unless the complete record was written, writes the partial
   * record with the error. Whatever part of the complete record a failed {@link finish} left on disk
   * is removed first, so a run never leaves both. Never throws: a failure to write is returned with
   * the hashes, for the log.
   */
  async fail(error: unknown): Promise<FailOutcome<R>> {
    if (this.#complete) return { kind: 'complete' };
    if (this.#sent.length === 0) {
      // A partial record on disk now can only be part of a note that failed, of a transaction never
      // sent: it would list a hash that did not go out.
      await this.#files.remove(true).catch(() => {});
      return { kind: 'nothing sent' };
    }
    const stoppedIn = this.#stepNow();
    try {
      await this.#files.remove(false);
      const record = await this.#files.write({ stoppedIn, reason: error instanceof Error ? error.message : String(error) }, this.#sent);
      return { kind: 'partial written', stoppedIn, record };
    } catch (writeError) {
      return { kind: 'unwritten', sent: this.#sent.map((t) => t.hash), error: writeError };
    }
  }
}

/**
 * `signer`, running `beforeSend` with each transaction it signs before the transaction is returned to
 * be sent: when `beforeSend` throws, the signed transaction is never returned, so never sent.
 */
export function noting(signer: OwnerSigner, beforeSend: (txHash: string) => Promise<void>): OwnerSigner {
  return {
    address: signer.address,
    signUpdate: async (update, opts) => {
      const signed = await signer.signUpdate(update, opts);
      await beforeSend(signed.txHash);
      return signed;
    },
  };
}
