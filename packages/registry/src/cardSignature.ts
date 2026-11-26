/**
 * Agent card signatures (spec/ccd-tab-v1.md §2.12, spec/cis8-namespace-ccdtab.md §9): verifies the
 * A2A `signatures` of a card. Each entry is a detached JWS (RFC 7515) over the card's A2A v1.0
 * payload (`a2aCardPayload` of @opentab/codec: the A2A members, without `signatures`, as RFC 8785
 * JSON), signed with ed25519 by a key the agent's owner bound in CIS-8, which the `kid` names
 * exactly (`urn:ccd-tab:cis8:<chain>:<index>.<subindex>:<hex ExternalKeyId>`).
 *
 * Pure, in steps, plus their composition:
 * - {@link checkCardSignatures}: every entry parsed and checked cryptographically with the key its
 *   kid names (no reads);
 * - {@link readCardSigners}: the `ownerOfKey` reads a verdict needs, in entry order, stopping at the
 *   first binding that stands and after {@link MAX_SIGNER_READS} keys;
 * - {@link signerBindingProblem}: the CIS-8 displacement check for one entry, given what
 *   `ownerOfKey` answered (spec/cis8-namespace-ccdtab.md §6: Active, the agent's owner, the same key);
 * - {@link verifyCardSignature}: all of them, through the `ownerOfKey` port given.
 *
 * Only entries whose kid is a `urn:ccd-tab:cis8` key id are OpenTab's. Any other entry (a stock A2A
 * SDK's ES256 signature with a `jku`, an entry with no kid) is `foreign`: reported, never checked,
 * and never held against the card, because signatures are optional and anyone can strip them, so
 * refusing one we cannot check adds nothing. A card is `valid` when one OpenTab entry passes both
 * steps (A2A §8.4.3: one valid signature suffices; several allow key rotation), `unsigned` when it
 * carries none, `unverifiable` when every entry is foreign, and `invalid` otherwise, with a precise
 * problem per OpenTab entry. The key always comes from CIS-8 through the kid: `jwk`, `jku` and `x5c`
 * are never used. Members outside the A2A v1.0 schema are not signed (`unsignedMembers`); the
 * on-chain `metadata_hash` pins them.
 */
import {
  a2aCardProjection,
  ascii,
  ATTESTOR_KEY_NAMESPACE,
  base64urlDecode,
  base64urlEncode,
  bytesEqual,
  CARD_KID_PREFIX,
  type CardKeyRef,
  CodecError,
  contractAddressEqual,
  decodeCardProtected,
  ed25519Verify,
  encodeExternalKeyId,
  type ExternalKeyId as KeyId,
  jcs,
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
  | 'key_displaced'
  /** CIS-8 was not read for the key: a verifier reads at most {@link MAX_SIGNER_READS} keys per card. */
  | 'key_unchecked';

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

/** An entry whose kid is not a `urn:ccd-tab:cis8` key id (module comment): not checked, not held against the card. */
export interface ForeignCardEntry {
  readonly index: number;
  /** The kid its headers name, if any. */
  readonly kid: string | null;
  /** The `alg` its protected header names, if it can be read. */
  readonly alg: string | null;
}

export type CardSignatureScan =
  | { readonly status: 'unsigned' }
  /** Every entry is foreign: there is nothing OpenTab can check. */
  | { readonly status: 'unverifiable'; readonly foreign: readonly ForeignCardEntry[] }
  | {
      readonly status: 'signed';
      /** OpenTab entries that verify cryptographically (their CIS-8 binding is not checked yet). */
      readonly verified: readonly VerifiedCardEntry[];
      /** OpenTab entries that do not, or the list itself (index -1). */
      readonly problems: readonly CardSignatureProblem[];
      readonly foreign: readonly ForeignCardEntry[];
      /** Members outside the A2A v1.0 schema: not covered by any signature. */
      readonly unsignedMembers: readonly string[];
    };

export type CardSignatureVerdict =
  | { readonly status: 'unsigned' }
  | { readonly status: 'unverifiable'; readonly foreign: readonly ForeignCardEntry[] }
  | {
      readonly status: 'valid';
      /** The first entry that verifies and whose key the owner bound. */
      readonly signer: VerifiedCardEntry;
      readonly unsignedMembers: readonly string[];
      /** Problems of the other OpenTab entries, if any. */
      readonly problems: readonly CardSignatureProblem[];
      readonly foreign: readonly ForeignCardEntry[];
    }
  | { readonly status: 'invalid'; readonly problems: readonly CardSignatureProblem[]; readonly foreign: readonly ForeignCardEntry[] };

/**
 * Distinct signing keys a verifier reads from CIS-8 for one card, at most. One valid signature
 * suffices, so a card needs one read, two during a key rotation; the cap bounds the reads a card
 * full of signatures by throwaway keys (free to make) can cost a public verifier.
 */
export const MAX_SIGNER_READS = 4;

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

const kidOf = (h: Record<string, unknown>): string | null => (typeof h['kid'] === 'string' ? h['kid'] : null);

/**
 * A foreign entry for a report: its `alg` and `kid` are card content, so they are quoted (JSON
 * escapes control characters, so no terminal escape gets through) and the kid is shortened.
 */
export function describeForeignEntry(f: ForeignCardEntry): string {
  const alg = f.alg === null ? 'no alg' : `alg ${JSON.stringify(f.alg.slice(0, 32))}`;
  return `signature ${f.index}: ${alg}, ${f.kid === null ? 'no kid' : `kid ${JSON.stringify(short(f.kid))}`}`;
}

/**
 * Whether an entry is OpenTab's: a kid in its protected or unprotected header starts with
 * `urn:ccd-tab:cis8:` (one in the unprotected header is then refused by {@link checkEntry}). Never
 * throws: an entry whose headers cannot be read names no kid, so it is foreign.
 */
function classify(entry: unknown, index: number): { readonly ours: true } | { readonly ours: false; readonly foreign: ForeignCardEntry } {
  let header: Record<string, unknown> = {};
  if (isRecord(entry) && typeof entry['protected'] === 'string') {
    try {
      header = decodeCardProtected(entry['protected']);
    } catch {
      header = {};
    }
  }
  const unprotected = isRecord(entry) && isRecord(entry['header']) ? entry['header'] : {};
  const kids = [kidOf(header), kidOf(unprotected)];
  if (kids.some((k) => k !== null && k.startsWith(CARD_KID_PREFIX))) return { ours: true };
  return { ours: false, foreign: { index, kid: kids[0] ?? kids[1] ?? null, alg: typeof header['alg'] === 'string' ? header['alg'] : null } };
}

/** One OpenTab entry, checked with no reads: the header, the kid, and the signature over `payload`. */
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
  const kidText = kidOf(header);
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
 * empty list is `unsigned`; a list of foreign entries only is `unverifiable`.
 */
export function checkCardSignatures(card: unknown, options: CardSignatureOptions = {}): CardSignatureScan {
  const opts = { chain: options.chain ?? TESTNET_CAIP2, cis8: options.cis8 ?? CIS8.address };
  const list = isRecord(card) ? card['signatures'] : undefined;
  if (list === undefined || list === null || (Array.isArray(list) && list.length === 0)) return { status: 'unsigned' };
  const listProblem = (code: CardSignatureCode, message: string, foreign: readonly ForeignCardEntry[] = []): CardSignatureScan => ({
    status: 'signed',
    verified: [],
    problems: [{ index: -1, kid: null, code, message }],
    foreign,
    unsignedMembers: [],
  });
  if (!Array.isArray(list)) return listProblem('signatures_malformed', 'signatures is not a list');
  if (list.length > MAX_CARD_SIGNATURES) return listProblem('signatures_malformed', `signatures has ${list.length} entries, over ${MAX_CARD_SIGNATURES}`);
  const ours: { readonly entry: unknown; readonly index: number }[] = [];
  const foreign: ForeignCardEntry[] = [];
  list.forEach((entry, index) => {
    const c = classify(entry, index);
    if (c.ours) ours.push({ entry, index });
    else foreign.push(c.foreign);
  });
  if (ours.length === 0) return { status: 'unverifiable', foreign };
  let payload: Uint8Array;
  let unsignedMembers: readonly string[];
  try {
    const projection = a2aCardProjection(card);
    payload = jcs(projection.value);
    unsignedMembers = projection.unknownMembers;
  } catch (err) {
    const why = err instanceof CodecError ? err.message : String(err);
    return listProblem('card_not_a2a', `the card has no A2A canonical form: ${why}`, foreign);
  }
  const verified: VerifiedCardEntry[] = [];
  const problems: CardSignatureProblem[] = [];
  for (const { entry, index } of ours) {
    const r = checkEntry(entry, index, payload, opts);
    if (r.ok) verified.push(r.entry);
    else problems.push(r.problem);
  }
  return { status: 'signed', verified, problems, foreign, unsignedMembers };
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

/**
 * The pure verdict, from a scan and what `ownerOfKey` answered for its entries: `registrationOf`
 * gives the registration (null: none), or undefined when the key was not read (`key_unchecked`).
 */
export function cardSignatureVerdict(
  scan: CardSignatureScan,
  owner: string | Uint8Array,
  registrationOf: (entry: VerifiedCardEntry) => SignerRegistration | null | undefined,
): CardSignatureVerdict {
  if (scan.status !== 'signed') return scan;
  const problems = [...scan.problems];
  const sorted = (): CardSignatureProblem[] => problems.sort((a, b) => a.index - b.index);
  for (const entry of scan.verified) {
    const registration = registrationOf(entry);
    const p =
      registration === undefined
        ? { index: entry.index, kid: entry.kid, code: 'key_unchecked' as const, message: `CIS-8 was not read for this key: a verifier reads at most ${MAX_SIGNER_READS} signing keys per card` }
        : signerBindingProblem(entry, owner, registration);
    // Entries after the first valid one are not checked against CIS-8: one valid signature suffices.
    if (p === null) return { status: 'valid', signer: entry, unsignedMembers: scan.unsignedMembers, problems: sorted(), foreign: scan.foreign };
    problems.push(p);
  }
  return { status: 'invalid', problems: sorted(), foreign: scan.foreign };
}

/** CIS-8 `ownerOfKey` for the exact key id; throws when it cannot be read. */
export type OwnerOfKey = (key: KeyId) => Promise<SignerRegistration | null>;

/**
 * The CIS-8 reads a verdict needs, keyed by kid (a kid absent from the map was not read): the
 * scan's verified entries in order, once per distinct key, stopping at the first binding that
 * stands for `owner` and after `maxReads` keys. A read that fails throws.
 */
export async function readCardSigners(
  scan: CardSignatureScan,
  owner: string | Uint8Array,
  ownerOfKey: OwnerOfKey,
  maxReads: number = MAX_SIGNER_READS,
): Promise<ReadonlyMap<string, SignerRegistration | null>> {
  const out = new Map<string, SignerRegistration | null>();
  if (scan.status !== 'signed') return out;
  for (const entry of scan.verified) {
    if (out.has(entry.kid)) continue;
    if (out.size >= maxReads) break;
    const registration = await ownerOfKey(entry.ref.keyId);
    out.set(entry.kid, registration);
    if (signerBindingProblem(entry, owner, registration) === null) break;
  }
  return out;
}

export interface CardSignatureReads extends CardSignatureOptions {
  /** The agent's on-chain owner (`agentOf`), Base58Check or 32 bytes. */
  readonly owner: string | Uint8Array;
  readonly ownerOfKey: OwnerOfKey;
}

/**
 * The card's signature verdict: {@link checkCardSignatures}, then {@link readCardSigners}, then
 * {@link cardSignatureVerdict}. A read that fails throws: the caller reports the check as
 * unavailable, never as an invalid signature.
 */
export async function verifyCardSignature(card: unknown, reads: CardSignatureReads): Promise<CardSignatureVerdict> {
  const scan = checkCardSignatures(card, reads);
  const registrations = await readCardSigners(scan, reads.owner, reads.ownerOfKey);
  return cardSignatureVerdict(scan, reads.owner, (e) => registrations.get(e.kid));
}
