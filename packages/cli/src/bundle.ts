/**
 * The evidence bundle (`opentab-evidence/v1`) and the receipt log (`opentab-receipts/v1`): the JSON
 * an end-to-end run publishes so anyone can re-check it with `opentab verify demo` and
 * `opentab verify receipts`. Documented in docs/verify-kit.md. Both are parsed strictly with size
 * limits. The transactions, lines, tabs, settlements and receipts they name, and each entry's
 * `expect`, are re-derived from public chain data and the signed bytes. The free text is not: the
 * run's label and `generatedAt`, and each transaction's label, are the record's own words, which the
 * report shows as claims (`(claimed: …)`).
 */
import { decodeExternalKeyId, type ExternalKeyId, fromHex, sessionKeyScheme, TESTNET_GENESIS_HEX, toHex } from '@opentab/codec';
import { z } from 'zod';
import { CliError } from './errors.js';
import { UNPRINTABLE } from './report.js';

/** The control and bidirectional characters a bundle's free text may not hold (a producer replaces them). */
export { UNPRINTABLE };

/** Largest bundle or receipt log accepted, bytes. */
export const MAX_BUNDLE_BYTES = 16 * 1024 * 1024;

const hex32 = z.string().regex(/^[0-9a-f]{64}$/, '32 bytes of lowercase hex');
const hex64 = z.string().regex(/^[0-9a-f]{128}$/, '64 bytes of lowercase hex');
const hexBytes = (max: number) => z.string().regex(/^([0-9a-f]{2})*$/, 'lowercase hex').max(max * 2);
const u64 = z.string().regex(/^(0|[1-9][0-9]{0,19})$/, 'a u64 decimal string').refine((s) => BigInt(s) < 1n << 64n, 'u64 out of range');
const contract = z.string().regex(/^<?\d{1,20},\d{1,20}>?$/, '`<index,subindex>`');
const address = z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{50}$/, 'a base58 account address');
const UNPRINTABLE_CHAR = new RegExp(UNPRINTABLE.source, 'u');
/**
 * Free text (labels, the run's id and record, a request's method and path): no control or
 * bidirectional character, which a terminal would act on (move the cursor, recolour, reorder) and so
 * could make a failing record display as passing. The report escapes them too (report.ts).
 */
const text = (min: number, max: number) =>
  z
    .string()
    .min(min)
    .max(max)
    .refine((s) => !UNPRINTABLE_CHAR.test(s), 'no control or bidirectional characters');

/** What a transaction in a bundle is supposed to be; the verifier checks the entrypoint or type. */
export const TX_KINDS = [
  'deployModule',
  'initContract',
  'registerAgent',
  'setAgentWallet',
  'setAgentURI',
  'registerExternalKey',
  'registerSeller',
  'openLine',
  'openTab',
  'settleTab',
  'reportDefault',
  'closeTab',
  'closeLine',
  'raiseLimit',
  'pruneExpired',
  'clearFlag',
  'resolveDefault',
  'anchorVRA',
  'anchorVAA',
  'anchorDRP',
  'exactPayment',
  'other',
] as const;
export type TxKind = (typeof TX_KINDS)[number];

/** One metered call: the signed voucher and the seller's signed receipt, with optional raw HTTP data. */
export const receiptCallSchema = z
  .object({
    /** VoucherV1 signed bytes (tag ‖ body), hex. */
    voucher: hexBytes(512),
    voucherSig: hex64,
    /** ReceiptV1 signed bytes (tag ‖ body), hex. */
    receipt: hexBytes(512),
    receiptSig: hex64,
    /** The request, to recompute `request_hash`. */
    request: z
      .object({ method: text(1, 16), pathAndQuery: text(1, 4096), bodyHex: hexBytes(1 << 20) })
      .strict()
      .optional(),
    /** SHA-256 of the response body, to compare with `response_hash`. */
    responseSha256: hex32.optional(),
  })
  .strict();
export type ReceiptCall = z.infer<typeof receiptCallSchema>;

export const RECEIPT_LOG_FORMAT = 'opentab-receipts/v1';

/**
 * The buyer key id a receipt log names (`buyerKeyId`), or null when it names none or it does not
 * decode. Its scheme is how the log's voucher signatures verify (spec §2.0).
 */
function logKeyId(hex: string | undefined): ExternalKeyId | null {
  if (hex === undefined) return null;
  try {
    return decodeExternalKeyId(fromHex(hex));
  } catch {
    return null;
  }
}

/** Every voucher and receipt of one tab, as one side kept them. */
export const receiptLogSchema = z
  .object({
    format: z.literal(RECEIPT_LOG_FORMAT),
    genesis: hex32,
    bureau: contract,
    tabId: u64,
    /**
     * The line's session public key (vouchers): 32 bytes for an ed25519 key, 33 (compressed
     * secp256k1) for an EVM key (spec §1.2), which then also needs `buyerKeyId`.
     */
    buyerKey: z.string().regex(/^(?:[0-9a-f]{64}|0[23][0-9a-f]{64})$/, '32 bytes (ed25519) or 33 bytes starting 02 or 03 (compressed secp256k1) of lowercase hex'),
    /**
     * The line's whole session key id, as lowercase hex of `serialize(ExternalKeyId)` (the form of
     * the handshake's `iss.sessionKeyId`): required for an EVM key, optional for an ed25519 one. It
     * must be a buyer session key of spec §1.2 whose public key is `buyerKey`.
     */
    buyerKeyId: hexBytes(256).optional(),
    /** The seller's session public key (receipts). */
    sellerKey: hex32,
    calls: z.array(receiptCallSchema).max(100_000),
  })
  .strict()
  .superRefine((log, ctx) => {
    if (log.buyerKeyId === undefined) {
      if (log.buyerKey.length !== 64) ctx.addIssue({ code: 'custom', path: ['buyerKeyId'], message: 'an EVM buyer key needs its whole key id' });
      return;
    }
    const id = logKeyId(log.buyerKeyId);
    if (id === null) ctx.addIssue({ code: 'custom', path: ['buyerKeyId'], message: 'not a serialized ExternalKeyId' });
    else if (sessionKeyScheme(id) === null) ctx.addIssue({ code: 'custom', path: ['buyerKeyId'], message: `not a buyer session key (${id.namespace} / ${id.keyType})` });
    else if (toHex(id.publicKey) !== log.buyerKey) ctx.addIssue({ code: 'custom', path: ['buyerKeyId'], message: 'names another public key than buyerKey' });
  });
export type ReceiptLog = z.infer<typeof receiptLogSchema>;

export const bundleTxSchema = z
  .object({
    hash: hex32,
    kind: z.enum(TX_KINDS),
    /** What the record says the transaction is: shown as a claim, `(claimed: …)`, never checked. */
    label: text(0, 256).optional(),
    expect: z
      .object({
        sender: address.optional(),
        tabId: u64.optional(),
        lineId: u64.optional(),
        amountMicroCcd: u64.optional(),
        /**
         * The transaction must have failed on chain: rejected by this kind's tab_bureau entrypoint
         * with this reject code (spec §3.11, e.g. -7316 `Flagged`).
         */
        rejectCode: z.number().int().min(-(2 ** 31)).max(2 ** 31 - 1).optional(),
        /** settleTab: whether it logged `CapStepped` (a ladder step) for the tab's line. */
        capStepped: z.boolean().optional(),
        /** anchorDRP: the DRP-1 pack root the RegisterData anchors (`"OTDRP1" ‖ root`). */
        drpRoot: hex32.optional(),
        /**
         * exactPayment: the CCD transfer pays the registry agentWallet of this CIS-8004 agent (token
         * id) as it was at the block before the payment (a paid Notary repair pays Notary's).
         */
        payeeAgent: u64.optional(),
        /** setAgentURI: the agent (token id) whose URI and metadata hash `URIUpdated` must name. */
        agentToken: u64.optional(),
        /** setAgentURI: the agent_uri `URIUpdated` must name. */
        agentUri: text(1, 2048).optional(),
        /** setAgentURI: the metadata hash (SHA-256 of the card) `URIUpdated` must name. */
        metadataHash: hex32.optional(),
        /**
         * setAgentURI: whether the badge it pinned recomputes valid: the card served at the URI
         * hashes to the pinned hash, its badge block passes for the agent at that block, and its
         * agentWallet is the registry's.
         */
        badgeValid: z.boolean().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
export type BundleTx = z.infer<typeof bundleTxSchema>;

export const EVIDENCE_FORMAT = 'opentab-evidence/v1';

export const evidenceBundleSchema = z
  .object({
    format: z.literal(EVIDENCE_FORMAT),
    network: z.literal('testnet'),
    genesis: hex32,
    bureau: contract,
    generatedAt: text(0, 64),
    run: z
      .object({
        id: text(1, 128),
        label: text(0, 256).optional(),
        ci: z.boolean().optional(),
        /**
         * Set on a record of a run that stopped before it finished: it lists every transaction that
         * went out until then, for the record. `opentab verify demo` checks each of them and then
         * refuses the record as a whole.
         */
        partial: z.object({ stoppedIn: text(1, 64), reason: text(1, 256) }).strict().optional(),
      })
      .strict(),
    transactions: z.array(bundleTxSchema).max(5000),
    lines: z.array(z.object({ lineId: u64, openTx: hex32 }).strict()).max(256),
    tabs: z.array(z.object({ tabId: u64, openTx: hex32, settlements: z.array(hex32).max(1024) }).strict()).max(1024),
    receipts: z.array(receiptLogSchema).max(256),
  })
  .strict();
export type EvidenceBundle = z.infer<typeof evidenceBundleSchema>;

function parseWith<T>(schema: z.ZodType<T>, bytes: Uint8Array, what: string): T {
  if (bytes.length > MAX_BUNDLE_BYTES) throw new CliError('bad_bundle', `${what} is larger than ${MAX_BUNDLE_BYTES} bytes`);
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new CliError('bad_bundle', `${what} is not UTF-8 JSON`);
  }
  const r = schema.safeParse(json);
  if (!r.success) {
    const issue = r.error.issues[0];
    throw new CliError('bad_bundle', `${what}: ${issue?.path.join('.') ?? ''} ${issue?.message ?? ''}`.trim());
  }
  return r.data;
}

/** Parses an evidence bundle strictly; refuses any other network. */
export function parseEvidenceBundle(bytes: Uint8Array): EvidenceBundle {
  const b = parseWith(evidenceBundleSchema, bytes, 'evidence bundle');
  if (b.genesis !== TESTNET_GENESIS_HEX) throw new CliError('wrong_network', 'the bundle is not for testnet');
  return b;
}

/** Parses a receipt log strictly. */
export function parseReceiptLog(bytes: Uint8Array): ReceiptLog {
  return parseWith(receiptLogSchema, bytes, 'receipt log');
}
