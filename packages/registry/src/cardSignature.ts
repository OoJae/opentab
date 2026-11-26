/**
 * Agent card signatures (spec/ccd-tab-v1.md §2.12, spec/cis8-namespace-ccdtab.md §9): verifies the
 * A2A `signatures` of a card. Each entry is a detached JWS (RFC 7515) over the card's A2A v1.0
 * payload (`a2aCardPayload` of @opentab/codec: the A2A members, without `signatures`, as RFC 8785
 * JSON), signed with ed25519 by a key the agent's owner bound in CIS-8, which the `kid` names
 * exactly (`urn:ccd-tab:cis8:<chain>:<index>.<subindex>:<hex ExternalKeyId>`).
 *
 * Pure, in two steps, plus their composition:
 * - {@link checkCardSignatures}: every entry parsed and checked cryptographically with the key its
 *   kid names (no reads);
 * - {@link signerBindingProblem}: the CIS-8 displacement check for one entry, given what
 *   `ownerOfKey` answered (spec/cis8-namespace-ccdtab.md §6: Active, the agent's owner, the same key);
 * - {@link verifyCardSignature}: both, reading `ownerOfKey` once per key through the port given.
 *
 * A card is `valid` when one entry passes both steps (A2A §8.4.3: one valid signature suffices;
 * several allow key rotation), `unsigned` when it carries none, and `invalid` otherwise, with a
 * precise problem per entry. The key always comes from CIS-8 through the kid: `jwk`, `jku` and
 * `x5c` are never used. Members outside the A2A v1.0 schema are not signed (`unsignedMembers`);
 * the on-chain `metadata_hash` pins them.
 */
import {
  a2aCardPayload,
  a2aCardProjection,
  ascii,
  ATTESTOR_KEY_NAMESPACE,
  base64urlDecode,
  base64urlEncode,
  bytesEqual,
  type CardKeyRef,
  CodecError,
  contractAddressEqual,
  decodeCardProtected,
  ed25519Verify,
  encodeExternalKeyId,
  type ExternalKeyId as KeyId,
  KEY_TYPE_ED25519,
  MAX_CARD_SIGNATURES,
  parseCardKid,
  type Registration as CodecRegistration,
  SESSION_KEY_NAMESPACE,
} from '@opentab/codec';
import { accountFromBase58 } from './address.js';
import { type Cis8Registration, serializeExternalKeyId } from './cis8.js';
import { CIS8, type ContractAddr, TESTNET_CAIP2 } from './constants.js';

/** Why one signature entry does not stand. */
export type CardSignatureCode =
  /** `signatures` is not a list of `{ protected, signature, header? }` objects, or has too many. */
  | 'signatures_malformed'
  /** The protected header is not base64url JSON, uses `crit`, or overlaps the unprotected header. */
  | 'header_malformed'
  /** `alg` is not `EdDSA` (or its fully specified name `Ed25519`, RFC 9864). */
  | 'alg_unsupported'
  /** `typ` is present and is not `JOSE`. */
  | 'typ_unsupported'
  /** `kid` is missing or is not a `urn:ccd-tab:cis8` key id. */
  | 'kid_malformed'
  /** The kid names another chain or another CIS-8 instance than the verifier's. */
  | 'kid_other_registry'
  /** The kid's key is not an ed25519 key under `ccdtab:session-v1` or `ccdtab:attestor-v1`. */
  | 'key_not_opentab'
  /** The signature is not 64 bytes of base64url. */
  | 'signature_malformed'
  /** The card has no A2A canonical form (a member of the wrong type), so nothing can verify. */
  | 'card_not_a2a'
  /** The signature does not verify over the card's payload with the kid's key. */
  | 'bad_signature'
  /** `ownerOfKey` knows no registration for the key. */
  | 'key_not_registered'
  | 'key_revoked'
  /** The key is bound to another account than the agent's owner. */
  | 'key_other_owner'
  /** The registration holds another form of the key (spec/cis8-namespace-ccdtab.md §5). */
  | 'key_displaced';

export interface CardSignatureProblem {
  /** The entry's position in `signatures` (-1: the list itself). */
  readonly index: number;
  readonly kid: string | null;
  readonly code: CardSignatureCode;
  readonly message: string;
}

/** An entry whose signature verifies with the key its kid names. */
export interface VerifiedCardEntry {
  readonly index: number;
  readonly kid: string;
  readonly ref: CardKeyRef;
}

export type CardSignatureScan =
  | { readonly status: 'unsigned' }
  | {
      readonly status: 'signed';
      /** Entries that verify cryptographically (their CIS-8 binding is not checked yet). */
      readonly verified: readonly VerifiedCardEntry[];
      readonly problems: readonly CardSignatureProblem[];
      /** Members outside the A2A v1.0 schema: not covered by any signature. */
      readonly unsignedMembers: readonly string[];
    };

export type CardSignatureVerdict =
  | { readonly status: 'unsigned' }
  | {
      readonly status: 'valid';
      /** The first entry that verifies and whose key the owner bound. */
      readonly signer: VerifiedCardEntry;
      readonly unsignedMembers: readonly string[];
      /** Problems of the other entries, if any. */
      readonly problems: readonly CardSignatureProblem[];
    }
  | { readonly status: 'invalid'; readonly problems: readonly CardSignatureProblem[] };

export interface CardSignatureOptions {
  /** The chain the kid must name. Default: testnet. */
  readonly chain?: string;
  /** The CIS-8 instance the kid must name. Default: testnet `<12801,0>`. */
  readonly cis8?: ContractAddr;
}

/** What CIS-8 `ownerOfKey` answered, from either package's types. */
export interface SignerRegistration {
  readonly status: 'Active' | 'Revoked';
  /** Base58Check address, or its 32 bytes. */
  readonly owner: string | Uint8Array;
  /** The registration's key id, serialized as `ownerOfKey` takes it. */
  readonly externalKey: Uint8Array;
}

/** @opentab/registry's `ownerOfKey` answer as a {@link SignerRegistration}. */
export function fromCis8Registration(reg: Cis8Registration | null): SignerRegistration | null {
  return reg === null ? null : { status: reg.status, owner: reg.owner, externalKey: serializeExternalKeyId(reg.externalKey) };
}

/** @opentab/codec's `ownerOfKey` answer (the handshake's chain port) as a {@link SignerRegistration}. */
export function fromCodecRegistration(reg: CodecRegistration | null): SignerRegistration | null {
  return reg === null ? null : { status: reg.status, owner: reg.owner, externalKey: encodeExternalKeyId(reg.externalKey) };
}

const OPENTAB_NAMESPACES: ReadonlySet<string> = new Set([SESSION_KEY_NAMESPACE, ATTESTOR_KEY_NAMESPACE]);
const ALGS: ReadonlySet<string> = new Set(['EdDSA', 'Ed25519']);

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

const short = (kid: string): string => (kid.length > 48 ? `${kid.slice(0, 32)}…${kid.slice(-12)}` : kid);

/** One entry, checked with no reads: the header, the kid, and the signature over `payload`. */
function checkEntry(
  entry: unknown,
  index: number,
  payload: Uint8Array,
  opts: Required<CardSignatureOptions>,
): { readonly ok: true; readonly entry: VerifiedCardEntry } | { readonly ok: false; readonly problem: CardSignatureProblem } {
  const problem = (code: CardSignatureCode, message: string, kid: string | null = null) => ({ ok: false as const, problem: { index, kid, code, message } });
  if (!isRecord(entry) || typeof entry['protected'] !== 'string' || typeof entry['signature'] !== 'string') {
    return problem('signatures_malformed', 'the entry is not { protected, signature } strings');
  }
  const unprotected = entry['header'];
  if (unprotected !== undefined && !isRecord(unprotected)) return problem('header_malformed', 'the unprotected header is not an object');
  let header: Record<string, unknown>;
  try {
    header = decodeCardProtected(entry['protected']);
  } catch (err) {
    return problem('header_malformed', `the protected header is unreadable: ${err instanceof Error ? err.message : String(err)}`);
  }
  // RFC 7515 §4.1.11: a verifier that does not understand an extension in `crit` must reject.
  if ('crit' in header || (unprotected !== undefined && 'crit' in unprotected)) return problem('header_malformed', 'crit is not supported');
  // RFC 7515 §7.2.1: the protected and unprotected header parameter names must be disjoint.
  const overlap = unprotected === undefined ? [] : Object.keys(unprotected).filter((k) => k in header);
  if (overlap.length > 0) return problem('header_malformed', `the unprotected header repeats ${overlap.join(', ')}`);
  const kidText = typeof header['kid'] === 'string' ? header['kid'] : null;
  if (typeof header['alg'] !== 'string' || !ALGS.has(header['alg'])) return problem('alg_unsupported', `alg ${JSON.stringify(header['alg'] ?? null)} is not EdDSA`, kidText);
  if (header['typ'] !== undefined && (typeof header['typ'] !== 'string' || header['typ'].toUpperCase() !== 'JOSE')) {
    return problem('typ_unsupported', `typ ${JSON.stringify(header['typ'])} is not JOSE`, kidText);
  }
  if (kidText === null) return problem('kid_malformed', 'the protected header has no kid');
  let ref: CardKeyRef;
  try {
    ref = parseCardKid(kidText);
  } catch {
    return problem('kid_malformed', `kid ${short(kidText)} is not a urn:ccd-tab:cis8 key id`, kidText);
  }
  if (ref.chain !== opts.chain || !contractAddressEqual(ref.cis8, opts.cis8)) {
    return problem('kid_other_registry', `the kid names CIS-8 <${ref.cis8.index},${ref.cis8.subindex}> on ${ref.chain}, not <${opts.cis8.index},${opts.cis8.subindex}> on ${opts.chain}`, kidText);
  }
  const key = ref.keyId;
  if (!OPENTAB_NAMESPACES.has(key.namespace) || key.keyType !== KEY_TYPE_ED25519 || key.publicKey.length !== 32) {
    return problem('key_not_opentab', `the kid's key is ${key.keyType} under ${key.namespace}, not an OpenTab ed25519 key`, kidText);
  }
  let signature: Uint8Array;
  try {
    signature = base64urlDecode(entry['signature']);
  } catch {
    return problem('signature_malformed', 'the signature is not base64url', kidText);
  }
  if (signature.length !== 64) return problem('signature_malformed', `the signature is ${signature.length} bytes, not 64`, kidText);
  const input = ascii(`${entry['protected']}.${base64urlEncode(payload)}`);
  // Strict RFC 8032 (spec/cis8-namespace-ccdtab.md §4): no small-order keys, canonical encodings.
  if (!ed25519Verify(signature, input, key.publicKey, { strict: true })) return problem('bad_signature', 'the signature does not verify over the card', kidText);
  return { ok: true, entry: { index, kid: kidText, ref } };
}

/**
 * Every entry of the card's `signatures`, checked with no reads (module comment). An absent or
 * empty list is `unsigned`.
 */
export function checkCardSignatures(card: unknown, options: CardSignatureOptions = {}): CardSignatureScan {
  const opts = { chain: options.chain ?? TESTNET_CAIP2, cis8: options.cis8 ?? CIS8.address };
  const list = isRecord(card) ? card['signatures'] : undefined;
  if (list === undefined || list === null || (Array.isArray(list) && list.length === 0)) return { status: 'unsigned' };
  const listProblem = (message: string): CardSignatureScan => ({
    status: 'signed',
    verified: [],
    problems: [{ index: -1, kid: null, code: 'signatures_malformed', message }],
    unsignedMembers: [],
  });
  if (!Array.isArray(list)) return listProblem('signatures is not a list');
  if (list.length > MAX_CARD_SIGNATURES) return listProblem(`signatures has ${list.length} entries, over ${MAX_CARD_SIGNATURES}`);
  let payload: Uint8Array;
  let unsignedMembers: readonly string[];
  try {
    payload = a2aCardPayload(card);
    unsignedMembers = a2aCardProjection(card).unknownMembers;
  } catch (err) {
    const why = err instanceof CodecError ? err.message : String(err);
    return { status: 'signed', verified: [], problems: [{ index: -1, kid: null, code: 'card_not_a2a', message: `the card has no A2A canonical form: ${why}` }], unsignedMembers: [] };
  }
  const verified: VerifiedCardEntry[] = [];
  const problems: CardSignatureProblem[] = [];
  list.forEach((entry, i) => {
    const r = checkEntry(entry, i, payload, opts);
    if (r.ok) verified.push(r.entry);
    else problems.push(r.problem);
  });
  return { status: 'signed', verified, problems, unsignedMembers };
}

function ownerBytes(owner: string | Uint8Array): Uint8Array | null {
  if (owner instanceof Uint8Array) return owner.length === 32 ? owner : null;
  try {
    return accountFromBase58(owner);
  } catch {
    return null;
  }
}

/**
 * The displacement check for one verified entry: `ownerOfKey` answered `registration`, which must
 * be Active, owned by `owner` (the agent's on-chain owner) and hold exactly the kid's key. Null when
 * it holds.
 */
export function signerBindingProblem(entry: VerifiedCardEntry, owner: string | Uint8Array, registration: SignerRegistration | null): CardSignatureProblem | null {
  const problem = (code: CardSignatureCode, message: string): CardSignatureProblem => ({ index: entry.index, kid: entry.kid, code, message });
  if (registration === null) return problem('key_not_registered', 'CIS-8 has no registration for the signing key');
  if (registration.status !== 'Active') return problem('key_revoked', 'the signing key is revoked in CIS-8');
  const expected = ownerBytes(owner);
  const bound = ownerBytes(registration.owner);
  if (expected === null || bound === null || !bytesEqual(expected, bound)) return problem('key_other_owner', "the signing key is bound to another account than the agent's owner");
  if (!bytesEqual(registration.externalKey, encodeExternalKeyId(entry.ref.keyId))) return problem('key_displaced', 'CIS-8 holds another form of the signing key');
  return null;
}

/** The pure verdict, from a scan and the registrations read for its entries (keyed by kid). */
export function cardSignatureVerdict(
  scan: CardSignatureScan,
  owner: string | Uint8Array,
  registrationOf: (entry: VerifiedCardEntry) => SignerRegistration | null,
): CardSignatureVerdict {
  if (scan.status === 'unsigned') return scan;
  const problems = [...scan.problems];
  for (const entry of scan.verified) {
    const p = signerBindingProblem(entry, owner, registrationOf(entry));
    // Entries after the first valid one are not checked against CIS-8: one valid signature suffices.
    if (p === null) return { status: 'valid', signer: entry, unsignedMembers: scan.unsignedMembers, problems: problems.sort((a, b) => a.index - b.index) };
    problems.push(p);
  }
  return { status: 'invalid', problems: problems.sort((a, b) => a.index - b.index) };
}

export interface CardSignatureReads extends CardSignatureOptions {
  /** The agent's on-chain owner (`agentOf`), Base58Check or 32 bytes. */
  readonly owner: string | Uint8Array;
  /** CIS-8 `ownerOfKey` for the exact key id; throws when it cannot be read. */
  readonly ownerOfKey: (key: KeyId) => Promise<SignerRegistration | null>;
}

/**
 * The card's signature verdict: {@link checkCardSignatures}, then `ownerOfKey` once for each
 * distinct key that verified (in parallel), then {@link cardSignatureVerdict}. A read that fails
 * throws: the caller reports the check as unavailable, never as an invalid signature.
 */
export async function verifyCardSignature(card: unknown, reads: CardSignatureReads): Promise<CardSignatureVerdict> {
  const scan = checkCardSignatures(card, reads);
  if (scan.status === 'unsigned') return scan;
  const kids = [...new Map(scan.verified.map((e) => [e.kid, e.ref.keyId] as const))];
  const answers = await Promise.all(kids.map(([, key]) => reads.ownerOfKey(key)));
  const registrations = new Map(kids.map(([kid], i) => [kid, answers[i] ?? null] as const));
  return cardSignatureVerdict(scan, reads.owner, (e) => registrations.get(e.kid) ?? null);
}
