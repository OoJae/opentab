/**
 * The DRP-1 pack: a JSON document (RFC 8785 canonical bytes) built only from public chain data,
 * plus an `integrity` block whose root commits to every other value through keyed (HMAC) leaves.
 *
 * Amounts, ids and counters are decimal strings; accounts are base58check; bytes are lowercase
 * hex; times are ISO-8601 UTC. The schemas are strict: unknown fields are refused.
 */
import { z } from 'zod';
import { DRP_FORMAT } from './constants.js';
import { hash32Hex, u64String } from './case.js';

const account = z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{50}$/, 'expected a base58check account address');
const iso = z.iso.datetime();
const hex = (max: number) => z.string().max(max).regex(/^(?:[0-9a-f]{2})*$/, 'expected lowercase hex');
const smallInt = z.number().int().min(0).max(0xffff_ffff);
const yearMonth = z.string().regex(/^[0-9]{4}(0[1-9]|1[0-2])$/, 'expected YYYYMM');
const standingKey = z.string().regex(/^(account:[1-9A-HJ-NP-Za-km-z]{50}|subject:[0-9a-f]{64})$/, 'expected account:<address> or subject:<hex>');

export const ReportEntrySchema = z.strictObject({
  txHash: hash32Hex,
  blockHash: hash32Hex,
  blockHeight: u64String,
  at: iso,
  /** `DefaultReported.evidence_hash`: H(the buyer's own signed vouchers). */
  evidenceHash: hash32Hex,
});

export const DefaultEntrySchema = z.strictObject({
  tabId: u64String,
  lineId: u64String,
  buyerToken: u64String,
  /** The line's owner snapshot. */
  owner: account,
  standingKey,
  tier: z.number().int().min(0).max(255),
  /**
   * The line was opened with the flagged CI attestor (`lineOf(..).ci`): a CI exercise between test
   * identities, excluded from metrics, not a customer's line.
   */
  ci: z.boolean(),
  status: z.enum(['Active', 'Defaulted', 'Closed']),
  limit: u64String,
  settledTotal: u64String,
  reportedTotal: u64String,
  /**
   * `max(0, reportedTotal - settledTotal)` while the tab is Defaulted; 0 once the default no longer
   * stands (resolved by the admin after review, or the tab closed), whatever is left unsettled.
   */
  unpaid: u64String,
  openedAt: iso,
  cycleMs: u64String,
  graceMs: u64String,
  agreementHash: hash32Hex,
  termsHash: hash32Hex,
  reports: z.array(ReportEntrySchema).min(1).max(32),
});

export const ArShareSchema = z.strictObject({ arIdentity: smallInt, encIdCredPubShare: hex(1024) });

export const CredentialSchema = z.strictObject({
  index: smallInt,
  type: z.enum(['initial', 'normal']),
  credId: z.string().regex(/^[0-9a-f]{96}$/, 'expected 48 bytes of hex'),
  ipIdentity: smallInt,
  policy: z.strictObject({ createdAt: yearMonth, validTo: yearMonth }),
  revocationThreshold: smallInt.nullable(),
  arData: z.array(ArShareSchema).max(64),
});

export const SubjectSchema = z.strictObject({
  owner: account,
  accountIndex: u64String,
  isInitialAccount: z.boolean(),
  credentials: z.array(CredentialSchema).min(1).max(256),
  lines: z.array(u64String).min(1).max(64),
  agents: z
    .array(z.strictObject({ token: u64String, status: z.enum(['Active', 'Revoked']).nullable(), currentOwner: account.nullable() }))
    .min(1)
    .max(64),
});

export const PatternSchema = z.strictObject({
  defaultedTabs: smallInt,
  ownerAccounts: smallInt,
  standingKeys: smallInt,
  /** Standing keys that appear under more than one owner account. */
  sharedStandingKeys: z.array(standingKey).max(64),
  identityProviders: z.array(smallInt).max(64),
  unpaidMicroCcd: u64String,
  firstReportAt: iso,
  lastReportAt: iso,
});

export const CHECKLIST_STATUSES = ['met', 'not_met', 'claimant_to_confirm'] as const;
export const ChecklistItemSchema = z.strictObject({
  id: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
  requirement: z.string().min(1).max(500),
  status: z.enum(CHECKLIST_STATUSES),
  /** Required items must be `met` for `readyForAuthority`. */
  required: z.boolean(),
  detail: z.string().max(500),
});

/** Everything in a pack except `integrity`: the values the root commits to. */
export const PackBodySchema = z.strictObject({
  format: z.literal(DRP_FORMAT),
  purpose: z.string().min(1).max(2000),
  network: z.string().regex(/^ccd:[0-9a-f]{32}$/),
  bureau: z.string().regex(/^<(0|[1-9][0-9]*),(0|[1-9][0-9]*)>$/),
  builtAt: iso,
  caseHash: hash32Hex,
  claimant: z.strictObject({ sellerToken: u64String, owner: account, wallet: account, sessionKey: hash32Hex }),
  defaults: z.array(DefaultEntrySchema).min(1).max(32),
  subjects: z.array(SubjectSchema).min(1).max(32),
  pattern: PatternSchema,
  legalBasis: z.array(ChecklistItemSchema).min(1).max(32),
  readyForAuthority: z.boolean(),
});

export const IntegritySchema = z.strictObject({
  scheme: z.literal('HMAC-SHA256 leaves, SHA-256 Merkle root'),
  leafCount: z.number().int().min(1).max(1_000_000),
  root: hash32Hex,
  anchor: z.strictObject({
    /** `"OTDRP1" ‖ root`, hex: the RegisterData payload. */
    payload: z.string().regex(/^[0-9a-f]{76}$/),
    /** The anchoring transaction, once sent. Not covered by the root. */
    txHash: hash32Hex.nullable(),
  }),
});

export const DrpPackSchema = PackBodySchema.extend({ integrity: IntegritySchema }).strict();

export type ReportEntry = z.infer<typeof ReportEntrySchema>;
export type DefaultEntry = z.infer<typeof DefaultEntrySchema>;
export type CredentialEntry = z.infer<typeof CredentialSchema>;
export type Subject = z.infer<typeof SubjectSchema>;
export type Pattern = z.infer<typeof PatternSchema>;
export type ChecklistItem = z.infer<typeof ChecklistItemSchema>;
export type ChecklistStatus = ChecklistItem['status'];
export type PackBody = z.infer<typeof PackBodySchema>;
export type Integrity = z.infer<typeof IntegritySchema>;
export type DrpPack = z.infer<typeof DrpPackSchema>;
