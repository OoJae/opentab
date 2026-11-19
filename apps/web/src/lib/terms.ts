/**
 * Line terms: the proposal a CLI or agent hands over, the exact `LineTermsV1` built from it with
 * @opentab/codec, its hash, and the plain-language reading shown to the owner before any prompt.
 */
import {
  accountAddressFromBase58,
  accountAddressToBase58,
  agentCaip19,
  contractAddress,
  ed25519DidKey,
  ed25519KeyId,
  encodeLineTermsV1,
  type ExternalKeyId,
  formatContractAddress,
  type LineTermsV1,
  sessionKeyHash,
  TESTNET_CAIP2,
  TESTNET_CIS8004,
  termsHash,
  testnetGenesis,
  toHex,
} from '@opentab/codec';
import { z } from 'zod';
import { decodeJsonBase64url, PayloadError } from './base64url.js';
import { formatCcd, formatDuration, formatUtc } from './format.js';
import { hexBytes, u64String } from './schemas.js';

/** How long the owner has to open the line once the terms are fixed (`LineTermsV1.expiry`). */
export const TERMS_TTL_MS = 30 * 60_000;

/** Defaults when no proposal is handed over. */
export const DEFAULT_TERMS = Object.freeze({
  lineLimit: 100_000_000n,
  perSellerMax: 25_000_000n,
  maxCycleMs: 86_400_000n,
  validForMs: 30n * 86_400_000n,
});

const tier = z.union([z.literal(0), z.literal(1), z.literal(2)]);

/**
 * `LineProposalV1`: what `opentab line open` (or the buyer agent) hands to `/line/:agent` in the
 * URL fragment `#p=<base64url JSON>`. Amounts are microCCD, times are milliseconds.
 */
export const lineProposalSchema = z.strictObject({
  v: z.literal(1),
  /** ed25519 public key of the buyer session key (CIS-8 namespace `ccdtab:session-v1`). */
  sessionKey: hexBytes(32),
  lineLimit: u64String,
  perSellerMax: u64String,
  maxCycleMs: u64String,
  validUntil: u64String,
  credentialType: z.enum(['individual', 'company']).optional(),
  tier: tier.optional(),
});
export type LineProposal = z.infer<typeof lineProposalSchema>;

/** Decodes a `#p=` fragment value. Throws PayloadError when it is not a valid LineProposalV1. */
export function decodeLineProposal(fragmentValue: string): LineProposal {
  const parsed = lineProposalSchema.safeParse(decodeJsonBase64url(fragmentValue));
  if (!parsed.success) throw new PayloadError('the line proposal does not match LineProposalV1');
  return parsed.data;
}

/** Everything a LineTermsV1 is built from. */
export interface TermsInput {
  readonly bureauIndex: bigint;
  readonly buyerToken: bigint;
  /** Owner account (base58), the connected wallet account. */
  readonly owner: string;
  /** ed25519 public key of the session key. */
  readonly sessionKey: Uint8Array;
  readonly lineLimit: bigint;
  readonly perSellerMax: bigint;
  readonly maxCycleMs: bigint;
  readonly validUntil: bigint;
  readonly nonce: bigint;
  readonly expiry: bigint;
}

/** Problems with the input, in plain words; empty when the terms can be built. */
export function termsProblems(input: TermsInput, nowMs: number): string[] {
  const problems: string[] = [];
  if (input.lineLimit <= 0n) problems.push('The line limit must be more than zero.');
  if (input.perSellerMax <= 0n) problems.push('The per-seller limit must be more than zero.');
  if (input.perSellerMax > input.lineLimit) problems.push('The per-seller limit cannot exceed the line limit.');
  if (input.maxCycleMs < 60_000n) problems.push('The billing cycle must be at least one minute.');
  if (input.expiry <= BigInt(nowMs)) problems.push('These terms have expired; start again.');
  if (input.validUntil <= input.expiry) problems.push('The line must stay valid beyond the time it is opened.');
  if (input.sessionKey.length !== 32) problems.push('The session key must be a 32-byte ed25519 public key.');
  return problems;
}

/** The session key's CIS-8 ExternalKeyId. */
export function sessionKeyId(publicKey: Uint8Array): ExternalKeyId {
  return ed25519KeyId(publicKey);
}

/** Builds the exact LineTermsV1 (testnet genesis, the configured bureau). */
export function buildLineTerms(input: TermsInput): LineTermsV1 {
  return {
    genesis: testnetGenesis(),
    bureau: contractAddress(input.bureauIndex, 0n),
    buyerToken: input.buyerToken,
    owner: accountAddressFromBase58(input.owner),
    sessionKeyHash: sessionKeyHash(sessionKeyId(input.sessionKey)),
    lineLimit: input.lineLimit,
    perSellerMax: input.perSellerMax,
    maxCycleMs: input.maxCycleMs,
    validUntil: input.validUntil,
    nonce: input.nonce,
    expiry: input.expiry,
  };
}

/** `hex(LineTermsV1)`, tag included: what the attestor receives. */
export const termsHex = (terms: LineTermsV1): string => toHex(encodeLineTermsV1(terms));

/** `hex(H(LineTermsV1))`: the proof's ContextString. */
export const termsHashHex = (terms: LineTermsV1): string => toHex(termsHash(terms));

/** The CAIP-19 id of the buyer agent token: the proof's ResourceID. */
export const buyerResourceId = (buyerToken: bigint): string => agentCaip19(TESTNET_CAIP2, TESTNET_CIS8004, buyerToken);

export interface TermsClause {
  readonly title: string;
  readonly text: string;
}

/** The plain-language reading of the terms, clause by clause. */
export function describeTerms(terms: LineTermsV1, sessionKey: Uint8Array): TermsClause[] {
  const owner = accountAddressToBase58(terms.owner);
  return [
    {
      title: 'Who',
      text: `You, account ${owner}, let agent #${terms.buyerToken} open tabs with sellers that use OpenTab. The agent pays per call with signed vouchers and settles each tab once per billing cycle.`,
    },
    { title: 'Line limit', text: `The limits of all open tabs on this line add up to at most ${formatCcd(terms.lineLimit)}.` },
    { title: 'Per seller', text: `No single tab gets a limit above ${formatCcd(terms.perSellerMax)}. Each seller sets its own limit up to this, and nobody guarantees the seller payment.` },
    {
      title: 'Billing cycle',
      text: `A tab's billing cycle lasts at most ${formatDuration(terms.maxCycleMs)}. Each cycle settles in one transaction that forwards exactly the CCD due to the seller's wallet; the bureau holds nothing between transactions.`,
    },
    {
      title: 'Signing key',
      text: `The agent signs with session key ${ed25519DidKey(sessionKey)} (CIS-8 namespace ccdtab:session-v1). It must stay registered to your account; revoking it stops new credit.`,
    },
    { title: 'Valid until', text: `${formatUtc(terms.validUntil)}. You can close the line earlier.` },
    {
      title: 'If a tab goes unpaid',
      text: 'The seller can prove the default on-chain from the agent’s own signed vouchers. Every seller that reads the bureau then refuses new credit for your account (and, on T1/T2, your verified subject) until it is paid. Chain history is permanent; flags stop affecting decisions after their time limit.',
    },
    {
      title: 'What you provide',
      text: 'An eligibility proof from your wallet, bound to these terms by their hash, and your signature on the transaction that opens the line. Your verified ID opens the tab; testnet identities are test-grade.',
    },
    { title: 'Deadline', text: `Open the line before ${formatUtc(terms.expiry)}, or these terms lapse and you start again.` },
    { title: 'Network', text: `Concordium testnet, bureau ${formatContractAddress(terms.bureau)}, nonce ${terms.nonce}.` },
  ];
}
