/**
 * JSON encodings of the codec message types for the keyd socket: u64 values are decimal strings,
 * u8/u16/u32 are numbers, byte fields are lowercase hex of the exact length, a ContractAddress is
 * `{ index, subindex }` with decimal strings. Decoders are strict zod schemas (unknown fields,
 * wrong lengths and out-of-range values are refused) that produce the codec's own types.
 */
import {
  type AAuthSigningRequest,
  type CloseAckV1,
  type CloseVoucherV1,
  type ConsentAttestationV1,
  type ContractAddress,
  contractAddress,
  fromHex,
  type LaneState,
  type LimitV1,
  MAX_LANES,
  type ReceiptV1,
  type ReportV1,
  type TabAgreementV1,
  toHex,
  U64_MAX,
  type VoucherV1,
} from '@opentab/codec';
import { z } from 'zod';
import type { VoucherPolicy } from '../signer.js';
import type { DrpRequestV1 } from '../drpRequest.js';
import type { TabStatusRequestV1 } from '../statusRequest.js';

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

export const u64Wire = z
  .string()
  .regex(/^(0|[1-9][0-9]{0,19})$/, 'expected a u64 decimal string')
  .transform((s) => BigInt(s))
  .refine((v) => v <= U64_MAX, 'out of u64 range');

export const bytesWire = (length: number) =>
  z
    .string()
    .regex(new RegExp(`^[0-9a-f]{${length * 2}}$`), `expected ${length} bytes of lowercase hex`)
    .transform((s) => fromHex(s, length));

const uint = (max: number) => z.number().int().min(0).max(max);

const contractWire = z
  .strictObject({ index: u64Wire, subindex: u64Wire })
  .transform((c): ContractAddress => contractAddress(c.index, c.subindex));

const laneStateWire = z.strictObject({
  lane: uint(0xffff),
  seq: u64Wire,
  chargedCumulative: u64Wire,
  lastReceiptHash: bytesWire(32),
});

type FieldKind = 'bytes16' | 'bytes32' | 'u64' | 'u8' | 'u16' | 'u32' | 'contract' | 'lanes';

const FIELD_SCHEMAS: Record<FieldKind, z.ZodType> = {
  bytes16: bytesWire(16),
  bytes32: bytesWire(32),
  u64: u64Wire,
  u8: uint(0xff),
  u16: uint(0xffff),
  u32: uint(0xffff_ffff),
  contract: contractWire,
  lanes: z.array(laneStateWire).max(MAX_LANES),
};

function fieldToWire(kind: FieldKind, value: unknown): JsonValue {
  switch (kind) {
    case 'bytes16':
    case 'bytes32':
      return toHex(value as Uint8Array);
    case 'u64':
      return (value as bigint).toString();
    case 'u8':
    case 'u16':
    case 'u32':
      return value as number;
    case 'contract': {
      const c = value as ContractAddress;
      return { index: c.index.toString(), subindex: c.subindex.toString() };
    }
    case 'lanes':
      return (value as LaneState[]).map((l) => ({
        lane: l.lane,
        seq: l.seq.toString(),
        chargedCumulative: l.chargedCumulative.toString(),
        lastReceiptHash: toHex(l.lastReceiptHash),
      }));
  }
}

export interface WireCodec<T> {
  /** Strict decoder from the JSON form. */
  readonly schema: z.ZodType<T>;
  toWire(value: T): JsonObject;
}

function wireCodec<T>(fields: { readonly [K in keyof T & string]-?: FieldKind }): WireCodec<T> {
  const entries = Object.entries(fields) as [string, FieldKind][];
  const shape: Record<string, z.ZodType> = {};
  for (const [name, kind] of entries) shape[name] = FIELD_SCHEMAS[kind];
  return {
    schema: z.strictObject(shape) as unknown as z.ZodType<T>,
    toWire(value: T): JsonObject {
      const rec = value as Record<string, unknown>;
      const out: JsonObject = {};
      for (const [name, kind] of entries) out[name] = fieldToWire(kind, rec[name]);
      return out;
    },
  };
}

export const voucherWire = wireCodec<VoucherV1>({
  genesis: 'bytes32',
  bureau: 'contract',
  tabId: 'u64',
  lane: 'u16',
  seq: 'u64',
  ackedCumulative: 'u64',
  maxPrice: 'u64',
  requestHash: 'bytes32',
  prevReceiptHash: 'bytes32',
  issuedAt: 'u64',
});

export const receiptWire = wireCodec<ReceiptV1>({
  genesis: 'bytes32',
  bureau: 'contract',
  tabId: 'u64',
  lane: 'u16',
  seq: 'u64',
  voucherHash: 'bytes32',
  responseHash: 'bytes32',
  charged: 'u64',
  chargedCumulative: 'u64',
  issuedAt: 'u64',
});

export const agreementWire = wireCodec<TabAgreementV1>({
  genesis: 'bytes32',
  bureau: 'contract',
  lineId: 'u64',
  sellerToken: 'u64',
  sellerWallet: 'bytes32',
  limit: 'u64',
  cycleMs: 'u64',
  graceMs: 'u64',
  maxLanes: 'u16',
  priceScheduleHash: 'bytes32',
  termsHash: 'bytes32',
  handshakeHash: 'bytes32',
  nonce: 'u64',
  expiry: 'u64',
});

export const closeWire = wireCodec<CloseVoucherV1>({
  genesis: 'bytes32',
  bureau: 'contract',
  tabId: 'u64',
  cycle: 'u32',
  lanes: 'lanes',
  total: 'u64',
  issuedAt: 'u64',
});

export const closeAckWire = wireCodec<CloseAckV1>({
  genesis: 'bytes32',
  bureau: 'contract',
  tabId: 'u64',
  cycle: 'u32',
  closeHash: 'bytes32',
  issuedAt: 'u64',
});

export const reportWire = wireCodec<ReportV1>({
  genesis: 'bytes32',
  bureau: 'contract',
  tabId: 'u64',
  cycle: 'u32',
  vouchersHash: 'bytes32',
  issuedAt: 'u64',
});

export const attestationWire = wireCodec<ConsentAttestationV1>({
  genesis: 'bytes32',
  bureau: 'contract',
  owner: 'bytes32',
  termsHash: 'bytes32',
  vraTx: 'bytes32',
  vaaTx: 'bytes32',
  statementsHash: 'bytes32',
  tier: 'u8',
  subjectKey: 'bytes32',
  validUntil: 'u64',
});

export const policyWire: WireCodec<VoucherPolicy> = {
  schema: z
    .strictObject({ tabLimit: u64Wire, cycleBudget: u64Wire.optional() })
    .transform((p): VoucherPolicy => (p.cycleBudget === undefined ? { tabLimit: p.tabLimit } : { tabLimit: p.tabLimit, cycleBudget: p.cycleBudget })),
  toWire: (p) =>
    p.cycleBudget === undefined
      ? { tabLimit: p.tabLimit.toString() }
      : { tabLimit: p.tabLimit.toString(), cycleBudget: p.cycleBudget.toString() },
};

export const statusRequestWire = wireCodec<TabStatusRequestV1>({
  genesis: 'bytes32',
  bureau: 'contract',
  tabId: 'u64',
  issuedAt: 'u64',
});

export const drpRequestWire = wireCodec<DrpRequestV1>({
  genesis: 'bytes32',
  bureau: 'contract',
  sellerToken: 'u64',
  bodyHash: 'bytes32',
  nonce: 'bytes16',
  issuedAt: 'u64',
});

export const limitWire = wireCodec<LimitV1>({
  genesis: 'bytes32',
  bureau: 'contract',
  tabId: 'u64',
  newLimit: 'u64',
  nonce: 'u64',
  expiry: 'u64',
});

/**
 * `signAAuthRequest`'s request: strings as they are, the body digest as 32 bytes of hex, `created`
 * as a number. keyd's own checks (codec `checkAAuthRequestParts`) decide what is well formed.
 */
export const aauthRequestWire: WireCodec<AAuthSigningRequest> = {
  schema: z.strictObject({
    method: z.string().max(16),
    authority: z.string().max(260),
    path: z.string().max(4096),
    query: z.string().max(4096).nullable(),
    contentType: z.string().max(256).nullable(),
    contentDigest: bytesWire(32).nullable(),
    token: z.string().max(8192).nullable(),
    created: z.number().int().min(0).max(2 ** 40),
  }),
  toWire: (r) => ({
    method: r.method,
    authority: r.authority,
    path: r.path,
    query: r.query,
    contentType: r.contentType,
    contentDigest: r.contentDigest === null ? null : toHex(r.contentDigest),
    token: r.token,
    created: r.created,
  }),
};
