/**
 * `createClaude`: the one way OpenTab agents call Claude for single-turn work.
 *
 * Every call uses {@link DEFAULT_MODEL} with adaptive thinking, an explicit effort, server-side
 * refusal fallbacks (`fallbacks: "default"`), and a cached system prompt that ends with the
 * untrusted-content policy. `stop_reason` is checked (refusal first) before any content is read,
 * and structured output is validated with zod. Calls never throw for API or model outcomes: they
 * resolve to a {@link ClaudeResult} envelope. Programming errors (bad route, empty prompt) throw.
 *
 * Models never get tools here; deterministic code moves money and the model only chooses and
 * explains.
 */
import Anthropic from '@anthropic-ai/sdk';
import type {
  BetaContentBlockParam,
  BetaMessage,
  BetaMessageStreamParams,
  MessageCreateParamsNonStreaming,
} from '@anthropic-ai/sdk/resources/beta/messages/messages';
import type { z } from 'zod';
import { DEFAULT_MODEL, type Effort, requestDefaults, type RequestDefaults, systemBlocks } from './defaults.js';
import { outputFormatFor, parseStructured } from './format.js';
import { type ApiFailure, classifyError, retryDelayMs } from './retry.js';
import { assertRoute, withRoute } from './route.js';
import { type ClaudeUsage, usageOf } from './usage.js';

/** Request options the wrapper passes to the SDK on every attempt. */
export interface ClaudeRequestOptions {
  /** Per-attempt timeout in milliseconds (for a stream, the SDK's wait for the response headers). */
  timeout: number;
  /** Always 0: the wrapper owns retries. */
  maxRetries: number;
  signal: AbortSignal;
}

/**
 * A stream as the wrapper reads it: the final message, and (optionally) the SDK's `connect` and
 * `streamEvent` events, which re-arm the per-attempt idle deadline.
 */
export interface ClaudeStreamLike {
  finalMessage(): Promise<BetaMessage>;
  on?(event: 'connect' | 'streamEvent', listener: () => void): unknown;
}

/** The slice of the Anthropic client the wrapper uses. The real client and the fake both fit. */
export interface ClaudeMessagesPort {
  create(params: MessageCreateParamsNonStreaming, options?: ClaudeRequestOptions): PromiseLike<BetaMessage>;
  stream(params: BetaMessageStreamParams, options?: ClaudeRequestOptions): ClaudeStreamLike;
}

export interface ClaudeClientLike {
  readonly beta: { readonly messages: ClaudeMessagesPort };
}

export type ClaudeFailureReason = 'refusal' | 'max_tokens' | 'invalid_output' | 'api_error';

/** Refusal details from `stop_details` (informational; branch on `reason`, not on these). */
export interface RefusalInfo {
  readonly category: string | null;
  readonly explanation: string | null;
}

export type ClaudeResult<T> =
  | { readonly ok: true; readonly value: T; readonly usage: ClaudeUsage }
  | {
      readonly ok: false;
      readonly reason: ClaudeFailureReason;
      /** Short, log-safe description. Never contains the prompt or the API key. */
      readonly detail: string;
      /** Null when no response arrived (`api_error`). */
      readonly usage: ClaudeUsage | null;
      readonly refusal?: RefusalInfo;
      readonly error?: ApiFailure;
    };

export interface TextRequest {
  /** Route label for usage accounting and fakes, e.g. `meter.ask` ([a-z0-9._:-], at most 64). */
  readonly route: string;
  /** Stable system prompt (cached). Do not put timestamps, ids or untrusted text here. */
  readonly system: string;
  /** The user turn. Several strings become several text blocks. Quote untrusted parts with `quoteUntrusted`. */
  readonly input: string | readonly string[];
  readonly effort: Effort;
  /** Output cap including thinking, 1..128000. */
  readonly maxTokens: number;
  /** Stream and use `finalMessage()`. Default: true when `maxTokens` exceeds 16000. */
  readonly stream?: boolean;
  /**
   * Per-attempt timeout override in milliseconds. For a stream it is the longest silence: the time
   * to the response headers, then between two stream events.
   */
  readonly timeoutMs?: number;
  /** Cancels the call (never retried). */
  readonly signal?: AbortSignal;
}

export interface StructuredRequest<T> extends TextRequest {
  /** JSON-describable zod schema: sent as `output_config.format` and re-validated on the output. */
  readonly schema: z.ZodType<T>;
}

export interface Claude<C extends ClaudeClientLike = Anthropic> {
  /** The requested model. */
  readonly model: string;
  /** One structured-output call. `value` is validated with `schema`. */
  structured<T>(req: StructuredRequest<T>): Promise<ClaudeResult<T>>;
  /** One plain-text call. */
  text(req: TextRequest): Promise<ClaudeResult<string>>;
  /** The shared request fields for code that calls the SDK directly (e.g. a tool runner). */
  requestDefaults(effort: Effort): RequestDefaults;
  /** The underlying client (the Anthropic SDK client unless a fake was injected). */
  readonly raw: C;
}

export interface ClaudeOptions {
  /** API key; default: the SDK's own resolution (`ANTHROPIC_API_KEY`, then profiles). */
  readonly apiKey?: string;
  /** Requested model; default {@link DEFAULT_MODEL}. */
  readonly model?: string;
  /** Called once per call that received a response, with its token usage. Errors it throws are ignored. */
  readonly onUsage?: (usage: ClaudeUsage) => void;
  /** Retries after the first attempt for retryable API errors (default 2, at most 5). */
  readonly maxRetries?: number;
  /**
   * Per-attempt timeout in milliseconds (default 300000). A plain call must finish within it; a
   * stream must not go silent for longer (to its headers, or between two events), however long it runs.
   * SSE pings do not count as events: SDK 1.10.0 drops them before `streamEvent`, so a stream that
   * sends only pings for longer is cut and retried (the cut attempt is billed).
   */
  readonly timeoutMs?: number;
  /** Delay function for retries (tests). */
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Jitter source in [0, 1) (tests). */
  readonly random?: () => number;
  /** Clock in milliseconds (tests). */
  readonly now?: () => number;
}

export const DEFAULT_TIMEOUT_MS = 300_000;
export const DEFAULT_MAX_RETRIES = 2;
/** Above this `max_tokens`, calls stream by default. */
export const STREAM_THRESHOLD_TOKENS = 16_000;
export const MAX_OUTPUT_TOKENS = 128_000;

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted === true) return resolve();
    const done = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}

type Interpreted =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly reason: ClaudeFailureReason; readonly detail: string; readonly refusal?: RefusalInfo };

/** Checks `stop_reason` (refusal first) and only then reads the text blocks. */
function interpret(message: BetaMessage): Interpreted {
  if (message.stop_reason === 'refusal') {
    const d = message.stop_details;
    const category = d?.category ?? null;
    return {
      ok: false,
      reason: 'refusal',
      detail: category === null ? 'the model declined the request' : `the model declined the request (${category})`,
      refusal: { category, explanation: d?.explanation ?? null },
    };
  }
  if (message.stop_reason === 'max_tokens' || message.stop_reason === 'model_context_window_exceeded') {
    return { ok: false, reason: 'max_tokens', detail: `output cut off (${message.stop_reason})` };
  }
  if (message.stop_reason !== 'end_turn' && message.stop_reason !== 'stop_sequence') {
    return { ok: false, reason: 'invalid_output', detail: `unexpected stop_reason ${String(message.stop_reason)}` };
  }
  if (!Array.isArray(message.content)) return { ok: false, reason: 'invalid_output', detail: 'response has no content' };
  let text = '';
  for (const block of message.content) if (block.type === 'text') text += block.text;
  if (text === '') return { ok: false, reason: 'invalid_output', detail: 'response has no text' };
  return { ok: true, text };
}

function userContent(input: string | readonly string[]): string | BetaContentBlockParam[] {
  const parts = typeof input === 'string' ? [input] : [...input];
  if (parts.length === 0 || parts.some((p) => typeof p !== 'string' || p.trim() === '')) {
    throw new TypeError('input must be a non-empty string or a non-empty list of non-empty strings');
  }
  return typeof input === 'string' ? input : parts.map((text) => ({ type: 'text' as const, text }));
}

function checkInt(name: string, v: number, min: number, max: number): void {
  if (!Number.isInteger(v) || v < min || v > max) throw new TypeError(`${name} must be an integer in [${min}, ${max}]`);
}

/** Creates a Claude client with the real Anthropic SDK client. */
export function createClaude(opts?: ClaudeOptions): Claude<Anthropic>;
/** Creates a Claude client over an injected client (a configured SDK client, or a fake in tests). */
export function createClaude<C extends ClaudeClientLike>(opts: ClaudeOptions & { readonly client: C }): Claude<C>;
export function createClaude(opts: ClaudeOptions & { readonly client?: ClaudeClientLike } = {}): Claude<ClaudeClientLike> {
  const model = opts.model ?? DEFAULT_MODEL;
  const maxRetries = opts.maxRetries ?? DEFAULT_MAX_RETRIES;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  checkInt('maxRetries', maxRetries, 0, 5);
  checkInt('timeoutMs', timeoutMs, 1, 3_600_000);
  const sleep = opts.sleep ?? defaultSleep;
  const random = opts.random ?? Math.random;
  const now = opts.now ?? Date.now;
  const client: ClaudeClientLike =
    opts.client ?? new Anthropic({ ...(opts.apiKey === undefined ? {} : { apiKey: opts.apiKey }), maxRetries: 0 });

  function report(usage: ClaudeUsage): void {
    try {
      opts.onUsage?.(usage);
    } catch {
      // A broken usage hook must not break the call.
    }
  }

  type Sent = { readonly ok: true; readonly message: BetaMessage; readonly attempts: number } | { readonly ok: false; readonly failure: ApiFailure };

  async function send(route: string, params: MessageCreateParamsNonStreaming, stream: boolean, attemptTimeoutMs: number, signal?: AbortSignal): Promise<Sent> {
    // A function, so TypeScript does not narrow `aborted` across the await below.
    const callerAborted = (): boolean => signal?.aborted === true;
    for (let attempt = 0; ; attempt++) {
      if (callerAborted()) return { ok: false, failure: { kind: 'aborted', retryable: false, message: 'aborted by the caller' } };
      const deadline = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const arm = (): void => {
        clearTimeout(timer);
        if (!deadline.signal.aborted) timer = setTimeout(() => deadline.abort(), attemptTimeoutMs);
      };
      arm();
      const options: ClaudeRequestOptions = {
        timeout: attemptTimeoutMs,
        maxRetries: 0,
        signal: signal === undefined ? deadline.signal : AbortSignal.any([signal, deadline.signal]),
      };
      try {
        const message = await withRoute(route, () => {
          if (!stream) return client.beta.messages.create(params, options);
          // A stream's deadline is an idle gap: every event the SDK reads re-arms it, so a long but
          // healthy stream is never cut, and a stalled one is cut after attemptTimeoutMs of silence.
          // Pings never reach `streamEvent` (the SDK's SSE reader skips them), so they do not re-arm it.
          const s = client.beta.messages.stream(params, options);
          s.on?.('connect', arm);
          s.on?.('streamEvent', arm);
          return s.finalMessage();
        });
        return { ok: true, message, attempts: attempt + 1 };
      } catch (err) {
        const failure = classifyError(err, { callerAborted: callerAborted(), deadlineHit: deadline.signal.aborted });
        if (!failure.retryable || attempt >= maxRetries) return { ok: false, failure };
        await sleep(retryDelayMs(attempt, failure, random), signal);
      } finally {
        clearTimeout(timer);
      }
    }
  }

  async function call<T>(req: TextRequest, finish: (text: string) => { ok: true; value: T } | { ok: false; detail: string }, format?: z.ZodType): Promise<ClaudeResult<T>> {
    assertRoute(req.route);
    checkInt('maxTokens', req.maxTokens, 1, MAX_OUTPUT_TOKENS);
    if (req.timeoutMs !== undefined) checkInt('timeoutMs', req.timeoutMs, 1, 3_600_000);
    const defaults = requestDefaults(req.effort, model);
    const params: MessageCreateParamsNonStreaming = {
      ...defaults,
      output_config: format === undefined ? defaults.output_config : { ...defaults.output_config, format: outputFormatFor(format) },
      max_tokens: req.maxTokens,
      system: systemBlocks(req.system),
      messages: [{ role: 'user', content: userContent(req.input) }],
    };
    const started = now();
    const sent = await send(req.route, params, req.stream ?? req.maxTokens > STREAM_THRESHOLD_TOKENS, req.timeoutMs ?? timeoutMs, req.signal);
    if (!sent.ok) {
      return { ok: false, reason: 'api_error', detail: `${sent.failure.kind}: ${sent.failure.message}`, usage: null, error: sent.failure };
    }
    const usage = usageOf(sent.message, { route: req.route, requestedModel: model, attempts: sent.attempts, durationMs: Math.max(0, now() - started) });
    report(usage);
    const read = interpret(sent.message);
    if (!read.ok) {
      return { ok: false, reason: read.reason, detail: read.detail, usage, ...(read.refusal === undefined ? {} : { refusal: read.refusal }) };
    }
    const done = finish(read.text);
    return done.ok ? { ok: true, value: done.value, usage } : { ok: false, reason: 'invalid_output', detail: done.detail, usage };
  }

  return {
    model,
    raw: client,
    requestDefaults: (effort) => requestDefaults(effort, model),
    text: (req) => call(req, (text) => ({ ok: true, value: text })),
    structured: (req) => call(req, (text) => parseStructured(text, req.schema), req.schema),
  };
}
