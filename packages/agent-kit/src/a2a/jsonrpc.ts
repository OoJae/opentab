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
 * Extensions (§4.6, §3.2.6): a request activates the extensions it names in the `A2A-Extensions`
 * header. An activated extension this route serves answers the messages it claims (for example,
 * those carrying metadata under its URI) in place of a skill, and the answer echoes the activated
 * URIs in `A2A-Extensions` (A2A's extensions topic, "Extension Activation", step 3: SHOULD). An
 * extension a request does not activate is never consulted, so a client unaware of it gets the
 * skills' behaviour.
 */
import { randomUUID } from 'node:crypto';
import type { Context, Env, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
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
  /** Skill handler timeout in milliseconds (default 120000). */
  readonly timeoutMs?: number;
  /** Cap on a serialized reply in bytes (default 256 KiB). */
  readonly maxReplyBytes?: number;
  readonly log?: Logger;
}

const DEFAULTS = { maxBodyBytes: 65_536, maxBatch: 4, maxInFlight: 8, timeoutMs: 120_000, maxReplyBytes: 262_144 } as const;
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

/** Registers the A2A JSON-RPC endpoint on `app`. Throws on an invalid skill or extension set. */
export function a2aRoute<E extends Env>(app: Hono<E>, opts: A2aRouteOptions): void {
  const o = { ...DEFAULTS, ...opts };
  for (const [name, value, max] of [
    ['maxBodyBytes', o.maxBodyBytes, 16 * 1024 * 1024],
    ['maxBatch', o.maxBatch, 100],
    ['maxInFlight', o.maxInFlight, 10_000],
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
  let inFlight = 0;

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

  app.post(
    opts.path ?? A2A_JSONRPC_PATH,
    bodyLimit({
      maxSize: o.maxBodyBytes,
      onError: (c) => c.json(rpcError(null, A2A_ERROR.INVALID_REQUEST, `request exceeds ${o.maxBodyBytes} bytes`), 413),
    }),
    async (c) => {
      const mediaType = (c.req.header('content-type') ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
      if (!JSON_MEDIA_TYPES.has(mediaType)) {
        return c.json(rpcError(null, A2A_ERROR.INVALID_REQUEST, 'Content-Type must be application/json'), 415);
      }
      if (inFlight >= o.maxInFlight) {
        return c.json(rpcError(null, A2A_ERROR.INTERNAL_ERROR, 'busy, retry later'), 429, { 'Retry-After': '1' });
      }
      inFlight += 1;
      try {
        let raw: unknown;
        try {
          raw = JSON.parse(await c.req.text());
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
      }
    },
  );
}
