/**
 * A scripted fake of the Anthropic client for tests. Responses are queued per route (the route is
 * read from the async context `createClaude` sets, or from `withRoute`); `'*'` answers any route
 * whose own queue is empty. Every request is recorded. The fake never touches the network.
 */
import { APIConnectionError, APIError, APIUserAbortError } from '@anthropic-ai/sdk';
import type {
  BetaContentBlock,
  BetaMessage,
  BetaMessageStreamParams,
  BetaRefusalStopDetails,
  BetaStopReason,
  MessageCreateParamsNonStreaming,
} from '@anthropic-ai/sdk/resources/beta/messages/messages';
import type { ClaudeClientLike, ClaudeMessagesPort, ClaudeRequestOptions } from './client.js';
import { DEFAULT_MODEL } from './defaults.js';
import { currentRoute } from './route.js';

/** One recorded request. */
export interface FakeRequest {
  readonly route: string | undefined;
  readonly params: MessageCreateParamsNonStreaming | BetaMessageStreamParams;
  readonly stream: boolean;
  readonly options: ClaudeRequestOptions | undefined;
}

/** What a step function of a stream request can do besides answer. */
export interface FakeStreamControl {
  /** One stream event arrived (as the SDK's `streamEvent`): the wrapper's idle deadline restarts. */
  event(): void;
}

/**
 * A scripted answer: a message to return, an error to throw, or a function of the request (which
 * may return a promise that never settles, to exercise timeouts; the fake rejects it on abort). For
 * a stream request the function also gets a {@link FakeStreamControl}, to emit stream events while
 * it runs.
 */
export type FakeStep = BetaMessage | Error | ((req: FakeRequest, stream?: FakeStreamControl) => BetaMessage | Error | Promise<BetaMessage>);

/** Wildcard route key. */
export const ANY_ROUTE = '*';

export class FakeClaudeClient implements ClaudeClientLike {
  /** Every request, in order. */
  readonly requests: FakeRequest[] = [];
  readonly beta: { readonly messages: ClaudeMessagesPort };
  readonly #queues = new Map<string, FakeStep[]>();

  constructor(script: Readonly<Record<string, readonly FakeStep[]>> = {}) {
    for (const [route, steps] of Object.entries(script)) this.script(route, ...steps);
    this.beta = {
      messages: {
        create: (params, options) => this.#answer({ route: currentRoute(), params, stream: false, options }),
        stream: (params, options) => {
          const listeners: (() => void)[] = [];
          const control: FakeStreamControl = { event: () => listeners.forEach((l) => l()) };
          const answer = this.#answer({ route: currentRoute(), params, stream: true, options }, control);
          return {
            finalMessage: () => answer,
            on(event: 'connect' | 'streamEvent', listener: () => void) {
              if (event === 'streamEvent') listeners.push(listener);
              return this;
            },
          };
        },
      },
    };
  }

  /** Appends steps to `route`'s queue (`'*'` for any route). */
  script(route: string, ...steps: FakeStep[]): this {
    const q = this.#queues.get(route) ?? [];
    q.push(...steps);
    this.#queues.set(route, q);
    return this;
  }

  /** Steps still queued for `route`, or for every route when omitted. */
  remaining(route?: string): number {
    if (route !== undefined) return this.#queues.get(route)?.length ?? 0;
    let n = 0;
    for (const q of this.#queues.values()) n += q.length;
    return n;
  }

  /** Requests recorded for `route`. */
  requestsFor(route: string): FakeRequest[] {
    return this.requests.filter((r) => r.route === route);
  }

  #next(route: string | undefined): FakeStep {
    const own = route === undefined ? undefined : this.#queues.get(route);
    const q = own !== undefined && own.length > 0 ? own : this.#queues.get(ANY_ROUTE);
    const step = q?.shift();
    if (step === undefined) throw new Error(`FakeClaudeClient: no scripted response for route ${JSON.stringify(route ?? null)}`);
    return step;
  }

  #answer(req: FakeRequest, control?: FakeStreamControl): Promise<BetaMessage> {
    this.requests.push(req);
    let step: FakeStep;
    try {
      step = this.#next(req.route);
    } catch (e) {
      return Promise.reject(e);
    }
    const signal = req.options?.signal;
    return new Promise<BetaMessage>((resolve, reject) => {
      if (signal?.aborted === true) return reject(new APIUserAbortError());
      const onAbort = (): void => reject(new APIUserAbortError());
      signal?.addEventListener('abort', onAbort, { once: true });
      const settle = (fn: () => void): void => {
        signal?.removeEventListener('abort', onAbort);
        fn();
      };
      Promise.resolve()
        .then(() => (typeof step === 'function' ? step(req, control) : step))
        .then(
          (out) => settle(() => (out instanceof Error ? reject(out) : resolve(structuredClone(out)))),
          (err: unknown) => settle(() => reject(err)),
        );
    });
  }
}

export interface FakeMessageOptions {
  readonly model?: string;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cacheReadInputTokens?: number;
  readonly cacheCreationInputTokens?: number;
  /** Mark the message as served by this fallback model after `model` declined. */
  readonly fallbackFrom?: string;
}

let counter = 0;

function message(content: BetaContentBlock[], stopReason: BetaStopReason | null, opts: FakeMessageOptions, stopDetails: BetaRefusalStopDetails | null = null): BetaMessage {
  const model = opts.model ?? DEFAULT_MODEL;
  const input = opts.inputTokens ?? 100;
  const output = opts.outputTokens ?? 50;
  const cacheRead = opts.cacheReadInputTokens ?? 0;
  const cacheCreate = opts.cacheCreationInputTokens ?? 0;
  const iterations: NonNullable<BetaMessage['usage']['iterations']> =
    opts.fallbackFrom === undefined
      ? []
      : [
          { type: 'message', model: opts.fallbackFrom, input_tokens: input, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, cache_creation: null },
          { type: 'fallback_message', model, input_tokens: input, output_tokens: output, cache_read_input_tokens: cacheRead, cache_creation_input_tokens: cacheCreate, cache_creation: null },
        ];
  const blocks: BetaContentBlock[] =
    opts.fallbackFrom === undefined
      ? content
      : [{ type: 'fallback', from: { model: opts.fallbackFrom }, to: { model }, trigger: { type: 'refusal', category: 'cyber' } }, ...content];
  counter += 1;
  return {
    id: `msg_fake_${counter}`,
    type: 'message',
    role: 'assistant',
    model,
    content: blocks,
    stop_reason: stopReason,
    stop_sequence: null,
    stop_details: stopDetails,
    container: null,
    context_management: null,
    diagnostics: null,
    usage: {
      input_tokens: input,
      output_tokens: output,
      cache_read_input_tokens: cacheRead,
      cache_creation_input_tokens: cacheCreate,
      cache_creation: null,
      fallback_credit: null,
      inference_geo: null,
      iterations: iterations.length === 0 ? null : iterations,
      output_tokens_details: null,
      server_tool_use: null,
      service_tier: 'standard',
      speed: 'standard',
    },
  };
}

function textBlock(text: string): BetaContentBlock {
  return { type: 'text', text, citations: null };
}

/** Builders for scripted responses. */
export const fakeMessage = Object.freeze({
  /** A normal text answer (`end_turn`), preceded by an empty thinking block like the real API. */
  text(text: string, opts: FakeMessageOptions = {}): BetaMessage {
    return message([{ type: 'thinking', thinking: '', signature: 'fake' }, textBlock(text)], 'end_turn', opts);
  },
  /** A structured-output answer: `value` serialized as JSON text. */
  json(value: unknown, opts: FakeMessageOptions = {}): BetaMessage {
    return fakeMessage.text(JSON.stringify(value), opts);
  },
  /** A raw text body (e.g. invalid JSON) with `end_turn`. */
  raw(text: string, opts: FakeMessageOptions = {}): BetaMessage {
    return message([textBlock(text)], 'end_turn', opts);
  },
  /** A declined request: empty content, `stop_reason: "refusal"`. */
  refusal(category: BetaRefusalStopDetails['category'] = null, explanation: string | null = null, opts: FakeMessageOptions = {}): BetaMessage {
    return message([], 'refusal', opts, {
      type: 'refusal',
      category,
      explanation,
      fallback_credit_token: null,
      fallback_has_prefill_claim: null,
      recommended_model: null,
    });
  },
  /** An answer cut off at `max_tokens`, with partial text. */
  maxTokens(partial = '{"truncated": ', opts: FakeMessageOptions = {}): BetaMessage {
    return message([textBlock(partial)], 'max_tokens', opts);
  },
  /** Any stop reason with the given text. */
  withStop(stopReason: BetaStopReason | null, text: string, opts: FakeMessageOptions = {}): BetaMessage {
    return message(text === '' ? [] : [textBlock(text)], stopReason, opts);
  },
});

/** A typed SDK API error for `status` (e.g. 429, 500, 529, 400), as the real client throws. */
export function fakeApiError(status: number, opts: { readonly type?: string; readonly message?: string; readonly headers?: Record<string, string> } = {}): APIError {
  const type = opts.type ?? (status === 429 ? 'rate_limit_error' : status === 529 ? 'overloaded_error' : status >= 500 ? 'api_error' : 'invalid_request_error');
  const body = { type: 'error', error: { type, message: opts.message ?? `fake ${status}` } };
  return APIError.generate(status, body, opts.message ?? `fake ${status}`, new Headers(opts.headers ?? {}));
}

/** A connection failure, as the real client throws when the network fails. */
export function fakeConnectionError(message = 'fake connection reset'): APIConnectionError {
  return new APIConnectionError({ message });
}
