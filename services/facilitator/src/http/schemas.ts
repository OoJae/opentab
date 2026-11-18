/**
 * Strict request schemas for every route. Unknown fields are rejected, strings are bounded, and
 * numbers that are u64 on chain travel as decimal strings.
 */
import { isAccountAddress } from '@opentab/codec';
import { z } from 'zod';
import { MAX_TRANSACTION_BYTES } from '../tx/wire.js';

/** Most parameter bytes a /sponsor/build or /relay call may carry. */
export const MAX_PARAMETER_BYTES = 4096;

const U64_LIMIT = 1n << 64n;
export const u64String = z
  .string()
  .regex(/^(0|[1-9]\d{0,19})$/, 'must be a u64 decimal string')
  .transform(BigInt)
  .refine((v) => v < U64_LIMIT, 'out of u64 range');

const lowerHex = (maxBytes: number) =>
  z
    .string()
    .max(maxBytes * 2)
    .regex(/^(?:[0-9a-f]{2})*$/, 'must be lowercase hex with an even length');

const accountAddress = z.string().max(64).refine(isAccountAddress, 'must be a base58check account address');

export const redeemSchema = z
  .object({ tabId: u64String, transaction: lowerHex(MAX_TRANSACTION_BYTES).min(2) })
  .strict();

export const sponsorSubmitSchema = z.object({ transaction: lowerHex(MAX_TRANSACTION_BYTES).min(2) }).strict();

export const sponsorBuildSchema = z
  .object({
    sender: accountAddress,
    contract: z.object({ index: u64String, subindex: u64String }).strict(),
    entrypoint: z.string().min(1).max(100).regex(/^[A-Za-z0-9_]+$/),
    parameter: lowerHex(MAX_PARAMETER_BYTES),
  })
  .strict();

export const relaySchema = z
  .object({
    entrypoint: z.string().min(1).max(100).regex(/^[A-Za-z0-9_]+$/),
    parameter: lowerHex(MAX_PARAMETER_BYTES),
  })
  .strict();

export const paidCallsSchema = z
  .object({ txHash: z.string().regex(/^[0-9a-f]{64}$/), calls: u64String.refine((v) => v > 0n && v <= 1_000_000n) })
  .strict();

const shortString = z.string().max(256);

const requirementsSchema = z
  .object({
    scheme: z.string().min(1).max(32),
    network: z.string().min(3).max(64),
    asset: z.string().max(128),
    amount: z.string().regex(/^\d{1,30}$/),
    payTo: z.string().min(1).max(128),
    maxTimeoutSeconds: z.number().int().positive().max(3600),
    extra: z.record(z.string().max(64), z.unknown()),
  })
  .strict();

const resourceSchema = z
  .object({
    url: z.string().max(2048),
    description: shortString.optional(),
    mimeType: shortString.optional(),
    serviceName: shortString.optional(),
    tags: z.array(shortString).max(32).optional(),
    iconUrl: z.string().max(2048).optional(),
  })
  .strict();

const paymentPayloadSchema = z
  .object({
    x402Version: z.literal(2),
    resource: resourceSchema.optional(),
    accepted: requirementsSchema,
    payload: z.record(z.string().max(64), z.unknown()),
    extensions: z.record(z.string().max(64), z.unknown()).optional(),
  })
  .strict();

/** x402 facilitator /verify and /settle request (`VerifyRequest` / `SettleRequest`, version 2). */
export const x402RequestSchema = z
  .object({ x402Version: z.literal(2), paymentPayload: paymentPayloadSchema, paymentRequirements: requirementsSchema })
  .strict();

/** Turns zod issues into one short message. */
export function issuesMessage(error: z.ZodError): string {
  return error.issues
    .slice(0, 5)
    .map((i) => `${i.path.join('.') || '(body)'}: ${i.message}`)
    .join('; ');
}
