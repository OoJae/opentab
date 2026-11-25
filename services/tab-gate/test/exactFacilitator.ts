/**
 * A fake of the facilitator's x402 exact routes for the tab-gate tests (no chain, no keys).
 */
import { accountAddressFromBase58, toHex } from '@opentab/codec';
import type { ExactOffer } from '../src/index.js';
import { EXACT_PRICE, NETWORK, PAY_TO } from './helpers.js';

interface Body {
  paymentPayload: { payload: { signedTransaction: { header: { sender: string; nonce: number | string } } } };
}

/**
 * A facilitator as services/facilitator/API.md describes it: settling a payment again replays the
 * recorded SettleResponse (no second transfer), `/verify` of a settled payment answers
 * `extra.settled` with its transaction, and a sender nonce executes once.
 */
export class IdempotentFacilitator {
  /** Recorded settlements by signed payload. */
  readonly settled = new Map<string, Record<string, unknown>>();
  /** Nonces used on chain, per account (aliases are one account). */
  readonly #nonces = new Set<string>();
  /** Transfers that reached the chain. */
  transfers = 0;
  readonly posted: string[] = [];
  /** What happens to the next `/settle` answer after the facilitator recorded the settlement. */
  settleFault: 'lose' | 'hang' | null = null;
  readonly logs: { level: string; msg: string }[] = [];
  readonly offer: ExactOffer;

  constructor() {
    this.offer = {
      priceMicroCcd: BigInt(EXACT_PRICE),
      feePayer: PAY_TO,
      facilitatorUrl: 'https://fac.example',
      fetch: (async (input: string | URL | Request, init?: RequestInit) => this.#handle(new Request(input, init))) as typeof fetch,
      log: (level, msg) => this.logs.push({ level, msg }),
    };
  }

  /** Settles a payment header here, as if the gate's request had reached the facilitator. */
  settleDirectly(header: string): string {
    const payment = JSON.parse(Buffer.from(header, 'base64').toString('utf8')) as Body['paymentPayload'];
    return String(this.#settle(payment)['transaction']);
  }

  #settle(payment: Body['paymentPayload']): Record<string, unknown> {
    const key = JSON.stringify(payment.payload);
    const known = this.settled.get(key);
    if (known !== undefined) return known;
    const { sender, nonce } = payment.payload.signedTransaction.header;
    const used = `${toHex(accountAddressFromBase58(sender).subarray(0, 29))}:${BigInt(nonce)}`;
    if (this.#nonces.has(used)) return { success: false, errorReason: 'preflight_nonce_mismatch', transaction: '', network: NETWORK, payer: '' };
    this.#nonces.add(used);
    this.transfers++;
    const result = { success: true, transaction: `${this.transfers.toString(16).padStart(2, '0')}`.repeat(32), network: NETWORK, payer: sender };
    this.settled.set(key, result);
    return result;
  }

  async #handle(r: Request): Promise<Response> {
    const path = new URL(r.url).pathname;
    this.posted.push(path);
    const body = (await r.json()) as Body;
    const payer = body.paymentPayload.payload.signedTransaction.header.sender;
    if (path === '/verify') {
      const known = this.settled.get(JSON.stringify(body.paymentPayload.payload));
      return Response.json(known === undefined ? { isValid: true, payer } : { isValid: true, payer, extra: { settled: true, transaction: known['transaction'] } });
    }
    const result = this.#settle(body.paymentPayload);
    const fault = this.settleFault;
    this.settleFault = null;
    if (fault === 'lose') throw new TypeError('fetch failed: other side closed');
    if (fault === 'hang') return new Promise<Response>(() => undefined);
    return Response.json(result);
  }
}
