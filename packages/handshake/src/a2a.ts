/**
 * The A2A JSON-RPC binding of the handshake (spec §5.1). Only the transport differs from the HTTP
 * binding: the envelopes, what is signed, the responder and every check are the same.
 *
 * The buyer sends the HTTP binding's request body, `{ hello, sig }`, as the one data part of an A2A
 * v1.0 `SendMessage` to the seller's A2A endpoint, with the ccd-tab/v1 extension activated:
 *
 *   POST <A2A endpoint>    A2A-Version: 1.0    A2A-Extensions: urn:ccd-tab:v1
 *   { "jsonrpc": "2.0", "id", "method": "SendMessage", "params": { "message": {
 *       "messageId", "role": "ROLE_USER", "extensions": ["urn:ccd-tab:v1"],
 *       "metadata": { "urn:ccd-tab:v1": { "handshake": "hello" } },
 *       "parts": [ { "data": { "hello", "sig" }, "mediaType": "application/json" } ] } } }
 *
 * The seller answers with an agent Message (never a Task) whose one data part is the HTTP binding's
 * answer body, its metadata saying which: `{ "handshake": "accept" }` with `{ accept, sig }`, or
 * `{ "handshake": "error", "status", "retryAfterSec"? }` with `{ error, message, explain? }`, where
 * `status` is the HTTP binding's status for that code and `retryAfterSec` its `Retry-After`.
 * JSON-RPC errors are left to the A2A envelope (parse, version, params).
 *
 * The signatures are over `JCS(hello)` and `JCS(accept)` of the parsed values, so they do not depend
 * on the JSON-RPC text around them: the seller hands `JCS(data part)` to the same responder, and the
 * buyer verifies `JCS(data part)` as it would an HTTP body. `aud.url` is the A2A endpoint URL the
 * buyer dialled; the seller lists it among the responder's `publicUrls`.
 */
import { jcsString, utf8 } from '@opentab/codec';
import { z } from 'zod';
import { a2aEndpointUrl, declaredHandshakeBindings, type HandshakeBinding } from './card.js';
import { HandshakeError } from './errors.js';
import { handshakeErrorResponse, type HandshakeHttpHandler, type HandshakeHttpResponse } from './http.js';
import type { HandshakeTransport, TransportOptions, TransportResponse } from './ports.js';
import { assertDialable, type FetchTransportOptions, readCapped } from './transport.js';
import { CCD_TAB_EXTENSION_URI, HANDSHAKE_PATH } from './wire.js';

/** The A2A protocol version the binding speaks. */
export const A2A_HANDSHAKE_VERSION = '1.0';
/** The A2A JSON-RPC method (`message/send` in A2A 0.3). */
export const A2A_HANDSHAKE_METHOD = 'SendMessage';
/** Where OpenTab's agents serve A2A JSON-RPC; the buyer's fallback when no card names the endpoint. */
export const DEFAULT_A2A_PATH = '/a2a/v1';
/** The media type of the one data part, both ways. */
export const A2A_HANDSHAKE_MEDIA_TYPE = 'application/json';

/** `metadata["urn:ccd-tab:v1"]` of each message of the binding. */
export type A2aHandshakeMeta =
  | { readonly handshake: 'hello' }
  | { readonly handshake: 'accept' }
  | { readonly handshake: 'error'; readonly status: number; readonly retryAfterSec?: number };

/** The parts of an A2A Message this binding reads (agent-kit's `Message` fits it). */
export interface A2aMessageLike {
  readonly parts: readonly {
    readonly text?: string | undefined;
    readonly data?: unknown;
    readonly url?: string | undefined;
    readonly raw?: string | undefined;
    readonly mediaType?: string | undefined;
  }[];
  readonly metadata?: Readonly<Record<string, unknown>> | undefined;
}

/** What the seller answers with: the parts and metadata of its agent Message (agent-kit's `SkillReply`). */
export interface A2aHandshakeReply {
  /** `data` is a JSON value: never undefined, `null` for a body that did not parse. */
  parts: [{ data: {} | null; mediaType: typeof A2A_HANDSHAKE_MEDIA_TYPE }];
  metadata: Record<string, A2aHandshakeMeta>;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

// ---------------------------------------------------------------------------------------------
// Buyer

/** The JSON-RPC request carrying `envelope` (the parsed `{ hello, sig }`). */
export function a2aHelloRequest(envelope: unknown, rpcId: string, messageId: string): Record<string, unknown> {
  const meta: A2aHandshakeMeta = { handshake: 'hello' };
  return {
    jsonrpc: '2.0',
    id: rpcId,
    method: A2A_HANDSHAKE_METHOD,
    params: {
      message: {
        messageId,
        role: 'ROLE_USER',
        parts: [{ data: envelope, mediaType: A2A_HANDSHAKE_MEDIA_TYPE }],
        extensions: [CCD_TAB_EXTENSION_URI],
        metadata: { [CCD_TAB_EXTENSION_URI]: meta },
      },
    },
  };
}

const replyMetaSchema = z.discriminatedUnion('handshake', [
  z.looseObject({ handshake: z.literal('accept') }),
  z.looseObject({
    handshake: z.literal('error'),
    status: z.int().min(400).max(599),
    retryAfterSec: z.int().min(0).max(86_400).optional(),
  }),
]);

const replyMessageSchema = z.looseObject({
  role: z.literal('ROLE_AGENT'),
  parts: z
    .tuple([z.looseObject({ data: z.unknown(), mediaType: z.literal(A2A_HANDSHAKE_MEDIA_TYPE).optional() })])
    .refine(([p]) => p.data !== undefined, 'the part must be a data part'),
  metadata: z.looseObject({ [CCD_TAB_EXTENSION_URI]: replyMetaSchema }),
});

const rpcIdSchema = z.union([z.string().max(128), z.number(), z.null()]);
const rpcResultSchema = z.looseObject({ jsonrpc: z.literal('2.0'), id: rpcIdSchema, result: z.looseObject({ message: replyMessageSchema }) });
const rpcErrorSchema = z.looseObject({ jsonrpc: z.literal('2.0'), id: rpcIdSchema, error: z.looseObject({ code: z.int(), message: z.string() }) });

/**
 * Reads the seller's JSON-RPC answer to request `rpcId` into the HTTP binding's response: `200` and
 * the accept envelope, or the error status and body. Throws when the answer is not this binding's
 * (a JSON-RPC error, a task, another id or shape): the hello was not answered.
 */
export function a2aAnswerToResponse(bytes: Uint8Array, rpcId: string): TransportResponse {
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new Error('the A2A answer is not UTF-8 JSON');
  }
  const failed = rpcErrorSchema.safeParse(json);
  if (failed.success && failed.data.id === rpcId) {
    throw new Error(`the A2A endpoint answered JSON-RPC error ${failed.data.error.code}: ${failed.data.error.message.slice(0, 200)}`);
  }
  const parsed = rpcResultSchema.safeParse(json);
  if (!parsed.success) throw new Error('the A2A answer is not an agent message of the ccd-tab/v1 handshake');
  if (parsed.data.id !== rpcId) throw new Error('the A2A answer has another id');
  const message = parsed.data.result.message;
  const meta = message.metadata[CCD_TAB_EXTENSION_URI];
  const body = utf8(jcsString(message.parts[0].data));
  return { status: meta.handshake === 'accept' ? 200 : meta.status, contentType: A2A_HANDSHAKE_MEDIA_TYPE, body };
}

export interface A2aTransportOptions extends FetchTransportOptions {
  /** JSON-RPC request and message ids. Default: random UUIDs. */
  readonly randomId?: () => string;
}

/**
 * The initiator's transport for the A2A binding: wraps the hello envelope in a `SendMessage` to the
 * URL given (the A2A endpoint, signed into `aud.url`), with the guards of `fetchTransport` (https
 * only, no redirects or credentials, a deadline and a response cap), and hands the initiator the
 * seller's answer as the HTTP binding's response. A JSON-RPC error or an answer of another shape
 * throws, which the initiator reports as `transport_error`.
 */
export function a2aTransport(options: A2aTransportOptions = {}): HandshakeTransport {
  const doFetch = options.fetch ?? fetch;
  const randomId = options.randomId ?? (() => crypto.randomUUID());
  return {
    async post(url: string, body: string, opts: TransportOptions): Promise<TransportResponse> {
      assertDialable(url, options.allowPrivateHosts === true);
      const rpcId = randomId();
      const request = a2aHelloRequest(JSON.parse(body) as unknown, rpcId, randomId());
      const res = await doFetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          'a2a-version': A2A_HANDSHAKE_VERSION,
          'a2a-extensions': CCD_TAB_EXTENSION_URI,
        },
        body: JSON.stringify(request),
        redirect: 'error',
        credentials: 'omit',
        signal: AbortSignal.timeout(opts.timeoutMs),
      });
      const bytes = await readCapped(res, opts.maxBytes);
      // The JSON-RPC binding answers 200 for every JSON-RPC answer, refusals included.
      if (res.status !== 200) throw new Error(`the A2A endpoint answered HTTP ${res.status}`);
      return a2aAnswerToResponse(bytes, rpcId);
    },
  };
}

/** `auto` dials HTTP unless the seller's card declares the A2A binding alone. */
export type HandshakeBindingChoice = 'auto' | HandshakeBinding;

export interface HandshakeTarget {
  readonly binding: HandshakeBinding;
  /** The URL to dial and sign into `aud.url`. */
  readonly url: string;
}

/**
 * Which binding to dial and where. `http` dials `<origin>/.well-known/ccd-tab/handshake`. `a2a`
 * dials the card's A2A endpoint at `origin`, else `<origin>/a2a/v1`. `auto` dials HTTP, unless
 * `card` (the seller's verified card, when the buyer read it) declares the A2A binding alone and an
 * A2A endpoint at `origin`.
 *
 * Either way the URL dialled is on `origin`, the seller origin the buyer was given, as the HTTP
 * binding's is: a card naming its A2A endpoint on another host does not make the buyer dial that
 * host (only `assertDialable` would guard it, which resolves no name). Under the P1 card check, a
 * fallback `<origin>/a2a/v1` the card does not declare is refused `url_not_in_card` before any dial.
 */
export function chooseHandshakeTarget(choice: HandshakeBindingChoice, origin: string, card: unknown): HandshakeTarget {
  const base = new URL(origin).origin;
  const http: HandshakeTarget = { binding: 'http', url: `${base}${HANDSHAKE_PATH}` };
  if (choice === 'http') return http;
  const endpoint = card === null || card === undefined ? null : a2aEndpointUrl(card, base);
  if (choice === 'a2a') return { binding: 'a2a', url: endpoint ?? `${base}${DEFAULT_A2A_PATH}` };
  if (endpoint === null) return http;
  const bindings = declaredHandshakeBindings(card);
  return bindings.includes('http') ? http : { binding: 'a2a', url: endpoint };
}

// ---------------------------------------------------------------------------------------------
// Seller

/**
 * Hands a hello envelope to the seller's HTTP handshake handler and returns its answer: in process
 * ({@link handlerForward}) or over the network to the seller's tab-gate ({@link gateForward}).
 * `headers` are the A2A request's; a forward passes on what the handler needs to find the client.
 * Never throws.
 */
export type HandshakeForward = (body: Uint8Array, headers: Headers) => Promise<HandshakeHttpResponse>;

/** True when `message` is a hello of this binding (it carries `{ handshake: "hello" }` under the URI). */
export function isA2aHello(message: A2aMessageLike): boolean {
  const meta = message.metadata?.[CCD_TAB_EXTENSION_URI];
  return isRecord(meta) && meta['handshake'] === 'hello';
}

/**
 * The request body the HTTP binding would carry: `JCS(data)` of the message's one data part, whose
 * media type is absent or exactly `application/json` (spec §5.1: no parameters, a data part holds
 * a JSON value, not text). Anything else is refused `invalid_hello`, as the responder refuses a
 * body that is not an envelope.
 */
export function a2aHelloBody(message: A2aMessageLike): Uint8Array | HandshakeError {
  const [part, ...rest] = message.parts;
  if (part === undefined || rest.length > 0 || part.data === undefined || (part.mediaType !== undefined && part.mediaType !== A2A_HANDSHAKE_MEDIA_TYPE)) {
    return new HandshakeError('invalid_hello', 'send the hello envelope as the one application/json data part');
  }
  try {
    return utf8(jcsString(part.data));
  } catch {
    return new HandshakeError('invalid_hello', 'the data part has no canonical JSON form');
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

/**
 * The agent Message for the HTTP handler's answer `res`. An error body that is not `{ error,
 * message, explain? }` travels as it parsed (or null), as an HTTP buyer would have read it.
 */
export function a2aHandshakeReply(res: HandshakeHttpResponse): A2aHandshakeReply {
  const data = parseJson(res.body);
  const reply = (meta: A2aHandshakeMeta, body: unknown): A2aHandshakeReply => ({
    parts: [{ data: body ?? null, mediaType: A2A_HANDSHAKE_MEDIA_TYPE }],
    metadata: { [CCD_TAB_EXTENSION_URI]: meta },
  });
  if (res.status === 200) return reply({ handshake: 'accept' }, data);
  if (res.status < 400 || res.status > 599) {
    return reply({ handshake: 'error', status: 502 }, { error: 'gate_unavailable', message: 'the payment gate gave no usable answer' });
  }
  const retryAfter = Object.entries(res.headers).find(([k]) => k.toLowerCase() === 'retry-after')?.[1];
  const retryAfterSec = retryAfter !== undefined && /^[0-9]{1,5}$/.test(retryAfter) ? Math.min(Number(retryAfter), 86_400) : undefined;
  return reply({ handshake: 'error', status: res.status, ...(retryAfterSec === undefined ? {} : { retryAfterSec }) }, data);
}

/** The seller side as an A2A extension handler: agent-kit's `A2aExtension` for `a2aRoute`. */
export interface A2aHandshakeExtension {
  readonly uri: typeof CCD_TAB_EXTENSION_URI;
  claims(message: A2aMessageLike): boolean;
  handle(req: { readonly message: A2aMessageLike; readonly headers: Headers }): Promise<A2aHandshakeReply>;
}

/**
 * The seller's A2A binding: claims the messages that carry a hello, hands each envelope to
 * `forward` (the responder's HTTP handler, in process or in the seller's tab-gate) and answers with
 * what it said. A malformed part is refused here with the responder's own `invalid_hello` answer.
 */
export function a2aHandshakeExtension(forward: HandshakeForward): A2aHandshakeExtension {
  return {
    uri: CCD_TAB_EXTENSION_URI,
    claims: isA2aHello,
    async handle(req) {
      const body = a2aHelloBody(req.message);
      const res = body instanceof HandshakeError ? handshakeErrorResponse(body) : await forward(body, req.headers);
      return a2aHandshakeReply(res);
    },
  };
}

/** The per-source limit's key for every hello {@link handlerForward} hands on, unless told otherwise. */
export const A2A_SOURCE = 'a2a';

/**
 * A forward to an in-process handler. `sourceOf` names the client for the per-source limit. By
 * default every A2A hello shares one source, {@link A2A_SOURCE}: the headers here are the client's
 * own, so reading `X-Forwarded-For` would let a client pick its bucket. Behind a proxy that appends
 * the client's address to `X-Forwarded-For` (as tab-gate's `TRUST_PROXY=1` assumes), pass
 * {@link lastForwardedFor}.
 */
export function handlerForward(handler: HandshakeHttpHandler, sourceOf: (headers: Headers) => string = () => A2A_SOURCE): HandshakeForward {
  return (body, headers) =>
    handler.handle({ method: 'POST', contentType: 'application/json', contentLength: body.length, body, source: sourceOf(headers) });
}

/**
 * The last `X-Forwarded-For` entry (what a proxy that appends saw), else {@link A2A_SOURCE}. Only
 * for a forward behind such a proxy: without one, the client writes the header.
 */
export function lastForwardedFor(headers: Headers): string {
  const last = (headers.get('x-forwarded-for') ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s !== '')
    .at(-1);
  return last === undefined ? A2A_SOURCE : last.slice(0, 64);
}

export interface GateForwardOptions {
  /** The seller's tab-gate (its private address); the envelope goes to its handshake route. */
  readonly gateUrl: string;
  readonly fetch?: typeof fetch;
  /** Default 15 s, more than the buyer's own 10 s deadline. */
  readonly timeoutMs?: number;
  /** Largest answer read from the gate. Default 64 KiB. */
  readonly maxBytes?: number;
}

const GATE_UNAVAILABLE: HandshakeHttpResponse = Object.freeze({
  status: 502,
  headers: Object.freeze({ 'content-type': 'application/json' }),
  body: JSON.stringify({ error: 'gate_unavailable', message: 'the payment gate did not answer' }),
});

/**
 * A forward to the seller's tab-gate: POSTs the envelope to `<gateUrl>/.well-known/ccd-tab/handshake`
 * as the agent's edge forwards an HTTP hello, passing `X-Real-IP` and `X-Forwarded-For` on unchanged
 * (the gate's per-source limit reads them behind `TRUST_PROXY`). A gate that does not answer gives
 * the edge's own `502 gate_unavailable`.
 */
export function gateForward(options: GateForwardOptions): HandshakeForward {
  const base = new URL(options.gateUrl);
  const target = new URL(base.toString());
  target.pathname = `${base.pathname.replace(/\/+$/, '')}${HANDSHAKE_PATH}`;
  target.search = '';
  const doFetch = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? 15_000;
  const maxBytes = options.maxBytes ?? 64 * 1024;
  return async (body, headers) => {
    const out: Record<string, string> = { 'content-type': 'application/json', accept: 'application/json', 'accept-encoding': 'identity' };
    const forwardedFor = headers.get('x-forwarded-for');
    if (forwardedFor !== null) out['x-forwarded-for'] = forwardedFor;
    // Behind Railway's edge, X-Real-IP is the client address it set (any copy the client sent is
    // replaced): the gate keys its per-source limit on it first, as for an HTTP hello.
    const realIp = headers.get('x-real-ip');
    if (realIp !== null) out['x-real-ip'] = realIp;
    try {
      const res = await doFetch(target, { method: 'POST', headers: out, body, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
      const text = new TextDecoder().decode(await readCapped(res, maxBytes));
      const retryAfter = res.headers.get('retry-after');
      return {
        status: res.status,
        headers: { 'content-type': res.headers.get('content-type') ?? 'application/json', ...(retryAfter === null ? {} : { 'retry-after': retryAfter }) },
        body: text,
      };
    } catch {
      return GATE_UNAVAILABLE;
    }
  };
}
