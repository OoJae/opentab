/**
 * A minimal A2A v1.0 JSON-RPC 2.0 server (specification §9): `POST /a2a/v1` with `SendMessage`
 * (`message/send` accepted as an alias), answered with an agent `Message`. The agent never creates
 * tasks, so task methods answer TaskNotFound and streaming and push notifications are unsupported.
 *
 * Every request is size-capped, version-checked (`A2A-Version: 1.0`; an absent header means 0.3,
 * which is refused per §3.6), parsed strictly and routed to a skill by `metadata.skillId` (or to the
 * only skill). Batches are processed in order up to `maxBatch`; notifications are dropped unanswered.
 * Untrusted message text reaches skills as data; quote it before it reaches a model.
 *
 * The body must arrive within `bodyTimeoutMs` (408 otherwise), and only then does the request take
 * one of the `maxInFlight` slots, at most `maxInFlightPerClient` of them per client. So a client that
 * sends headers and then trickles its body, or sends none, holds no slot. One client may be sending
 * at most 2 × `maxInFlightPerClient` bodies at once, and a request that would get no slot anyway is
 * refused before its body is read, so the bodies buffered stay bounded per client. A client is an
 * IPv4 address or an IPv6 /64 ({@link a2aClientKey}).
 *
 * Extensions (§4.6, §3.2.6): a request activates the extensions it names in the `A2A-Extensions`
 * header. An activated extension this route serves answers the messages it claims (for example,
 * those carrying metadata under its URI) in place of a skill, and the answer echoes the activated
 * URIs in `A2A-Extensions` (A2A's extensions topic, "Extension Activation", step 3: SHOULD). An
 * extension a request does not activate is never consulted, so a client unaware of it gets the
 * skills' behaviour.
 */
import { randomUUID } from 'node:crypto';
import { isIPv4, isIPv6 } from 'node:net';
import type { Context, Env, Handler, Hono } from 'hono';
import { silentLogger, type Logger } from '../http/log.js';
import { A2A_JSONRPC_PATH, A2A_PROTOCOL_VERSION, type AgentCard } from './card.js';
import {
  A2A_ERROR,
  A2aError,
  errorObject,
  type JsonRpcErrorObject,
  type JsonRpcId,
  JsonRpcRequestSchema,
  type Message,
  salvageId,
  type SendMessageRequest,
  SendMessageRequestSchema,
  type SkillReply,
  SkillReplySchema,
} from './protocol.js';

/** What a skill handler receives. All of it is untrusted except `skillId` and `requestId`. */
export interface A2aSkillRequest {
  readonly skillId: string;
  readonly message: Message;
  /** The text parts joined with newlines. */
  readonly text: string;
  /** The values of the data parts. */
  readonly data: readonly unknown[];
  /** `SendMessageRequest.metadata`. */
  readonly metadata: Readonly<Record<string, unknown>> | undefined;
  /** The HTTP request id (X-Request-Id). */
  readonly requestId: string;
  /** Aborted when the client disconnects or the route timeout fires. */
  readonly signal: AbortSignal;
}

export type PartKind = 'text' | 'data';

/** One skill served over A2A. Its `id` must be a skill id in the agent's card. */
export interface A2aSkill {
  readonly id: string;
  /** Part kinds accepted (default text and data); others answer ContentTypeNotSupported. */
  readonly accepts?: readonly PartKind[];
  /** Media types the skill answers with (default `text/plain`, `application/json`). */
  readonly outputModes?: readonly string[];
  handle(req: A2aSkillRequest): SkillReply | Promise<SkillReply>;
}

/** What an extension handler receives. All of it is untrusted except `uri` and `requestId`. */
export interface A2aExtensionRequest {
  readonly uri: string;
  readonly message: Message;
  /** `SendMessageRequest.metadata`. */
  readonly metadata: Readonly<Record<string, unknown>> | undefined;
  /** The HTTP request headers, for an extension that passes some on (e.g. `X-Forwarded-For`). */
  readonly headers: Headers;
  /** The HTTP request id (X-Request-Id). */
  readonly requestId: string;
  /** Aborted when the client disconnects or the route timeout fires. */
  readonly signal: AbortSignal;
}

/**
 * An A2A extension this endpoint serves (§4.6). With a card, its URI must be declared in the card's
 * capabilities. A request activates it with the `A2A-Extensions` header; a message it then claims is
 * answered by {@link A2aExtension.handle}, and the answer lists the URI in its `extensions`.
 */
export interface A2aExtension {
  readonly uri: string;
  /** Whether this extension answers `message`; a message it does not claim goes to a skill. */
  claims(message: Message): boolean;
  handle(req: A2aExtensionRequest): SkillReply | Promise<SkillReply>;
}

export interface A2aRouteOptions {
  readonly skills: readonly A2aSkill[];
  /** Extensions answered when a request activates them (default none). */
  readonly extensions?: readonly A2aExtension[];
  /** When given, every skill id must appear in `card.skills` and every extension in its capabilities. */
  readonly card?: AgentCard;
  /** Default `/a2a/v1`. */
  readonly path?: string;
  /** Request body cap in bytes (default 64 KiB). */
  readonly maxBodyBytes?: number;
  /** Largest batch accepted (default 4; 1 still allows a one-element batch). */
  readonly maxBatch?: number;
  /** Concurrent requests before answering 429 (default 8). */
  readonly maxInFlight?: number;
  /**
   * Concurrent requests from one client (see `clientKey`) before answering 429 (default 4). One
   * client may also be sending at most twice as many bodies at once; past that it gets 429 unread.
   */
  readonly maxInFlightPerClient?: number;
  /**
   * Time allowed to receive the whole body, in milliseconds (default 10000); later bodies answer 408.
   * The request takes a concurrency slot only once its body has arrived.
   */
  readonly bodyTimeoutMs?: number;
  /**
   * Names the client of a request for `maxInFlightPerClient`; null applies no per-client limit.
   * Default {@link a2aClientKey}.
   */
  readonly clientKey?: (c: Context) => string | null;
  /** Skill handler timeout in milliseconds (default 120000). */
  readonly timeoutMs?: number;
  /** Cap on a serialized reply in bytes (default 256 KiB). */
  readonly maxReplyBytes?: number;
  readonly log?: Logger;
}

const DEFAULTS = {
  maxBodyBytes: 65_536,
  maxBatch: 4,
  maxInFlight: 8,
  maxInFlightPerClient: 4,
  bodyTimeoutMs: 10_000,
  timeoutMs: 120_000,
  maxReplyBytes: 262_144,
} as const;
const SKILL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const DEFAULT_OUTPUT_MODES: readonly string[] = ['text/plain', 'application/json'];
/** An extension answers with JSON data parts. */
const EXTENSION_OUTPUT_MODES: readonly string[] = ['application/json'];
const JSON_MEDIA_TYPES = new Set(['application/json', 'application/a2a+json']);
const PUSH_METHODS = new Set(['CreateTaskPushNotificationConfig', 'GetTaskPushNotificationConfig', 'ListTaskPushNotificationConfigs', 'DeleteTaskPushNotificationConfig']);
/** The `A2A-Extensions` service parameter (§3.2.6), an HTTP header in this binding (§9.2). */
export const A2A_EXTENSIONS_HEADER = 'A2A-Extensions';
const MAX_ACTIVATED = 16;

type RpcResponse = { readonly jsonrpc: '2.0'; readonly id: JsonRpcId } & ({ readonly result: unknown } | { readonly error: JsonRpcErrorObject });

/** One HTTP request's context, shared by every call of a batch. */
interface RequestContext {
  readonly requestId: string;
  readonly signal: AbortSignal;
  readonly headers: Headers;
  /** The extensions this route serves that the request activated, in configuration order. */
  readonly activated: readonly A2aExtension[];
}

function rpcError(id: JsonRpcId, code: number, message: string): RpcResponse {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

/** Whether `A2A-Version` (header, else query parameter) names a version this server speaks. */
export function versionSupported(value: string | undefined): boolean {
  const v = (value ?? '').trim() || '0.3';
  const m = /^(\d+)\.(\d+)(?:\.\d+)?$/.exec(v);
  const [major, minor] = A2A_PROTOCOL_VERSION.split('.');
  return m !== null && m[1] === major && m[2] === minor;
}

/** The extension URIs an `A2A-Extensions` value names (comma-separated; at most 16 are read). */
export function activatedExtensions(value: string | undefined): ReadonlySet<string> {
  const uris = (value ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s !== '' && s.length <= 2048);
  return new Set(uris.slice(0, MAX_ACTIVATED));
}

function mediaMatches(accepted: string, offered: string): boolean {
  const a = accepted.trim().toLowerCase();
  if (a === '*/*' || a === offered) return true;
  return a.endsWith('/*') && offered.startsWith(a.slice(0, -1));
}

function requestIdOf(c: Context): string {
  const v: unknown = Reflect.get(c.var as object, 'requestId');
  return typeof v === 'string' ? v : randomUUID();
}

function issuesText(issues: readonly { readonly path: readonly PropertyKey[]; readonly message: string }[]): string {
  return issues
    .slice(0, 3)
    .map((i) => `${i.path.map(String).join('.') || '(root)'}: ${i.message}`)
    .join('; ');
}

/** The eight 16-bit groups of an address `isIPv6` accepts (an embedded dotted IPv4 tail included). */
function ipv6Groups(address: string): number[] {
  let s = address.toLowerCase();
  const v4 = /(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (v4 !== null) {
    const [a, b, c, d] = v4.slice(1).map(Number) as [number, number, number, number];
    s = `${s.slice(0, v4.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head, tail] = s.split('::');
  const groups = (t: string | undefined): number[] => (t === undefined || t === '' ? [] : t.split(':').map((g) => Number.parseInt(g, 16)));
  const h = groups(head);
  const t = groups(tail);
  return tail === undefined ? h : [...h, ...new Array<number>(8 - h.length - t.length).fill(0), ...t];
}

/**
 * The limit key of one client address: an IPv4 address as is; an IPv4-mapped IPv6 address
 * (`::ffff:192.0.2.1`, as a dual-stack socket reports IPv4 callers) as its IPv4 address; any other
 * IPv6 address as its /64 (`2001:db8:1:2::/64`), because one host is usually given a whole /64 and
 * could otherwise rotate addresses to get around a per-client limit; anything else as given, at
 * most 64 characters. Brackets and a zone index (`%eth0`) are ignored.
 */
export function clientAddressKey(address: string): string {
  const raw = address.trim();
  const a = raw.replace(/^\[(.*)\]$/, '$1');
  if (isIPv4(a)) return a;
  const bare = a.split('%')[0] ?? '';
  if (!isIPv6(bare)) return raw.slice(0, 64);
  const g = ipv6Groups(bare);
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) {
    const [hi = 0, lo = 0] = g.slice(6);
    return `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
  }
  return `${g
    .slice(0, 4)
    .map((x) => x.toString(16))
    .join(':')}::/64`;
}

/**
 * The default client of a request: the first `X-Real-IP` entry (Railway's edge sets it to the
 * client's address and replaces any copy the client sent), else the socket's remote address (a
 * caller on the private network), else null (an in-process request, which gets no per-client
 * limit). The address is keyed by {@link clientAddressKey}, so an IPv6 client is its /64.
 */
export function a2aClientKey(c: Context): string | null {
  const real = c.req.header('x-real-ip')?.split(',')[0]?.trim();
  if (real !== undefined && real !== '') return clientAddressKey(real);
  const env = c.env as { incoming?: { socket?: { remoteAddress?: unknown } } } | undefined;
  const socket = env?.incoming?.socket?.remoteAddress;
  return typeof socket === 'string' && socket !== '' ? clientAddressKey(socket) : null;
}

type BodyRead = { readonly ok: true; readonly text: string } | { readonly ok: false; readonly status: 408 | 413 };

/**
 * Reads `req`'s body as UTF-8 text, refusing it once it passes `maxBytes` (413) or has not fully
 * arrived after `timeoutMs` (408). A refused body is left unread: the response goes out and the
 * server drops the connection's remaining bytes.
 */
async function readBody(req: Request, maxBytes: number, timeoutMs: number): Promise<BodyRead> {
  const declared = req.headers.get('content-length')?.trim();
  if (declared !== undefined && /^\d+$/.test(declared) && !req.headers.has('transfer-encoding') && Number(declared) > maxBytes) {
    return { ok: false, status: 413 };
  }
  if (req.body === null) return { ok: true, text: '' };
  const reader = req.body.getReader();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<'late'>((resolve) => {
    timer = setTimeout(() => resolve('late'), timeoutMs);
  });
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const next = await Promise.race([reader.read(), late]);
      if (next === 'late') return { ok: false, status: 408 };
      if (next.done) break;
      size += next.value.byteLength;
      if (size > maxBytes) return { ok: false, status: 413 };
      chunks.push(next.value);
    }
  } finally {
    clearTimeout(timer);
  }
  return { ok: true, text: new TextDecoder().decode(Buffer.concat(chunks)) };
}

/** The A2A endpoint of each app (the first {@link a2aRoute} on it), so another path can share it. */
const MOUNTED = new WeakMap<object, Handler>();
/** Every path an A2A endpoint answers on each app. */
const A2A_PATHS = new WeakMap<object, Set<string>>();

function recordPath(app: object, path: string): void {
  const paths = A2A_PATHS.get(app) ?? new Set<string>();
  paths.add(path);
  A2A_PATHS.set(app, paths);
}

/** The paths an A2A endpoint answers on `app` (they keep the endpoint's own body limit). */
export function a2aPaths(app: object): ReadonlySet<string> {
  return A2A_PATHS.get(app) ?? new Set<string>();
}

/**
 * Answers `POST path` on `app` with the A2A endpoint already registered there: the same skills,
 * extensions, limits and in-flight counters. False when `app` has no A2A endpoint yet.
 */
export function addA2aPath<E extends Env>(app: Hono<E>, path: string): boolean {
  const handler = MOUNTED.get(app);
  if (handler === undefined) return false;
  if (!a2aPaths(app).has(path)) {
    recordPath(app, path);
    app.post(path, handler as Handler<E>);
  }
  return true;
}

/** Registers the A2A JSON-RPC endpoint on `app`. Throws on an invalid skill or extension set. */
export function a2aRoute<E extends Env>(app: Hono<E>, opts: A2aRouteOptions): void {
  const o = { ...DEFAULTS, ...opts };
  for (const [name, value, max] of [
    ['maxBodyBytes', o.maxBodyBytes, 16 * 1024 * 1024],
    ['maxBatch', o.maxBatch, 100],
    ['maxInFlight', o.maxInFlight, 10_000],
    ['maxInFlightPerClient', o.maxInFlightPerClient, 10_000],
    ['bodyTimeoutMs', o.bodyTimeoutMs, 600_000],
    ['timeoutMs', o.timeoutMs, 3_600_000],
    ['maxReplyBytes', o.maxReplyBytes, 16 * 1024 * 1024],
  ] as const) {
    if (!Number.isInteger(value) || value < 1 || value > max) throw new TypeError(`${name} must be an integer in [1, ${max}]`);
  }
  const log = opts.log ?? silentLogger;
  const skills = new Map<string, A2aSkill>();
  for (const s of opts.skills) {
    if (!SKILL_ID_RE.test(s.id)) throw new TypeError(`invalid skill id ${JSON.stringify(s.id)}`);
    if (skills.has(s.id)) throw new TypeError(`duplicate skill id ${s.id}`);
    if (opts.card !== undefined && !opts.card.skills.some((k) => k.id === s.id)) throw new TypeError(`skill ${s.id} is not declared in the agent card`);
    skills.set(s.id, s);
  }
  if (skills.size === 0) throw new TypeError('a2aRoute needs at least one skill');
  const extensions: A2aExtension[] = [];
  for (const e of opts.extensions ?? []) {
    if (e.uri.length === 0 || e.uri.length > 2048 || e.uri.includes(',')) throw new TypeError(`invalid extension uri ${JSON.stringify(e.uri)}`);
    if (extensions.some((x) => x.uri === e.uri)) throw new TypeError(`duplicate extension ${e.uri}`);
    if (opts.card !== undefined && !(opts.card.capabilities.extensions ?? []).some((x) => x.uri === e.uri)) {
      throw new TypeError(`extension ${e.uri} is not declared in the agent card`);
    }
    extensions.push(e);
  }
  const clientKey = opts.clientKey ?? a2aClientKey;
  let inFlight = 0;
  const perClient = new Map<string, number>();
  /** Bodies being received, per client; at most `maxReadsPerClient` (none counted for a null client). */
  const readsPerClient = new Map<string, number>();
  const maxReadsPerClient = 2 * o.maxInFlightPerClient;

  /** Whether a request from `client` would get no slot now. */
  function busy(client: string | null): boolean {
    return inFlight >= o.maxInFlight || (client !== null && (perClient.get(client) ?? 0) >= o.maxInFlightPerClient);
  }

  function release(counts: Map<string, number>, client: string): void {
    const left = (counts.get(client) ?? 1) - 1;
    if (left > 0) counts.set(client, left);
    else counts.delete(client);
  }

  function tooBusy(c: Context<E>, extra: Readonly<Record<string, string>> = {}): Response {
    return c.json(rpcError(null, A2A_ERROR.INTERNAL_ERROR, 'busy, retry later'), 429, { 'Retry-After': '1', ...extra });
  }

  function pickSkill(req: SendMessageRequest): A2aSkill {
    const sid = req.metadata?.['skillId'] ?? req.message.metadata?.['skillId'];
    const only = skills.size === 1 ? [...skills.values()][0] : undefined;
    if (sid === undefined && only !== undefined) return only;
    if (typeof sid !== 'string') {
      throw new A2aError(A2A_ERROR.INVALID_PARAMS, `metadata.skillId is required: one of ${[...skills.keys()].join(', ')}`);
    }
    const skill = skills.get(sid);
    if (skill === undefined) throw new A2aError(A2A_ERROR.INVALID_PARAMS, `unknown skill; use one of ${[...skills.keys()].join(', ')}`);
    return skill;
  }

  /** The activated extension that claims this message, if any. A `claims` that throws claims nothing. */
  function claimant(message: Message, ctx: RequestContext): A2aExtension | undefined {
    return ctx.activated.find((e) => {
      try {
        return e.claims(message);
      } catch {
        return false;
      }
    });
  }

  /** Runs a skill or extension handler under the route timeout, and validates what it returns. */
  async function runHandler(
    label: Readonly<Record<string, string>>,
    requestId: string,
    clientSignal: AbortSignal,
    call: (signal: AbortSignal) => SkillReply | Promise<SkillReply>,
  ): Promise<SkillReply> {
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), o.timeoutMs);
    const signal = AbortSignal.any([deadline.signal, clientSignal]);
    try {
      const reply = await new Promise<unknown>((resolve, reject) => {
        signal.addEventListener('abort', () => reject(new A2aError(A2A_ERROR.INTERNAL_ERROR, 'the skill did not answer in time')), { once: true });
        Promise.resolve()
          .then(() => call(signal))
          .then(resolve, reject);
      });
      const parsed = SkillReplySchema.safeParse(reply);
      if (!parsed.success) {
        log('error', 'a2a skill returned an invalid reply', { requestId, ...label, issues: issuesText(parsed.error.issues) });
        throw new A2aError(A2A_ERROR.INTERNAL_ERROR, 'Internal error');
      }
      return parsed.data;
    } finally {
      clearTimeout(timer);
    }
  }

  function checkOutputModes(req: SendMessageRequest, offered: readonly string[], who: string): void {
    const accepted = req.configuration?.acceptedOutputModes ?? [];
    if (accepted.length > 0 && !accepted.some((a) => offered.some((m) => mediaMatches(a, m)))) {
      throw new A2aError(A2A_ERROR.CONTENT_TYPE_NOT_SUPPORTED, `${who} answers with ${offered.join(', ')}`);
    }
  }

  /** The agent Message carrying `reply`, refused when it is larger than `maxReplyBytes`. */
  function agentMessage(req: SendMessageRequest, reply: SkillReply, requestId: string, label: Readonly<Record<string, string>>, extension?: string): unknown {
    const message = {
      messageId: randomUUID(),
      contextId: req.message.contextId ?? randomUUID(),
      role: 'ROLE_AGENT',
      parts: reply.parts,
      ...(reply.metadata === undefined ? {} : { metadata: reply.metadata }),
      ...(extension === undefined ? {} : { extensions: [extension] }),
    };
    const size = Buffer.byteLength(JSON.stringify(message), 'utf8');
    if (size > o.maxReplyBytes) {
      log('error', 'a2a reply too large', { requestId, ...label, bytes: size });
      throw new A2aError(A2A_ERROR.INTERNAL_ERROR, 'Internal error');
    }
    return { message };
  }

  async function sendMessage(params: unknown, ctx: RequestContext): Promise<unknown> {
    const { requestId, signal: clientSignal } = ctx;
    const parsed = SendMessageRequestSchema.safeParse(params ?? {});
    if (!parsed.success) throw new A2aError(A2A_ERROR.INVALID_PARAMS, `Invalid params: ${issuesText(parsed.error.issues)}`);
    const req = parsed.data;
    if (req.message.role !== 'ROLE_USER') throw new A2aError(A2A_ERROR.INVALID_PARAMS, 'message.role must be ROLE_USER');
    if (req.message.taskId !== undefined) throw new A2aError(A2A_ERROR.TASK_NOT_FOUND, 'Task not found');
    if (req.configuration?.taskPushNotificationConfig !== undefined) {
      throw new A2aError(A2A_ERROR.PUSH_NOTIFICATION_NOT_SUPPORTED, 'Push notifications are not supported');
    }
    const extension = claimant(req.message, ctx);
    if (extension !== undefined) {
      const label = { extension: extension.uri };
      checkOutputModes(req, EXTENSION_OUTPUT_MODES, `extension ${extension.uri}`);
      const reply = await runHandler(label, requestId, clientSignal, (signal) =>
        extension.handle({ uri: extension.uri, message: req.message, metadata: req.metadata, headers: ctx.headers, requestId, signal }),
      );
      return agentMessage(req, reply, requestId, label, extension.uri);
    }
    const skill = pickSkill(req);
    const accepts = skill.accepts ?? ['text', 'data'];
    const texts: string[] = [];
    const data: unknown[] = [];
    for (const part of req.message.parts) {
      if (part.text !== undefined && accepts.includes('text')) texts.push(part.text);
      else if (part.data !== undefined && accepts.includes('data')) data.push(part.data);
      else throw new A2aError(A2A_ERROR.CONTENT_TYPE_NOT_SUPPORTED, `skill ${skill.id} accepts ${accepts.join(' and ')} parts only`);
    }
    checkOutputModes(req, skill.outputModes ?? DEFAULT_OUTPUT_MODES, `skill ${skill.id}`);
    const label = { skill: skill.id };
    const input = { skillId: skill.id, message: req.message, text: texts.join('\n'), data, metadata: req.metadata, requestId };
    const reply = await runHandler(label, requestId, clientSignal, (signal) => skill.handle({ ...input, signal }));
    return agentMessage(req, reply, requestId, label);
  }

  async function dispatch(method: string, params: unknown, ctx: RequestContext): Promise<unknown> {
    switch (method) {
      case 'SendMessage':
      case 'message/send':
        return sendMessage(params, ctx);
      case 'GetTask':
      case 'CancelTask':
      case 'SubscribeToTask':
        throw new A2aError(A2A_ERROR.TASK_NOT_FOUND, 'Task not found');
      case 'SendStreamingMessage':
      case 'ListTasks':
        throw new A2aError(A2A_ERROR.UNSUPPORTED_OPERATION, `${method} is not supported by this agent`);
      case 'GetExtendedAgentCard':
        throw new A2aError(A2A_ERROR.EXTENDED_AGENT_CARD_NOT_CONFIGURED, 'Extended agent card not configured');
      default:
        if (PUSH_METHODS.has(method)) throw new A2aError(A2A_ERROR.PUSH_NOTIFICATION_NOT_SUPPORTED, 'Push notifications are not supported');
        throw new A2aError(A2A_ERROR.METHOD_NOT_FOUND, 'Method not found');
    }
  }

  async function handleOne(raw: unknown, versionOk: boolean, ctx: RequestContext): Promise<RpcResponse | null> {
    const env = JsonRpcRequestSchema.safeParse(raw);
    if (!env.success) return rpcError(salvageId(raw), A2A_ERROR.INVALID_REQUEST, 'Invalid Request');
    const { id, method, params } = env.data;
    if (id === undefined) {
      log('debug', 'a2a notification dropped', { requestId: ctx.requestId, method });
      return null;
    }
    try {
      if (!versionOk) {
        throw new A2aError(A2A_ERROR.VERSION_NOT_SUPPORTED, `A2A version not supported; send A2A-Version: ${A2A_PROTOCOL_VERSION}`, {
          supportedVersions: A2A_PROTOCOL_VERSION,
        });
      }
      return { jsonrpc: '2.0', id, result: await dispatch(method, params, ctx) };
    } catch (e) {
      if (e instanceof A2aError) return { jsonrpc: '2.0', id, error: errorObject(e) };
      log('error', 'a2a handler failed', { requestId: ctx.requestId, method, error: e instanceof Error ? e.message : String(e) });
      return rpcError(id, A2A_ERROR.INTERNAL_ERROR, 'Internal error');
    }
  }

  const handler: Handler<E> = async (c) => {
    const mediaType = (c.req.header('content-type') ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
    if (!JSON_MEDIA_TYPES.has(mediaType)) {
      return c.json(rpcError(null, A2A_ERROR.INVALID_REQUEST, 'Content-Type must be application/json'), 415);
    }
    const client = clientKey(c);
    // Refused before the body is read when the answer would be 429 anyway, or when this client is
    // already sending `maxReadsPerClient` bodies: what is buffered stays bounded per client.
    const reading = client === null ? 0 : (readsPerClient.get(client) ?? 0);
    if (busy(client) || reading >= maxReadsPerClient) return tooBusy(c, { Connection: 'close' });
    // The body arrives before the request takes a slot, so a slow or silent body holds none.
    if (client !== null) readsPerClient.set(client, reading + 1);
    let body: BodyRead;
    try {
      body = await readBody(c.req.raw, o.maxBodyBytes, o.bodyTimeoutMs);
    } finally {
      if (client !== null) release(readsPerClient, client);
    }
    if (!body.ok) {
      return body.status === 413
        ? c.json(rpcError(null, A2A_ERROR.INVALID_REQUEST, `request exceeds ${o.maxBodyBytes} bytes`), 413)
        : c.json(rpcError(null, A2A_ERROR.INVALID_REQUEST, `request body not received within ${o.bodyTimeoutMs} ms`), 408, { Connection: 'close' });
    }
    if (busy(client)) return tooBusy(c);
    const mine = client === null ? 0 : (perClient.get(client) ?? 0);
    inFlight += 1;
    if (client !== null) perClient.set(client, mine + 1);
    try {
      let raw: unknown;
      try {
        raw = JSON.parse(body.text);
      } catch {
        return c.json(rpcError(null, A2A_ERROR.PARSE_ERROR, 'Parse error'));
      }
      const requested = activatedExtensions(c.req.header(A2A_EXTENSIONS_HEADER));
      const ctx: RequestContext = {
        requestId: requestIdOf(c),
        signal: c.req.raw.signal,
        headers: c.req.raw.headers,
        activated: extensions.filter((e) => requested.has(e.uri)),
      };
      // The answer SHOULD list the extensions activated for this request (A2A's extensions topic,
      // "Extension Activation", step 3; the specification's §4.6 leaves the answer unsaid).
      if (ctx.activated.length > 0) c.header(A2A_EXTENSIONS_HEADER, ctx.activated.map((e) => e.uri).join(','));
      const versionOk = versionSupported(c.req.header('a2a-version') ?? c.req.query('A2A-Version'));
      if (!Array.isArray(raw)) {
        const one = await handleOne(raw, versionOk, ctx);
        return one === null ? c.body(null, 204) : c.json(one);
      }
      if (raw.length === 0) return c.json(rpcError(null, A2A_ERROR.INVALID_REQUEST, 'Invalid Request: empty batch'));
      if (raw.length > o.maxBatch) return c.json(rpcError(null, A2A_ERROR.INVALID_REQUEST, `Invalid Request: batch exceeds ${o.maxBatch} requests`));
      const out: RpcResponse[] = [];
      for (const item of raw) {
        const r = await handleOne(item, versionOk, ctx);
        if (r !== null) out.push(r);
      }
      return out.length === 0 ? c.body(null, 204) : c.json(out);
    } finally {
      inFlight -= 1;
      if (client !== null) release(perClient, client);
    }
  };

  const path = opts.path ?? A2A_JSONRPC_PATH;
  if (!MOUNTED.has(app)) MOUNTED.set(app, handler as Handler);
  recordPath(app, path);
  app.post(path, handler);
}
