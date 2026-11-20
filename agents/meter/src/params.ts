/**
 * zod schemas for every untrusted input of Meter's routes (path segments and query strings). Each
 * is bounded; anything that does not match is a 400.
 */
import { isAccountAddress } from '@opentab/registry';
import { z } from 'zod';

const U64_RE = /^(0|[1-9][0-9]{0,19})$/;

/** A CIS-8004 token id: a u64 decimal string. */
export const tokenParam = z
  .string()
  .regex(U64_RE, 'expected a u64 decimal string')
  .refine((s) => !U64_RE.test(s) || BigInt(s) < 1n << 64n, 'out of u64 range');

/** A base58check Concordium account address. */
export const accountParam = z.string().max(64).refine(isAccountAddress, 'expected a base58 account address');

/** A CIS-8 namespace, e.g. `ccdtab:session-v1`. */
export const namespaceParam = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9:._-]*$/, 'expected a namespace of [A-Za-z0-9:._-]');

/** Lowercase hex of the external key bytes (1..128 bytes). */
export const keyIdParam = z.string().regex(/^(?:[0-9a-f]{2}){1,128}$/, 'expected lowercase hex of the key bytes');

/** A CIS-8 key type, e.g. `ed25519`. */
export const keyTypeParam = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,31}$/, 'expected a key type such as ed25519');

export const statusParam = z.enum(['Active', 'Revoked']);

/** An opaque pagination cursor from a previous page. */
export const cursorParam = z.string().max(512).regex(/^[A-Za-z0-9._~:=+/-]+$/, 'malformed cursor');

/** Page size; the indexer serves at most 500. */
export const limitParam = z.coerce.number().int().min(1).max(500);

export const agentListQuery = z.strictObject({
  status: statusParam.optional(),
  owner: accountParam.optional(),
  limit: limitParam.optional(),
  cursor: cursorParam.optional(),
});
export type AgentListQuery = z.infer<typeof agentListQuery>;

export const keyListQuery = z.strictObject({
  owner: accountParam.optional(),
  namespace: namespaceParam.optional(),
  status: statusParam.optional(),
  limit: limitParam.optional(),
  cursor: cursorParam.optional(),
});
export type KeyListQuery = z.infer<typeof keyListQuery>;

export const checkQuery = z.strictObject({ token: tokenParam, payTo: accountParam });

/**
 * The body of `POST /v1/ask`: 3..1000 characters. A cheap check before any model call: the question
 * must have at least 3 visible characters (invisible format and control characters do not count)
 * and at least one letter, so `???` or a bare number is refused with a 400 (uncharged).
 */
export const askBody = z.strictObject({
  question: z
    .string()
    .trim()
    .min(3)
    .max(1000)
    .refine((q) => q.replace(/[\p{Cc}\p{Cf}\s]/gu, '').length >= 3, 'expected at least 3 visible characters')
    .refine((q) => /\p{L}/u.test(q), 'expected a question in words'),
});

/** The first issue of a failed parse, for a 400 message. */
export function firstIssue(error: z.ZodError): string {
  const i = error.issues[0];
  return i === undefined ? 'invalid input' : `${i.path.map(String).join('.') || 'input'}: ${i.message}`;
}
