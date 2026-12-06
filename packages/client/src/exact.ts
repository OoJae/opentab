/**
 * x402 `exact` one-off purchases (spec §4, the first accept of a 402): one sponsored CCD transfer
 * from the buyer wallet to the seller's agentWallet, verified and settled by the facilitator, whose
 * sponsor pays the fee (`extra.feePayer`).
 *
 * The payment is built by @x402/core 2.31.0's `x402Client` with @x402/concordium 2.31.0's
 * `ExactConcordiumScheme`:
 * - spend controls allow CCD only (`allowedAssets: [CCD]`, capped per payment) and a policy drops
 *   every other asset, so x402's default Concordium asset (a PLT) is refused too;
 * - every payment carries a fresh `payment-identifier` (@x402/extensions 2.31.0), which the
 *   facilitator requires for idempotency;
 * - the scheme reads the sender nonce through the client's chain port instead of opening its own
 *   gRPC connection;
 * - the scheme builds the sponsored transfer, then the buyer wallet's `AccountTxSigner` signs it as
 *   sender (the wallet sees the whole transaction, as ccd-signer requires); the scheme's own
 *   signature slot only ever holds a placeholder that never leaves this module.
 */
import { AccountAddress, AccountTransactionType, type AccountTransactionSignature, SequenceNumber, Transaction } from '@concordium/web-sdk';
import type { AccountTxSigner } from '@opentab/keyd';
import { ExactConcordiumScheme } from '@x402/concordium/exact/client';
import { type ClientExtension, type PaymentPolicy, x402Client } from '@x402/core/client';
import { decodePaymentRequiredHeader, decodePaymentResponseHeader, encodePaymentSignatureHeader } from '@x402/core/http';
import type { Network, PaymentPayload, PaymentRequired, PaymentRequirements, SettleResponse } from '@x402/core/types';
import {
  appendPaymentIdentifierToExtensions,
  extractPaymentIdentifier,
  generatePaymentId,
  isPaymentIdentifierExtension,
  isValidPaymentId,
  PAYMENT_IDENTIFIER,
} from '@x402/extensions/payment-identifier';
import { z } from 'zod';
import { ClientError } from './errors.js';

/** The only asset this client pays with `exact`. */
export const CCD_ASSET = 'CCD';
/** The x402 scheme of a one-off payment. */
export const EXACT_SCHEME = 'exact';
/** Default cap on one exact payment: 25 CCD in microCCD. */
export const DEFAULT_MAX_EXACT_AMOUNT = 25_000_000n;

const MAX_HEADER_CHARS = 16 * 1024;

export interface ExactPayerOptions {
  /** The buyer wallet: it signs the transfer as sender. */
  readonly wallet: AccountTxSigner;
  /** CAIP-2 network this payer pays on. */
  readonly network: string;
  /** The wallet's next nonce (the client's chain port). */
  readonly nextNonce: (address: string) => Promise<bigint>;
  /** Most one exact payment may cost, microCCD. Default {@link DEFAULT_MAX_EXACT_AMOUNT}. */
  readonly maxAmount?: bigint;
  /**
   * Most all payments this payer signs may cost together, microCCD. A payment that would go over it
   * is refused `exact_budget_exhausted` before it is signed. Default: no total (each payment is
   * still capped by `maxAmount`).
   */
  readonly budget?: bigint;
  /** A fresh payment id per payment. Default `generatePaymentId()` of @x402/extensions. */
  readonly paymentId?: () => string;
}

/** A signed exact payment, ready to send. */
export interface ExactPayment {
  readonly payload: PaymentPayload;
  /** The `PAYMENT-SIGNATURE` header value. */
  readonly header: string;
  /** The payment-identifier the payment names. */
  readonly paymentId: string;
  /** The accept it pays. */
  readonly requirements: PaymentRequirements;
}

/** What {@link ExactPayer.purchase} paid, and the seller's settlement if it sent one. */
export interface ExactPaymentInfo {
  readonly paymentId: string;
  readonly requirements: PaymentRequirements;
  /** The seller's `PAYMENT-RESPONSE` (the facilitator's SettleResponse), or null. */
  readonly settlement: SettleResponse | null;
}

/** The seller's answer to a request paid with exact; `payment` is null when no payment was needed. */
export interface ExactPurchase {
  readonly response: Response;
  readonly payment: ExactPaymentInfo | null;
}

/** The request {@link ExactPayer.purchase} sends twice: unpaid, then paid. */
export interface ExactRequest {
  readonly url: URL;
  readonly method: string;
  readonly headers: Headers;
  /** null for GET and HEAD. */
  readonly body: Uint8Array | null;
}

const acceptSchema = z
  .object({
    scheme: z.string().max(64),
    network: z.string().max(128),
    asset: z.string().max(256),
    amount: z.string().max(40),
    payTo: z.string().max(128),
    maxTimeoutSeconds: z.number().int(),
    extra: z.record(z.string().max(64), z.unknown()),
  })
  .loose();

const paymentRequiredSchema = z
  .object({
    x402Version: z.literal(2),
    error: z.string().max(256).optional(),
    resource: z.object({ url: z.string().max(2048) }).loose(),
    accepts: z.array(z.unknown()).max(16),
    extensions: z.record(z.string().max(64), z.unknown()).optional(),
  })
  .loose();

/**
 * Reads a `PAYMENT-REQUIRED` header (bounded) and returns it with only the well-formed `exact`
 * accepts on `network`; null when it offers none.
 */
export function exactOffer(header: string, network: string): PaymentRequired | null {
  if (header.length > MAX_HEADER_CHARS) throw new ClientError('malformed_response', 'PAYMENT-REQUIRED is too large');
  let decoded: unknown;
  try {
    decoded = decodePaymentRequiredHeader(header.trim());
  } catch (e) {
    throw new ClientError('malformed_response', `PAYMENT-REQUIRED is not base64 JSON: ${(e as Error).message}`);
  }
  const parsed = paymentRequiredSchema.safeParse(decoded);
  if (!parsed.success) throw new ClientError('malformed_response', 'PAYMENT-REQUIRED is not an x402 v2 PaymentRequired');
  const accepts = parsed.data.accepts.flatMap((a) => {
    const accept = acceptSchema.safeParse(a);
    return accept.success && accept.data.scheme === EXACT_SCHEME && accept.data.network === network ? [accept.data as PaymentRequirements] : [];
  });
  if (accepts.length === 0) return null;
  return { ...(parsed.data as unknown as PaymentRequired), accepts };
}

/** Only CCD: x402's default Concordium asset is a PLT and would otherwise pass spend controls. */
const ccdOnly: PaymentPolicy = (_version, requirements) => requirements.filter((r) => r.asset === CCD_ASSET);

/** Adds a fresh payment-identifier to every payment (declared by the server or not). */
function paymentIdentifier(next: () => string): ClientExtension {
  return {
    key: PAYMENT_IDENTIFIER,
    enrichPaymentPayload: async (payload) => {
      const id = next();
      if (!isValidPaymentId(id)) throw new ClientError('invalid_payment_id', 'a payment id is 16-128 characters of [A-Za-z0-9_-]');
      const extensions = structuredClone(payload.extensions ?? {}) as Record<string, unknown>;
      if (isPaymentIdentifierExtension(extensions[PAYMENT_IDENTIFIER])) appendPaymentIdentifierToExtensions(extensions, id);
      else extensions[PAYMENT_IDENTIFIER] = { info: { required: false, id } };
      return { ...payload, extensions };
    },
  };
}

/** The scheme signs with this; the wallet's signature replaces it before anything is sent. */
const PLACEHOLDER_SIGNER = {
  sign: async (): Promise<AccountTransactionSignature> => ({ 0: { 0: '00'.repeat(64) } }),
  getSignatureCount: (): bigint => 1n,
};

/**
 * Points the scheme's chain reads (the sender nonce) at the client's chain port. @x402/concordium
 * 2.31.0 opens a TLS gRPC connection per payment in its private `createGrpcClient`; this replaces
 * that method on the instance and fails loudly if a later version drops it.
 */
function readNoncesThrough(scheme: ExactConcordiumScheme, nextNonce: (address: string) => Promise<bigint>): void {
  if (typeof (scheme as unknown as { createGrpcClient?: unknown }).createGrpcClient !== 'function') {
    throw new Error('@x402/concordium ExactConcordiumScheme has no createGrpcClient to redirect; pin 2.31.0');
  }
  Object.defineProperty(scheme, 'createGrpcClient', {
    value: () => ({
      getNextAccountNonce: async (address: AccountAddress.Type) => ({
        nonce: SequenceNumber.create(await nextNonce(AccountAddress.toBase58(address))),
        allFinal: true,
      }),
      getTokenInfo: async () => {
        throw new ClientError('exact_not_allowed', 'only CCD is paid with exact');
      },
    }),
  });
}

function isSelectionRefusal(e: unknown): boolean {
  const message = e instanceof Error ? e.message : '';
  return /spendControls|filtered out by policies|No network\/scheme registered/.test(message);
}

/** Builds, signs and sends x402 exact payments for one buyer wallet. */
export class ExactPayer {
  readonly #o: ExactPayerOptions;
  readonly #client: x402Client;
  /** microCCD of the payments signed so far (counted against `budget`). */
  #spent = 0n;

  constructor(opts: ExactPayerOptions) {
    const maxAmount = opts.maxAmount ?? DEFAULT_MAX_EXACT_AMOUNT;
    if (maxAmount < 0n) throw new RangeError('maxAmount must not be negative');
    if (opts.budget !== undefined && opts.budget < 0n) throw new RangeError('budget must not be negative');
    this.#o = opts;
    const scheme = new ExactConcordiumScheme({ accountAddress: AccountAddress.fromBase58(opts.wallet.address), signer: PLACEHOLDER_SIGNER });
    readNoncesThrough(scheme, opts.nextNonce);
    const network = opts.network as Network;
    this.#client = x402Client
      .fromConfig({
        schemes: [{ network, client: scheme }],
        spendControls: { allowedAssets: [{ network, asset: CCD_ASSET, maxAmountPerPayment: maxAmount.toString() }] },
        policies: [ccdOnly],
      })
      .registerExtension(paymentIdentifier(opts.paymentId ?? (() => generatePaymentId())));
  }

  /** microCCD of the payments this payer has signed (each counts once signed, whether or not it settled). */
  get spent(): bigint {
    return this.#spent;
  }

  /** Builds and signs the payment of one exact accept of `offer` (from {@link exactOffer}). */
  async pay(offer: PaymentRequired): Promise<ExactPayment> {
    let built: PaymentPayload;
    try {
      built = await this.#client.createPaymentPayload(offer);
    } catch (e) {
      if (e instanceof ClientError) throw e;
      const code = isSelectionRefusal(e) ? 'exact_not_allowed' : 'exact_payment_failed';
      throw new ClientError(code, `no exact payment: ${(e as Error).message}`, { cause: e });
    }
    const requirements = built.accepted;
    const amount = this.#reserve(requirements);
    let signedTransaction: unknown;
    try {
      signedTransaction = await this.#sign(built.payload['signedTransaction'], requirements);
    } catch (e) {
      // Never signed, never sent: it does not count.
      this.#spent -= amount;
      throw e;
    }
    const payload: PaymentPayload = { ...built, payload: { ...built.payload, signedTransaction } };
    const paymentId = extractPaymentIdentifier(payload);
    if (paymentId === null) throw new ClientError('exact_payment_failed', 'the payment names no payment-identifier');
    return { payload, header: encodePaymentSignatureHeader(payload), paymentId, requirements };
  }

  /**
   * Sends `request` unpaid; when the answer is a 402 offering exact on this network, pays it and
   * sends the request again with the payment. `send` runs each attempt; `exclusive` runs the
   * payment and the paid attempt (the wallet's nonce must not race another transaction).
   */
  async purchase(
    request: ExactRequest,
    send: (headers: Headers) => Promise<Response>,
    exclusive: <R>(task: () => Promise<R>) => Promise<R> = (task) => task(),
  ): Promise<ExactPurchase> {
    const unpaid = await send(new Headers(request.headers));
    if (unpaid.status !== 402) return { response: unpaid, payment: null };
    const header = unpaid.headers.get('PAYMENT-REQUIRED');
    await unpaid.body?.cancel().catch(() => undefined);
    const offer = header === null ? null : exactOffer(header, this.#o.network);
    if (offer === null) {
      throw new ClientError('no_exact_offer', `${request.url.origin} offers no x402 exact payment on ${this.#o.network}; open a tab instead`, {
        status: 402,
      });
    }
    return exclusive(async () => {
      const payment = await this.pay(offer);
      const headers = new Headers(request.headers);
      headers.set('PAYMENT-SIGNATURE', payment.header);
      const response = await send(headers);
      return { response, payment: { paymentId: payment.paymentId, requirements: payment.requirements, settlement: settlementOf(response) } };
    });
  }

  /** Counts the accept's amount against the budget, or refuses it `exact_budget_exhausted`; returns the amount. */
  #reserve(requirements: PaymentRequirements): bigint {
    let amount: bigint;
    try {
      amount = BigInt(requirements.amount);
    } catch {
      throw new ClientError('exact_payment_failed', `the accept's amount ${requirements.amount} is not microCCD`);
    }
    const budget = this.#o.budget;
    if (budget !== undefined && this.#spent + amount > budget) {
      throw new ClientError(
        'exact_budget_exhausted',
        `an exact payment of ${amount} microCCD would take this client's exact payments to ${this.#spent + amount}, over its budget of ${budget}`,
        { details: { amount: amount.toString(), spent: this.#spent.toString(), budget: budget.toString() } },
      );
    }
    this.#spent += amount;
    return amount;
  }

  /** Checks the transfer the scheme built and signs it with the wallet as sender. */
  async #sign(json: unknown, requirements: PaymentRequirements): Promise<unknown> {
    let signable: Transaction.Signable;
    try {
      signable = Transaction.signableFromJSON(json);
    } catch (e) {
      throw new ClientError('exact_payment_failed', `the scheme built no transaction: ${(e as Error).message}`, { cause: e });
    }
    const feePayer = requirements.extra['feePayer'];
    const p = signable.payload;
    if (
      signable.version !== 1 ||
      signable.header.sender.address !== this.#o.wallet.address ||
      signable.header.sponsor?.account.address !== feePayer ||
      p.type !== AccountTransactionType.Transfer ||
      p.toAddress.address !== requirements.payTo ||
      p.amount.microCcdAmount !== BigInt(requirements.amount)
    ) {
      throw new ClientError('exact_payment_failed', 'the built transaction is not the sponsored CCD transfer the accept asks for');
    }
    const sender = await this.#o.wallet.signAsSender(signable);
    return { ...(json as Record<string, unknown>), signatures: { sender } };
  }
}

/** The seller's PAYMENT-RESPONSE as an x402 SettleResponse, or null when absent or malformed. */
function settlementOf(res: Response): SettleResponse | null {
  const header = res.headers.get('PAYMENT-RESPONSE');
  if (header === null || header.length > MAX_HEADER_CHARS) return null;
  try {
    const decoded = decodePaymentResponseHeader(header.trim());
    return typeof decoded.success === 'boolean' ? decoded : null;
  } catch {
    return null;
  }
}
