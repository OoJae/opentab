/**
 * {@link FacilitatorPort} over HTTP (services/facilitator/API.md). Answers are bounded and parsed
 * strictly; a refusal becomes a ClientError carrying the facilitator's error code and body.
 */
import { type ContractAddress, isAccountAddress } from '@opentab/codec';
import { z } from 'zod';
import { ClientError } from '../errors.js';
import type { FacilitatorInfo, FacilitatorPort, RedeemResult, SubmitResult } from '../ports.js';
import { errorCodeOf, readBody } from '../wire.js';

export interface HttpFacilitatorOptions {
  /** Facilitator base URL, e.g. `https://facilitator.example`. */
  readonly baseUrl: string;
  readonly fetch?: typeof fetch;
  /** Per request; a redemption waits for finalization. Default 90 s. */
  readonly timeoutMs?: number;
}

const MAX_RESPONSE_BYTES = 64 * 1024;
const u64 = z.string().regex(/^(0|[1-9][0-9]{0,19})$/).transform(BigInt).refine((v) => v < 1n << 64n);
const hash = z.string().regex(/^[0-9a-f]{64}$/);
const address = z.string().max(64).refine(isAccountAddress, 'an account address');

const supportedSchema = z
  .object({
    kinds: z
      .array(
        z
          .object({
            scheme: z.string().max(64),
            network: z.string().max(128),
            extra: z.object({ sponsor: address, relay: address, bureau: z.object({ index: u64, subindex: u64 }).strict() }).loose(),
          })
          .loose(),
      )
      .min(1)
      .max(16),
  })
  .loose();
const submitSchema = z.object({ txHash: hash, blockHash: hash }).strict();
const redeemSchema = z.object({ txHash: hash, blockHash: hash, amount: u64 }).strict();

export class HttpFacilitator implements FacilitatorPort {
  readonly #base: string;
  readonly #fetch: typeof fetch;
  readonly #timeoutMs: number;

  constructor(opts: HttpFacilitatorOptions) {
    this.#base = opts.baseUrl.replace(/\/+$/, '');
    this.#fetch = opts.fetch ?? fetch;
    this.#timeoutMs = opts.timeoutMs ?? 90_000;
  }

  async supported(): Promise<FacilitatorInfo> {
    const body = await this.#request('GET', '/supported');
    const parsed = supportedSchema.safeParse(body);
    const kind = parsed.success ? parsed.data.kinds[0] : undefined;
    if (kind === undefined) throw new ClientError('malformed_response', 'GET /supported is not a facilitator answer');
    const bureau: ContractAddress = { index: kind.extra.bureau.index, subindex: kind.extra.bureau.subindex };
    return { sponsor: kind.extra.sponsor, relay: kind.extra.relay, bureau, network: kind.network };
  }

  async submit(transaction: string): Promise<SubmitResult> {
    const parsed = submitSchema.safeParse(await this.#request('POST', '/sponsor/submit', { transaction }));
    if (!parsed.success) throw new ClientError('malformed_response', 'POST /sponsor/submit returned an unexpected body');
    return parsed.data;
  }

  async redeem(tabId: bigint, transaction: string): Promise<RedeemResult> {
    const parsed = redeemSchema.safeParse(await this.#request('POST', '/redeem', { tabId: tabId.toString(), transaction }));
    if (!parsed.success) throw new ClientError('malformed_response', 'POST /redeem returned an unexpected body');
    return parsed.data;
  }

  async #request(method: 'GET' | 'POST', path: string, body?: unknown): Promise<unknown> {
    // One deadline over the request and reading its answer to the end.
    const signal = AbortSignal.timeout(this.#timeoutMs);
    let res: Response;
    let bytes: Uint8Array | null;
    try {
      res = await this.#fetch(`${this.#base}${path}`, {
        method,
        headers: body === undefined ? { accept: 'application/json' } : { 'content-type': 'application/json', accept: 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        redirect: 'error',
        signal,
      });
      bytes = await readBody(res, MAX_RESPONSE_BYTES, signal);
    } catch (e) {
      throw new ClientError('facilitator_unreachable', `${method} ${path} failed: ${(e as Error).message}`, { cause: e });
    }
    if (bytes === null) throw new ClientError('malformed_response', `${method} ${path}: the answer is too large`, { status: res.status });
    let json: unknown = null;
    try {
      json = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown;
    } catch {
      // A non-JSON answer is reported below with the status.
    }
    if (res.ok) return json;
    const err = errorCodeOf(json);
    const details = json !== null && typeof json === 'object' && !Array.isArray(json) ? (json as Record<string, unknown>) : {};
    throw new ClientError(err?.error ?? 'facilitator_error', `${method} ${path}: ${res.status} ${err?.message ?? ''}`.trim(), {
      status: res.status,
      details,
    });
  }
}
