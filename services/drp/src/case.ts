/**
 * The claimant's case: which seller files it and which `DefaultReported` transactions it rests on.
 * Everything else in a pack is read from the chain, never taken from the claimant.
 *
 * ```json
 * { "format": "DRP-1/case", "claimantSellerToken": "12",
 *   "defaults": [{ "tabId": "7", "reportTx": "<64 hex>" }] }
 * ```
 */
import { jcs, sha256, toHex } from '@opentab/codec';
import { z } from 'zod';
import { DRP_CASE_FORMAT, MAX_CASE_BYTES, MAX_CASE_REPORTS } from './constants.js';
import { DrpError } from './errors.js';

const U64_MAX = (1n << 64n) - 1n;

/** A u64 as a decimal string without leading zeros. */
export const u64String = z
  .string()
  .max(20)
  .regex(/^(0|[1-9][0-9]*)$/, 'expected a u64 decimal string')
  .refine((s) => BigInt(s) <= U64_MAX, 'out of u64 range');

/** A 32-byte hash as lowercase hex. */
export const hash32Hex = z.string().regex(/^[0-9a-f]{64}$/, 'expected 32 bytes of lowercase hex');

export const CaseSchema = z.strictObject({
  format: z.literal(DRP_CASE_FORMAT),
  claimantSellerToken: u64String,
  defaults: z
    .array(z.strictObject({ tabId: u64String, reportTx: hash32Hex }))
    .min(1)
    .max(MAX_CASE_REPORTS),
});
export type DrpCase = z.infer<typeof CaseSchema>;

/** A parsed case with its reports sorted (by tab id, then transaction) and its hash. */
export interface NormalizedCase {
  readonly claimantSellerToken: bigint;
  readonly defaults: readonly { readonly tabId: bigint; readonly reportTx: string }[];
  /** `H(JCS(normalized case))`, lowercase hex: the same for any ordering of the same reports. */
  readonly caseHash: string;
}

/**
 * Parses an untrusted case (bytes, text or JSON value) and normalizes it. Duplicate reports are
 * refused. Throws {@link DrpError} `invalid_case`.
 */
export function parseCase(input: Uint8Array | string | unknown): NormalizedCase {
  let json: unknown = input;
  if (input instanceof Uint8Array || typeof input === 'string') {
    const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : input;
    if (bytes.length > MAX_CASE_BYTES) throw new DrpError('invalid_case', `a case is at most ${MAX_CASE_BYTES} bytes`);
    try {
      json = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    } catch {
      throw new DrpError('invalid_case', 'the case is not UTF-8 JSON');
    }
  }
  const parsed = CaseSchema.safeParse(json);
  if (!parsed.success) {
    const issues = parsed.error.issues.slice(0, 5).map((i) => `${i.path.map(String).join('.') || '(root)'}: ${i.message}`);
    throw new DrpError('invalid_case', `invalid case: ${issues.join('; ')}`);
  }
  const defaults = parsed.data.defaults
    .map((d) => ({ tabId: BigInt(d.tabId), reportTx: d.reportTx }))
    .sort((a, b) => (a.tabId < b.tabId ? -1 : a.tabId > b.tabId ? 1 : a.reportTx < b.reportTx ? -1 : a.reportTx > b.reportTx ? 1 : 0));
  if (new Set(defaults.map((d) => d.reportTx)).size !== defaults.length) {
    throw new DrpError('invalid_case', 'a report transaction is listed twice');
  }
  const claimantSellerToken = BigInt(parsed.data.claimantSellerToken);
  const canonical = {
    format: DRP_CASE_FORMAT,
    claimantSellerToken: claimantSellerToken.toString(),
    defaults: defaults.map((d) => ({ tabId: d.tabId.toString(), reportTx: d.reportTx })),
  };
  return { claimantSellerToken, defaults, caseHash: toHex(sha256(jcs(canonical))) };
}
