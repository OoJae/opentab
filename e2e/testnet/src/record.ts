/**
 * The CI deployment record, docs/deployments/testnet-ci.json: the CI seller agents, their keys and
 * registrations, and the CI line, as the golden path set them up. Later runs (and CI, which has no
 * owner keys for setup) read it and re-check every entry on chain before reusing it. Public values
 * only: token ids, addresses, public keys, transaction hashes and explorer links.
 */
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

export const CI_RECORD_FORMAT = 'opentab-ci-deployment/v1';

const hex32 = z.string().regex(/^[0-9a-f]{64}$/);
const u64 = z.string().regex(/^(0|[1-9][0-9]{0,19})$/);
const address = z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{50}$/);
const txRef = z.object({ hash: hex32, explorer: z.string().url() }).strict();

export const sellerRecordSchema = z
  .object({
    slug: z.string().max(64),
    name: z.string().max(128),
    tokenId: u64,
    tokenExplorer: z.string().url(),
    owner: address,
    agentWallet: address,
    agentUri: z.string().max(2048),
    sessionKey: z.object({ keyName: z.string().max(64), publicKey: hex32 }).strict(),
    policyHash: hex32,
    priceScheduleHash: hex32,
    transactions: z
      .object({
        register: txRef.nullable(),
        setAgentWallet: txRef.nullable(),
        registerExternalKey: txRef.nullable(),
        registerSeller: txRef.nullable(),
      })
      .strict(),
  })
  .strict();
export type SellerRecord = z.infer<typeof sellerRecordSchema>;

export const lineRecordSchema = z
  .object({
    lineId: u64,
    buyerToken: u64,
    owner: address,
    sessionPublicKey: hex32,
    attestorPublicKey: hex32,
    ci: z.literal(true),
    lineLimit: u64,
    perSellerMax: u64,
    maxCycleMs: u64,
    validUntil: z.string().max(64),
    termsHash: hex32,
    openLine: txRef,
  })
  .strict();
export type LineRecord = z.infer<typeof lineRecordSchema>;

/** A CI buyer agent of the optional legs (registered wallet-first; no role step: its lines are opened by the runner). */
export const buyerRecordSchema = z
  .object({
    slug: z.string().max(64),
    name: z.string().max(128),
    tokenId: u64,
    tokenExplorer: z.string().url(),
    owner: address,
    agentWallet: address,
    agentUri: z.string().max(2048),
    sessionKey: z.object({ keyName: z.string().max(64), publicKey: hex32 }).strict(),
    transactions: z.object({ register: txRef.nullable(), setAgentWallet: txRef.nullable(), registerExternalKey: txRef.nullable() }).strict(),
  })
  .strict();
export type BuyerRecord = z.infer<typeof buyerRecordSchema>;

/** What an extra CI line is for: PROBE2's cap line, or PROBE3's line (CI_OWNER2) for the DRP leg. */
export const EXTRA_LINE_PURPOSES = ['cap-step', 'drp-owner2'] as const;
export type ExtraLinePurpose = (typeof EXTRA_LINE_PURPOSES)[number];

export const extraLineRecordSchema = lineRecordSchema.extend({ purpose: z.enum(EXTRA_LINE_PURPOSES) }).strict();
export type ExtraLineRecord = z.infer<typeof extraLineRecordSchema>;

/**
 * The CI buyer's card (agent 1307), as e2e/testnet/notary-repair.ts repaired it: the committed file
 * the web app serves at `agentUri`, the hash it pins, the repair run, its payment and the
 * setAgentURI that pinned it (null until the card is hosted and pinned).
 */
export const buyerCardRecordSchema = z
  .object({
    tokenId: u64,
    /** Repository-relative, under e2e/testnet/cards. */
    file: z.string().regex(/^e2e\/testnet\/cards\/agent-[0-9]{1,20}-\d{4}-\d{2}-\d{2}-\d{6}Z\.json$/),
    agentUri: z.string().url().max(2048),
    sha256: hex32,
    repairRun: z.string().max(128),
    payment: txRef,
    setAgentUri: txRef.nullable(),
  })
  .strict();
export type BuyerCardRecord = z.infer<typeof buyerCardRecordSchema>;

export const ciRecordSchema = z
  .object({
    format: z.literal(CI_RECORD_FORMAT),
    network: z.literal('testnet'),
    bureau: z.string().regex(/^<\d+,\d+>$/),
    updatedAt: z.string().max(64),
    script: z.string().max(256),
    note: z.string().max(1024),
    sellers: z.array(sellerRecordSchema).max(8),
    line: lineRecordSchema.nullable(),
    /** The optional legs' CI buyer agents (absent until a run with those legs set them up). */
    buyers: z.array(buyerRecordSchema).max(8).optional(),
    /** The optional legs' CI lines. */
    extraLines: z.array(extraLineRecordSchema).max(8).optional(),
    /** The CI buyer's repaired card (absent until notary-repair.ts bought one). */
    buyerCard: buyerCardRecordSchema.optional(),
  })
  .strict();
export type CiRecord = z.infer<typeof ciRecordSchema>;

/** Replaces the records of `updates`' slugs in `existing` and keeps every other one, in their order. */
export function mergeBySlug<T extends { readonly slug: string }>(existing: readonly T[], updates: readonly T[]): T[] {
  const out = existing.map((e) => updates.find((u) => u.slug === e.slug) ?? e);
  for (const u of updates) if (!existing.some((e) => e.slug === u.slug)) out.push(u);
  return out;
}

/** Replaces the extra line of `update.purpose` and keeps the others. */
export function mergeExtraLine(existing: readonly ExtraLineRecord[], update: ExtraLineRecord): ExtraLineRecord[] {
  return [...existing.filter((l) => l.purpose !== update.purpose), update];
}

export const CI_RECORD_NOTE =
  'CI ONLY. Agents registered under https://ci.opentab.invalid/... and lines attested by the flagged CI attestor ' +
  '(ci_attestors), so the lines are ci = true on chain and excluded from metrics. buyers and extraLines serve the ' +
  "golden path's optional legs. The public agents are registered separately.";

/** Reads the record; null when the file does not exist. */
export async function readCiRecord(file: string): Promise<CiRecord | null> {
  let text: string;
  try {
    text = await fsp.readFile(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
  const parsed = ciRecordSchema.safeParse(JSON.parse(text));
  if (!parsed.success) throw new Error(`${file} is not a valid ${CI_RECORD_FORMAT} record: ${parsed.error.issues[0]?.path.join('.') ?? ''} ${parsed.error.issues[0]?.message ?? ''}`);
  return parsed.data;
}

/** Writes the record (validated) atomically. */
export async function writeCiRecord(file: string, record: CiRecord): Promise<void> {
  const body = `${JSON.stringify(ciRecordSchema.parse(record), null, 2)}\n`;
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.tmp`);
  await fsp.writeFile(tmp, body, 'utf8');
  await fsp.rename(tmp, file);
}

/** An empty record for `bureau`. */
export function emptyCiRecord(bureau: string, script: string): CiRecord {
  return { format: CI_RECORD_FORMAT, network: 'testnet', bureau, updatedAt: new Date().toISOString(), script, note: CI_RECORD_NOTE, sellers: [], line: null };
}
