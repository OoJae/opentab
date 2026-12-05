/**
 * The real {@link VerificationServicePort}: JSON over HTTP to the self-hosted
 * credential-verification-service 0.3.1 on the internal network.
 *
 * Responses are size-capped and parsed as JSON. Errors map to:
 * - 4xx: `upstream_rejected` (502), keeping the service's machine code (`error.code`) only;
 * - 5xx or a non-JSON body: `upstream_unavailable` (502);
 * - timeout: `upstream_timeout` (504); connection failure: `upstream_unavailable` (503).
 * Upstream messages are never forwarded, since they can echo parts of a presentation.
 */
import { VerifierError } from '../errors.js';
import type { CreateVerificationRequestBody, VerificationServicePort, VerifyPresentationBody } from '../ports.js';

export const CREATE_PATH = '/verifiable-presentations/create-verification-request';
export const VERIFY_PATH = '/verifiable-presentations/verify';
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

export interface HttpVerificationServiceOptions {
  /** e.g. `http://cvs:8000`. */
  readonly baseUrl: string;
  /** Must exceed the service's own request timeout. */
  readonly timeoutMs: number;
  /**
   * The service's `GET /health` on its monitoring port (e.g. `http://cvs:8001/health`), which must
   * answer 2xx. Without it, {@link HttpVerificationService.health} only checks that the API port
   * answers HTTP at all.
   */
  readonly healthUrl?: string | null;
  /** Timeout of the health check (default 5 s). */
  readonly healthTimeoutMs?: number;
  readonly fetch?: typeof fetch;
}

async function readCapped(res: Response): Promise<string> {
  const reader = res.body?.getReader();
  if (reader === undefined) return '';
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_RESPONSE_BYTES) {
      await reader.cancel();
      throw new VerifierError('upstream_unavailable', 502, 'the verification service response is too large');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function upstreamCode(body: unknown): string | undefined {
  if (typeof body !== 'object' || body === null || !('error' in body)) return undefined;
  const err = (body as { error: unknown }).error;
  if (typeof err !== 'object' || err === null || !('code' in err)) return undefined;
  const code = (err as { code: unknown }).code;
  return typeof code === 'string' && /^[A-Z0-9_]{1,64}$/.test(code) ? code : undefined;
}

export class HttpVerificationService implements VerificationServicePort {
  readonly #baseUrl: string;
  readonly #timeoutMs: number;
  readonly #healthUrl: string | null;
  readonly #healthTimeoutMs: number;
  readonly #fetch: typeof fetch;

  constructor(opts: HttpVerificationServiceOptions) {
    this.#baseUrl = opts.baseUrl.replace(/\/+$/, '');
    this.#timeoutMs = opts.timeoutMs;
    this.#healthUrl = opts.healthUrl ?? null;
    this.#healthTimeoutMs = opts.healthTimeoutMs ?? 5_000;
    this.#fetch = opts.fetch ?? fetch;
  }

  /**
   * With a health URL, its answer must be 2xx; without one, any HTTP answer from the API port's
   * root (the service has no route there, so 404) shows it is up. Throws `upstream_unavailable`.
   */
  async health(): Promise<void> {
    let res: Response;
    try {
      res = await this.#fetch(this.#healthUrl ?? `${this.#baseUrl}/`, {
        method: 'GET',
        signal: AbortSignal.timeout(this.#healthTimeoutMs),
        redirect: 'error',
      });
      await res.body?.cancel();
    } catch {
      throw new VerifierError('upstream_unavailable', 503, 'the verification service is unreachable');
    }
    if (this.#healthUrl !== null && !res.ok) {
      throw new VerifierError('upstream_unavailable', 503, `the verification service health check answered HTTP ${res.status}`);
    }
  }

  createVerificationRequest(body: CreateVerificationRequestBody): Promise<unknown> {
    return this.#post(CREATE_PATH, body);
  }

  verifyPresentation(body: VerifyPresentationBody): Promise<unknown> {
    return this.#post(VERIFY_PATH, body);
  }

  async #post(path: string, body: unknown): Promise<unknown> {
    let res: Response;
    try {
      res = await this.#fetch(`${this.#baseUrl}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.#timeoutMs),
        redirect: 'error',
      });
    } catch (e) {
      if (e instanceof DOMException && e.name === 'TimeoutError') {
        throw new VerifierError('upstream_timeout', 504, 'the verification service did not answer in time');
      }
      throw new VerifierError('upstream_unavailable', 503, 'the verification service is unreachable');
    }
    const text = await readCapped(res);
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
    if (res.status >= 400 && res.status < 500) {
      throw new VerifierError('upstream_rejected', 502, `the verification service refused the request (HTTP ${res.status})`, upstreamCode(json));
    }
    if (!res.ok || json === undefined) {
      throw new VerifierError('upstream_unavailable', 502, `the verification service failed (HTTP ${res.status})`);
    }
    return json;
  }
}
