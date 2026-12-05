/**
 * JSON over HTTP for the browser: timeouts, a response size cap, `{ error, message }` error bodies,
 * and strict zod parsing of every success body. Anything unexpected fails closed with an ApiError.
 */
import { z } from 'zod';

/** Default response size cap (1 MiB of text). */
export const DEFAULT_MAX_RESPONSE_CHARS = 1_048_576;
/** Default request timeout. */
export const DEFAULT_TIMEOUT_MS = 20_000;
/** Longest service message the UI repeats. */
const MAX_MESSAGE_CHARS = 300;

/** A failed call. `status` is 0 when no HTTP response arrived. */
export class ApiError extends Error {
  override readonly name = 'ApiError';
  readonly status: number;
  /** snake_case code: the service's own, or network_error, timeout, bad_response, too_large, http_<status>. */
  readonly code: string;
  /** Extra fields of the error body that are short strings (for example `expectedNonce`). */
  readonly details: Readonly<Record<string, string>>;

  constructor(status: number, code: string, message: string, details: Readonly<Record<string, string>> = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

const errorBody = z.looseObject({
  error: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
  message: z.string().max(4096).optional(),
});

function clip(text: string): string {
  return text.length > MAX_MESSAGE_CHARS ? `${text.slice(0, MAX_MESSAGE_CHARS)}…` : text;
}

export interface RequestOptions {
  readonly method?: 'GET' | 'POST';
  /** JSON body (POST). */
  readonly body?: unknown;
  readonly timeoutMs?: number;
  readonly maxChars?: number;
}

export type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

/** Calls `url` and parses the JSON answer with `schema`. Throws ApiError on any failure. */
export async function requestJson<T>(
  fetchFn: FetchFn,
  url: string,
  schema: z.ZodType<T>,
  options: RequestOptions = {},
): Promise<T> {
  const method = options.method ?? 'GET';
  const init: RequestInit = {
    method,
    headers: options.body === undefined ? { Accept: 'application/json' } : { Accept: 'application/json', 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    credentials: 'omit',
    redirect: 'error',
    referrerPolicy: 'no-referrer',
  };
  if (options.body !== undefined) init.body = JSON.stringify(options.body);

  let res: Response;
  try {
    res = await fetchFn(url, init);
  } catch (e) {
    if (e instanceof DOMException && (e.name === 'TimeoutError' || e.name === 'AbortError')) {
      throw new ApiError(0, 'timeout', 'The service did not answer in time.');
    }
    throw new ApiError(0, 'network_error', 'The service could not be reached.');
  }

  let text: string;
  try {
    text = await res.text();
  } catch {
    throw new ApiError(res.status, 'bad_response', 'The service sent an unreadable answer.');
  }
  const maxChars = options.maxChars ?? DEFAULT_MAX_RESPONSE_CHARS;
  if (text.length > maxChars) throw new ApiError(res.status, 'too_large', 'The service answer is too large.');

  let json: unknown;
  try {
    json = text === '' ? undefined : JSON.parse(text);
  } catch {
    json = undefined;
  }

  if (!res.ok) {
    const parsed = errorBody.safeParse(json);
    if (!parsed.success) throw new ApiError(res.status, `http_${res.status}`, `The service answered with HTTP ${res.status}.`);
    const details: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed.data)) {
      if (k !== 'error' && k !== 'message' && typeof v === 'string' && v.length <= 128) details[k] = v;
    }
    throw new ApiError(res.status, parsed.data.error, clip(parsed.data.message ?? parsed.data.error), details);
  }

  const parsed = schema.safeParse(json);
  if (!parsed.success) throw new ApiError(res.status, 'bad_response', 'The service sent an answer in an unexpected format.');
  return parsed.data;
}

/**
 * Fetches a text document with the same timeout and size rules: at most `maxChars` characters (4 MiB
 * by default; the evidence bundle passes the CLI's bundle limit, services.tsx).
 */
export async function requestText(fetchFn: FetchFn, url: string, maxChars = 4 * 1024 * 1024): Promise<string> {
  let res: Response;
  try {
    res = await fetchFn(url, {
      signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
      credentials: 'omit',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
    });
  } catch {
    throw new ApiError(0, 'network_error', 'The document could not be fetched.');
  }
  if (!res.ok) throw new ApiError(res.status, `http_${res.status}`, `The document answered with HTTP ${res.status}.`);
  const body = await res.text();
  if (body.length > maxChars) throw new ApiError(res.status, 'too_large', 'The document is too large.');
  return body;
}

/** Joins a base URL and a path whose dynamic segments the caller has already validated. */
export function joinUrl(base: string, path: string): string {
  return `${base.replace(/\/+$/, '')}${path}`;
}
