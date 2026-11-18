/**
 * {@link RelayPort} over the facilitator's HTTP API: `POST /relay` with
 * `{ entrypoint: "reportDefault" | "pruneExpired", parameter: "<hex>" }`, answered with
 * `200 { txHash, blockHash }` once the transaction from relay account R is finalized, or a
 * `4xx/5xx { error, message }`. Responses are size-bounded and parsed strictly.
 */
import { toHex } from '@opentab/codec';
import { z } from 'zod';
import type { RelayEntrypoint, RelayPort, RelayResult } from '../ports.js';
import { readLimited } from '../util/readLimited.js';

export class RelayError extends Error {
  override readonly name = 'RelayError';
  /** HTTP status, or null when no response arrived. */
  readonly status: number | null;
  /** The facilitator's snake_case error code, or a local one. */
  readonly code: string;
  /**
   * The tab_bureau reject name (spec §3.11, e.g. `TooEarly`, `NoDebt`) when the facilitator's dry run
   * or the finalized transaction was refused by the contract (`422 dry_run_failed` /
   * `transaction_rejected` carry `bureauError`), else null.
   */
  readonly bureauError: string | null;
  /** The contract's reject code (e.g. -7326), else null. */
  readonly rejectCode: number | null;

  constructor(
    status: number | null,
    code: string,
    message: string,
    chain: { readonly bureauError?: string | null; readonly rejectCode?: number | null } = {},
  ) {
    super(`relay ${code}: ${message}`);
    this.status = status;
    this.code = code;
    this.bureauError = chain.bureauError ?? null;
    this.rejectCode = chain.rejectCode ?? null;
  }
}

export interface HttpRelayOptions {
  /** The facilitator base URL, e.g. `https://facilitator.example`. */
  readonly baseUrl: string;
  readonly fetch?: typeof fetch;
  /** The relay waits for finalization. Default 120 000 ms. */
  readonly timeoutMs?: number;
  /** Default 64 KiB. */
  readonly maxResponseBytes?: number;
  /** Extra request headers (for example an API key). */
  readonly headers?: Readonly<Record<string, string>>;
}

const hash = z.string().regex(/^[0-9a-f]{64}$/);
const okSchema = z.object({ txHash: hash, blockHash: hash }).loose();
const errorSchema = z.object({ error: z.string().regex(/^[a-z0-9_]{1,64}$/), message: z.string().max(2048) }).loose();
/** The contract reject the facilitator reports; each field is taken only when well formed. */
const bureauErrorSchema = z.string().regex(/^[A-Za-z]{1,40}$/);
const rejectCodeSchema = z.number().int().min(-0x8000_0000).max(0x7fff_ffff);

function chainRejectOf(body: Record<string, unknown>): { bureauError: string | null; rejectCode: number | null } {
  const name = bureauErrorSchema.safeParse(body['bureauError']);
  const code = rejectCodeSchema.safeParse(body['rejectCode']);
  return { bureauError: name.success ? name.data : null, rejectCode: code.success ? code.data : null };
}

export class HttpRelayClient implements RelayPort {
  readonly #url: URL;
  readonly #fetch: typeof fetch;
  readonly #timeoutMs: number;
  readonly #maxBytes: number;
  readonly #headers: Readonly<Record<string, string>>;

  constructor(opts: HttpRelayOptions) {
    const base = new URL(opts.baseUrl.endsWith('/') ? opts.baseUrl : `${opts.baseUrl}/`);
    if (base.protocol !== 'https:' && base.protocol !== 'http:') throw new TypeError('the facilitator URL must be http(s)');
    this.#url = new URL('relay', base);
    this.#fetch = opts.fetch ?? fetch;
    this.#timeoutMs = opts.timeoutMs ?? 120_000;
    this.#maxBytes = opts.maxResponseBytes ?? 64 << 10;
    this.#headers = opts.headers ?? {};
  }

  async relay(entrypoint: RelayEntrypoint, parameter: Uint8Array): Promise<RelayResult> {
    let res: Response;
    try {
      res = await this.#fetch(this.#url, {
        method: 'POST',
        headers: { ...this.#headers, 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ entrypoint, parameter: toHex(parameter) }),
        signal: AbortSignal.timeout(this.#timeoutMs),
        redirect: 'error',
      });
    } catch (e) {
      throw new RelayError(null, 'unreachable', (e as Error).message);
    }
    const body = await readJson(res, this.#maxBytes);
    if (!res.ok) {
      const err = errorSchema.safeParse(body);
      throw err.success
        ? new RelayError(res.status, err.data.error, err.data.message, chainRejectOf(err.data))
        : new RelayError(res.status, 'http_error', `HTTP ${res.status}`);
    }
    const ok = okSchema.safeParse(body);
    if (!ok.success) throw new RelayError(res.status, 'bad_response', 'the relay answer is not { txHash, blockHash }');
    return { txHash: ok.data.txHash, blockHash: ok.data.blockHash };
  }
}

async function readJson(res: Response, limit: number): Promise<unknown> {
  const declared = res.headers.get('content-length');
  if (declared !== null && Number(declared) > limit) throw new RelayError(res.status, 'bad_response', 'response too large');
  const bytes = await readLimited(res.body, limit);
  if (bytes === null) throw new RelayError(res.status, 'bad_response', 'response too large');
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown;
  } catch {
    return undefined;
  }
}
