/**
 * A2A v1.0 JSON-RPC wire types (specification §3.2, §4.1, §9): the request envelope, Message and
 * Part, the error codes and the ErrorInfo detail carried in `error.data`.
 */
import { z } from 'zod';

/** JSON-RPC 2.0 and A2A error codes (§9.5). */
export const A2A_ERROR = Object.freeze({
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
  TASK_NOT_FOUND: -32001,
  TASK_NOT_CANCELABLE: -32002,
  PUSH_NOTIFICATION_NOT_SUPPORTED: -32003,
  UNSUPPORTED_OPERATION: -32004,
  CONTENT_TYPE_NOT_SUPPORTED: -32005,
  INVALID_AGENT_RESPONSE: -32006,
  EXTENDED_AGENT_CARD_NOT_CONFIGURED: -32007,
  EXTENSION_SUPPORT_REQUIRED: -32008,
  VERSION_NOT_SUPPORTED: -32009,
} as const);
export type A2aErrorCode = (typeof A2A_ERROR)[keyof typeof A2A_ERROR];

/** `ErrorInfo.reason` for the A2A-specific codes. */
const REASONS: Partial<Record<number, string>> = {
  [A2A_ERROR.TASK_NOT_FOUND]: 'TASK_NOT_FOUND',
  [A2A_ERROR.TASK_NOT_CANCELABLE]: 'TASK_NOT_CANCELABLE',
  [A2A_ERROR.PUSH_NOTIFICATION_NOT_SUPPORTED]: 'PUSH_NOTIFICATION_NOT_SUPPORTED',
  [A2A_ERROR.UNSUPPORTED_OPERATION]: 'UNSUPPORTED_OPERATION',
  [A2A_ERROR.CONTENT_TYPE_NOT_SUPPORTED]: 'CONTENT_TYPE_NOT_SUPPORTED',
  [A2A_ERROR.INVALID_AGENT_RESPONSE]: 'INVALID_AGENT_RESPONSE',
  [A2A_ERROR.EXTENDED_AGENT_CARD_NOT_CONFIGURED]: 'EXTENDED_AGENT_CARD_NOT_CONFIGURED',
  [A2A_ERROR.EXTENSION_SUPPORT_REQUIRED]: 'EXTENSION_SUPPORT_REQUIRED',
  [A2A_ERROR.VERSION_NOT_SUPPORTED]: 'VERSION_NOT_SUPPORTED',
};

export const ERROR_INFO_TYPE = 'type.googleapis.com/google.rpc.ErrorInfo';
export const A2A_ERROR_DOMAIN = 'a2a-protocol.org';

/** A JSON-RPC error a skill handler may throw to answer with a specific code. */
export class A2aError extends Error {
  readonly code: A2aErrorCode;
  /** ErrorInfo metadata (string values), for A2A-specific codes. */
  readonly metadata: Readonly<Record<string, string>> | undefined;

  constructor(code: A2aErrorCode, message: string, metadata?: Readonly<Record<string, string>>) {
    super(message);
    this.name = 'A2aError';
    this.code = code;
    this.metadata = metadata;
  }
}

export type JsonRpcId = string | number | null;

export interface JsonRpcErrorObject {
  readonly code: number;
  readonly message: string;
  readonly data?: readonly Record<string, unknown>[];
}

/** The JSON-RPC error object for `err`; A2A-specific codes carry an ErrorInfo in `data`. */
export function errorObject(err: A2aError): JsonRpcErrorObject {
  const reason = REASONS[err.code];
  if (reason === undefined) return { code: err.code, message: err.message };
  return {
    code: err.code,
    message: err.message,
    data: [{ '@type': ERROR_INFO_TYPE, reason, domain: A2A_ERROR_DOMAIN, ...(err.metadata === undefined ? {} : { metadata: err.metadata }) }],
  };
}

const MAX_ID_CHARS = 128;
const idString = z.string().min(1).max(MAX_ID_CHARS);

/** A JSON-RPC 2.0 request envelope. `id` absent means a notification. */
export const JsonRpcRequestSchema = z.object({
  jsonrpc: z.literal('2.0'),
  method: z.string().min(1).max(128),
  params: z.record(z.string(), z.unknown()).optional(),
  id: z.union([z.string().max(MAX_ID_CHARS), z.number().int().safe(), z.null()]).optional(),
});

/** Picks a usable id out of a malformed request, so its error can still be correlated. */
export function salvageId(raw: unknown): JsonRpcId {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const id = (raw as { id?: unknown }).id;
  if (typeof id === 'string' && id.length <= MAX_ID_CHARS) return id;
  if (typeof id === 'number' && Number.isSafeInteger(id)) return id;
  return null;
}

/** Part (§4.1.6): exactly one of `text`, `raw`, `url`, `data`. */
export const PartSchema = z
  .looseObject({
    text: z.string().optional(),
    raw: z.string().optional(),
    url: z.string().max(2048).optional(),
    data: z.unknown().optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
    filename: z.string().max(256).optional(),
    mediaType: z.string().max(128).optional(),
  })
  .superRefine((p, ctx) => {
    // JSON has no `undefined`, so a present key (even `data: null`) is never undefined here.
    const kinds = (['text', 'raw', 'url', 'data'] as const).filter((k) => p[k] !== undefined);
    if (kinds.length !== 1) ctx.addIssue({ code: 'custom', message: 'a part must contain exactly one of text, raw, url, data' });
  });
export type Part = z.infer<typeof PartSchema>;

/** Message (§4.1.4). */
export const MessageSchema = z.looseObject({
  messageId: idString,
  contextId: idString.optional(),
  taskId: idString.optional(),
  role: z.enum(['ROLE_USER', 'ROLE_AGENT']),
  parts: z.array(PartSchema).min(1).max(32),
  metadata: z.record(z.string(), z.unknown()).optional(),
  extensions: z.array(z.string().max(2048)).max(16).optional(),
  referenceTaskIds: z.array(idString).max(16).optional(),
});
export type Message = z.infer<typeof MessageSchema>;

/** SendMessageRequest (§3.2.1) and its configuration (§3.2.2). */
export const SendMessageRequestSchema = z.looseObject({
  tenant: z.string().max(256).optional(),
  message: MessageSchema,
  configuration: z
    .looseObject({
      acceptedOutputModes: z.array(z.string().max(128)).max(32).optional(),
      taskPushNotificationConfig: z.unknown().optional(),
      historyLength: z.number().int().min(0).optional(),
      returnImmediately: z.boolean().optional(),
    })
    .optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});
export type SendMessageRequest = z.infer<typeof SendMessageRequestSchema>;

/** A part a skill returns: text or JSON data. */
export const ReplyPartSchema = z.union([
  z.strictObject({ text: z.string(), mediaType: z.string().max(128).optional() }),
  z.strictObject({ data: z.unknown().refine((v) => v !== undefined, 'data is required'), mediaType: z.string().max(128).optional() }),
]);
export type ReplyPart = z.infer<typeof ReplyPartSchema>;

/** What a skill handler returns; the route wraps it in an agent Message. */
export const SkillReplySchema = z.strictObject({
  parts: z.array(ReplyPartSchema).min(1).max(32),
  metadata: z.record(z.string(), z.unknown()).optional(),
});
export type SkillReply = z.infer<typeof SkillReplySchema>;
