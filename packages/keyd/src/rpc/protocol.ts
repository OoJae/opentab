/**
 * The keyd socket protocol: newline-delimited JSON-RPC 2.0 over a Unix socket. The methods are
 * exactly the typed signing methods plus `identity`, `status` and `resyncLane`; there is no
 * method that signs caller-supplied bytes. Every request needs an `id` (no notifications, no
 * batches). Errors carry the keyd error code in `error.data.error`.
 */
import { z } from 'zod';
import { type KeydErrorCode, KEYD_ERROR_CODES } from '../errors.js';
import { KEY_NAME_RE } from '../keys/key.js';
import { KEY_ROLES } from '../roles.js';
import { acceptSchema, anyHelloSchema } from '../validate.js';
import {
  aauthRequestWire,
  agreementWire,
  attestationWire,
  bytesWire,
  closeAckWire,
  closeWire,
  drpRequestWire,
  limitWire,
  policyWire,
  receiptWire,
  reportWire,
  statusRequestWire,
  u64Wire,
  voucherWire,
} from './wire.js';

/** Largest request or response line, in bytes (a 16-lane close is under 4 KiB). */
export const MAX_MESSAGE_BYTES = 64 * 1024;

export const JSONRPC_ERROR = Object.freeze({
  parseError: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internal: -32603,
  /** The request was well formed but keyd's policy or checks refused it. */
  refused: -32001,
  unknownKey: -32002,
  forbidden: -32003,
  unavailable: -32004,
  tooLarge: -32005,
  busy: -32006,
});

/** The JSON-RPC error code for a keyd error code. */
export function rpcErrorCode(code: KeydErrorCode): number {
  switch (code) {
    case 'invalid_params':
      return JSONRPC_ERROR.invalidParams;
    case 'unknown_key':
      return JSONRPC_ERROR.unknownKey;
    case 'role_forbidden':
    case 'ci_key_misuse':
    case 'key_type_unsupported':
      return JSONRPC_ERROR.forbidden;
    case 'unavailable':
    case 'persist_failed':
    case 'audit_failed':
      return JSONRPC_ERROR.unavailable;
    case 'message_too_large':
      return JSONRPC_ERROR.tooLarge;
    case 'too_many_requests':
      return JSONRPC_ERROR.busy;
    case 'internal':
      return JSONRPC_ERROR.internal;
    default:
      return JSONRPC_ERROR.refused;
  }
}

const keyName = z.string().regex(KEY_NAME_RE);
const signed = <T extends z.ZodRawShape>(shape: T) => z.strictObject({ key: keyName, ...shape });

/** Params schema per method. */
export const METHOD_PARAMS = {
  identity: signed({}),
  status: z.strictObject({}),
  // Either hello form: `iss.sessionKey` (an ed25519 key) or `iss.sessionKeyId` (an EVM key).
  signHello: signed({ hello: anyHelloSchema }),
  signAccept: signed({ accept: acceptSchema }),
  signAgreement: signed({ agreement: agreementWire.schema }),
  signVoucher: signed({ voucher: voucherWire.schema, policy: policyWire.schema }),
  signClose: signed({ close: closeWire.schema }),
  signReceipt: signed({ receipt: receiptWire.schema }),
  signCloseAck: signed({ ack: closeAckWire.schema }),
  signReport: signed({ report: reportWire.schema }),
  signAttestation: signed({ attestation: attestationWire.schema }),
  signStatusRequest: signed({ request: statusRequestWire.schema }),
  signDrpRequest: signed({ request: drpRequestWire.schema }),
  signLimit: signed({ limit: limitWire.schema }),
  // The card as JSON; keyd's card checks (card.ts) decide what it signs.
  signCard: signed({ card: z.record(z.string(), z.unknown()) }),
  // An AAuth request's typed parts; keyd builds the signature base (aauth.ts).
  signAAuthRequest: signed({ request: aauthRequestWire.schema }),
  // `answered`: the buyer-signed voucher the receipt answers (absent from older clients).
  resyncLane: signed({
    receipt: receiptWire.schema,
    signature: bytesWire(64),
    answered: z.strictObject({ voucher: voucherWire.schema, signature: bytesWire(64) }).optional(),
  }),
} as const;

export type RpcMethod = keyof typeof METHOD_PARAMS;
export const RPC_METHODS = Object.keys(METHOD_PARAMS) as RpcMethod[];

export function isRpcMethod(method: string): method is RpcMethod {
  return Object.hasOwn(METHOD_PARAMS, method);
}

export const requestSchema = z.strictObject({
  jsonrpc: z.literal('2.0'),
  id: z.union([z.number().int().min(0).max(Number.MAX_SAFE_INTEGER), z.string().min(1).max(64)]),
  method: z.string().min(1).max(64),
  params: z.unknown().optional(),
});

export type RpcId = z.infer<typeof requestSchema>['id'];

// ---------------------------------------------------------------------------
// Results (the client parses them strictly)

const hex = (bytes: number) => z.string().regex(new RegExp(`^[0-9a-f]{${bytes * 2}}$`));

export const signatureResultSchema = z.strictObject({ signature: bytesWire(64) });

/** `signCard`'s result: the A2A `AgentCardSignature` (base64url protected header and 64-byte signature). */
export const cardSignatureResultSchema = z.strictObject({
  protected: z.string().regex(/^[A-Za-z0-9_-]{1,4096}$/),
  signature: z.string().regex(/^[A-Za-z0-9_-]{86}$/),
});

/** A key's public key: 32 bytes (ed25519) or 33 (a compressed secp256k1 key). */
const publicKeyHex = z.union([hex(32), z.string().regex(/^0[23][0-9a-f]{64}$/)]);

export const keyInfoSchema = z.strictObject({
  name: keyName,
  role: z.enum(KEY_ROLES),
  publicKey: publicKeyHex,
  keyId: z.strictObject({ namespace: z.string().max(128), keyType: z.string().max(32), publicKey: publicKeyHex }),
  keyIdHash: hex(32),
  // Present on an EVM key only.
  keyType: z.literal('secp256k1').optional(),
  address: z.string().regex(/^0x[0-9a-fA-F]{40}$/).optional(),
});

export const statusSchema = z.strictObject({
  version: z.string().max(64),
  keys: z.array(keyInfoSchema).max(1024),
  restored: z.boolean(),
  restoredAt: z.number().int().nullable(),
  restoreReason: z.string().max(512).nullable(),
  unsyncedLanes: z.number().int().min(0),
  audit: z.strictObject({ seq: z.number().int().min(0), hash: hex(32) }),
  failure: z.string().max(1024).nullable(),
  // Absent from daemons older than these fields.
  storage: z
    .strictObject({
      stateBytes: z.number().int().min(0).nullable(),
      stateMaxBytes: z.number().int().min(0),
      auditBytes: z.number().int().min(0).nullable(),
      auditMaxBytes: z.number().int().min(0),
      tabs: z.number().int().min(0),
    })
    .optional(),
  warnings: z.array(z.string().max(1024)).max(16).optional(),
});

export const resyncResultSchema = z.strictObject({
  tabId: u64Wire,
  lane: z.number().int().min(0).max(0xffff),
  seq: u64Wire,
  chargedCumulative: u64Wire,
});

export const responseSchema = z.union([
  z.strictObject({ jsonrpc: z.literal('2.0'), id: requestSchema.shape.id.nullable(), result: z.unknown() }),
  z.strictObject({
    jsonrpc: z.literal('2.0'),
    id: requestSchema.shape.id.nullable(),
    error: z.strictObject({
      code: z.number().int(),
      message: z.string().max(4096),
      data: z.strictObject({ error: z.enum(KEYD_ERROR_CODES) }).optional(),
    }),
  }),
]);
