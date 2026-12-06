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
  evmAddress,
  type ExternalKeyId,
  formatContractAddress,
  fromHex,
  isEip155Namespace,
  isSecp256k1PublicKey,
  KEY_TYPE_ED25519,
  KEY_TYPE_SECP256K1_COMPRESSED,
  type LineTermsV1,
  SESSION_KEY_NAMESPACE,
  type SessionKeyScheme,
  sessionKeyHash,
  secp256k1KeyId,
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
  /**
   * The buyer session key (spec §1.2): a 32-byte ed25519 public key (CIS-8 namespace
   * `ccdtab:session-v1`), or a 33-byte compressed secp256k1 public key, an EVM key bound under
   * `sessionKeyNamespace`.
   */
  sessionKey: z.union([hexBytes(32), hexBytes(33)]),
  /** `eip155:<chain id>` for an EVM key; absent (or `ccdtab:session-v1`) for an ed25519 key. */
  sessionKeyNamespace: z.string().max(64).optional(),
  lineLimit: u64String,
  perSellerMax: u64String,
  maxCycleMs: u64String,
  validUntil: u64String,
  credentialType: z.enum(['individual', 'company']).optional(),
  tier: tier.optional(),
});
export type LineProposal = z.infer<typeof lineProposalSchema>;

/**
 * Problems with a buyer session key given as its public key and CIS-8 namespace, in plain words;
 * empty when it is one of the two forms of spec §1.2: 32 bytes of ed25519 under `ccdtab:session-v1`
 * (the namespace may be left out), or 33 bytes of compressed secp256k1 (an EVM key, starting 02 or
 * 03, a point of the curve) under `eip155:<chain id>`.
 */
export function sessionKeyProblems(publicKey: Uint8Array, namespace: string | undefined): string[] {
  const ns = namespace ?? SESSION_KEY_NAMESPACE;
  const evmNamespace = ns.startsWith('eip155:');
  if (ns !== SESSION_KEY_NAMESPACE && !evmNamespace) {
    return [`The session key namespace must be ${SESSION_KEY_NAMESPACE} (an ed25519 key) or eip155:<chain id> (an EVM key), not ${JSON.stringify(ns.slice(0, 64))}.`];
  }
  if (publicKey.length === 32) {
    return evmNamespace ? [`A 32-byte ed25519 session key is bound under ${SESSION_KEY_NAMESPACE}, not under an eip155 namespace.`] : [];
  }
  if (publicKey.length !== 33) return ['The session key must be a 32-byte ed25519 public key or a 33-byte compressed secp256k1 (EVM) public key.'];
  if (!evmNamespace) return ['A 33-byte EVM (secp256k1) session key needs its eip155:<chain id> namespace.'];
  const problems: string[] = [];
  if (!isEip155Namespace(ns)) problems.push('The EVM key namespace must be eip155: followed by a chain id of 1 to 32 digits with no leading zero.');
  if (publicKey[0] !== 0x02 && publicKey[0] !== 0x03) problems.push('A 33-byte EVM session key must start with 02 or 03 (the compressed secp256k1 form).');
  else if (!isSecp256k1PublicKey(publicKey)) problems.push('The 33-byte session key is not a point of the secp256k1 curve.');
  return problems;
}

/** Decodes a `#p=` fragment value. Throws PayloadError when it is not a valid LineProposalV1. */
export function decodeLineProposal(fragmentValue: string): LineProposal {
  const parsed = lineProposalSchema.safeParse(decodeJsonBase64url(fragmentValue));
  if (!parsed.success) throw new PayloadError('the line proposal does not match LineProposalV1');
  const problem = proposalKeyProblem(parsed.data);
  if (problem !== null) throw new PayloadError(`the line proposal's session key is not usable: ${problem}`);
  return parsed.data;
}

/** The first problem with a proposal's session key and namespace, or null. */
export function proposalKeyProblem(proposal: Pick<LineProposal, 'sessionKey' | 'sessionKeyNamespace'>): string | null {
  return sessionKeyProblems(fromHex(proposal.sessionKey), proposal.sessionKeyNamespace)[0] ?? null;
}

/**
 * The form's value for a CIS-8 key, `<namespace>/<public key hex>` (a CIS-8 namespace has no `/`),
 * and back. {@link parseKeyChoice} returns null for anything else.
 */
export const keyChoice = (namespace: string, publicKeyHex: string): string => `${namespace}/${publicKeyHex}`;
export function parseKeyChoice(value: string): { readonly namespace: string; readonly publicKey: Uint8Array } | null {
  const m = /^([^/]{1,64})\/((?:[0-9a-f]{2}){32,33})$/.exec(value);
  if (m === null || m[1] === undefined || m[2] === undefined) return null;
  const publicKey = fromHex(m[2]);
  return sessionKeyProblems(publicKey, m[1]).length === 0 ? { namespace: m[1], publicKey } : null;
}

/** A CIS-8 key as the indexer lists it: namespace, key type and the hex of the public key. */
export interface ListedKey {
  readonly namespace: string;
  readonly keyType: string;
  readonly keyId: string;
}

/**
 * A listed CIS-8 key as the form's session key choice when it is a buyer session key of either
 * form (an ed25519 key under `ccdtab:session-v1`, an EVM key of type `secp256k1-compressed` under
 * `eip155:<chain id>`) with no {@link sessionKeyProblems}; null for any other key.
 */
export function listedSessionKey(k: ListedKey): { readonly namespace: string; readonly publicKey: Uint8Array } | null {
  const choice = parseKeyChoice(keyChoice(k.namespace, k.keyId));
  if (choice === null) return null;
  const keyType = choice.publicKey.length === 33 ? KEY_TYPE_SECP256K1_COMPRESSED : KEY_TYPE_ED25519;
  return k.keyType === keyType ? choice : null;
}

/** Whether a listed CIS-8 key is exactly `id`: the same namespace, key type and public key. */
export const listedKeyIs = (k: ListedKey, id: ExternalKeyId): boolean =>
  k.namespace === id.namespace && k.keyType === id.keyType && k.keyId === toHex(id.publicKey);

/** Everything a LineTermsV1 is built from. */
export interface TermsInput {
  readonly bureauIndex: bigint;
  readonly buyerToken: bigint;
  /** Owner account (base58), the connected wallet account. */
  readonly owner: string;
  /** The session key: a 32-byte ed25519 public key, or a 33-byte compressed secp256k1 (EVM) one. */
  readonly sessionKey: Uint8Array;
  /** Its CIS-8 namespace: `eip155:<chain id>` for an EVM key; absent means `ccdtab:session-v1`. */
  readonly sessionKeyNamespace?: string | undefined;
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
  problems.push(...sessionKeyProblems(input.sessionKey, input.sessionKeyNamespace));
  return problems;
}

/**
 * The session key's CIS-8 ExternalKeyId: `ccdtab:session-v1` / `ed25519` for a 32-byte key,
 * `eip155:<chain id>` / `secp256k1-compressed` for a 33-byte one. Check the key with
 * {@link sessionKeyProblems} first: this throws for a key that has any.
 */
export function sessionKeyId(publicKey: Uint8Array, namespace?: string): ExternalKeyId {
  const problem = sessionKeyProblems(publicKey, namespace)[0];
  if (problem !== undefined) throw new PayloadError(problem);
  return publicKey.length === 33 ? secp256k1KeyId(publicKey, namespace) : ed25519KeyId(publicKey);
}

/** What the page says about a session key: its scheme in plain words, and an EVM key's address. */
export interface SessionKeyDescription {
  readonly scheme: SessionKeyScheme;
  /** e.g. "ed25519" or "EVM (secp256k1, signs with EIP-191 personal_sign)". */
  readonly schemeText: string;
  readonly namespace: string;
  readonly publicKeyHex: string;
  /** The EIP-55 address of an EVM key; null for an ed25519 key. */
  readonly evmAddress: string | null;
}

/** Describes a session key that has no {@link sessionKeyProblems}. */
export function describeSessionKey(publicKey: Uint8Array, namespace?: string): SessionKeyDescription {
  const id = sessionKeyId(publicKey, namespace);
  const evm = publicKey.length === 33;
  return {
    scheme: evm ? 'secp256k1' : 'ed25519',
    schemeText: evm ? 'EVM (secp256k1, signs with EIP-191 personal_sign)' : 'ed25519',
    namespace: id.namespace,
    publicKeyHex: toHex(publicKey),
    evmAddress: evm ? evmAddress(publicKey) : null,
  };
}

/** Builds the exact LineTermsV1 (testnet genesis, the configured bureau). */
export function buildLineTerms(input: TermsInput): LineTermsV1 {
  return {
    genesis: testnetGenesis(),
    bureau: contractAddress(input.bureauIndex, 0n),
    buyerToken: input.buyerToken,
    owner: accountAddressFromBase58(input.owner),
    sessionKeyHash: sessionKeyHash(sessionKeyId(input.sessionKey, input.sessionKeyNamespace)),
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

/** The "Signing key" clause: which key signs for the agent, and in which scheme. */
function signingKeyText(sessionKey: Uint8Array, namespace: string | undefined): string {
  const key = describeSessionKey(sessionKey, namespace);
  if (key.evmAddress === null) {
    return `The agent signs with session key ${ed25519DidKey(sessionKey)} (CIS-8 namespace ccdtab:session-v1). It must stay registered to your account; revoking it stops new credit.`;
  }
  return `The agent signs with an EVM session key, address ${key.evmAddress} (secp256k1 public key ${key.publicKeyHex}, CIS-8 namespace ${key.namespace}): it signs each ccd-tab message with EIP-191 personal_sign. It must stay registered to your account; revoking it stops new credit.`;
}

/** The plain-language reading of the terms, clause by clause. */
export function describeTerms(terms: LineTermsV1, sessionKey: Uint8Array, sessionKeyNamespace?: string): TermsClause[] {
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
    { title: 'Signing key', text: signingKeyText(sessionKey, sessionKeyNamespace) },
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
