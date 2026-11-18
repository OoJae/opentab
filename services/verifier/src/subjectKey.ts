/**
 * T1/T2 subject keys: `subject_key = HMAC-SHA256(k_bureau, type ‖ normalised values)`.
 *
 * The message is `"CCD-TAB/v1/subject" ‖ tier: u8 ‖ (len: u32 LE ‖ UTF-8 value)*`, with the values
 * in a fixed order: (idDocNo, idDocIssuer) for T1, (businessNumber, registrationAuth) for T2. The
 * length prefixes make the encoding unambiguous.
 *
 * Normalisation makes the same document typed differently map to the same key:
 * - identifiers (document number, issuer, business number): NFKC, default-ignorable code points
 *   removed, case-folded, NFKC again, then whitespace, dashes, dots, slashes and underscores
 *   removed; what remains must be letters, marks and digits;
 * - names (registration authority): the same folding, with whitespace runs collapsed to one space
 *   and trimmed.
 *
 * The raw values exist only inside {@link SubjectKeyer.derive}. They are never stored, logged or
 * returned, and the HMAC message buffer is zeroed after use.
 */
import { ascii, concatBytes, hmacSha256, utf8 } from '@opentab/codec';
import { refuse } from './errors.js';

export const SUBJECT_KEY_TAG = 'CCD-TAB/v1/subject';
/** Longest raw attribute value accepted (Concordium attributes are at most 31 bytes). */
export const MAX_ATTRIBUTE_LENGTH = 64;

const IGNORABLE = /\p{Default_Ignorable_Code_Point}/gu;
const WHITESPACE_RUN = /\p{White_Space}+/gu;
const IDENTIFIER_SEPARATORS = /[\p{White_Space}\p{Pd}./\\_]/gu;
const IDENTIFIER_OK = /^[\p{L}\p{M}\p{N}]+$/u;
const HAS_ALNUM = /[\p{L}\p{N}]/u;
/** Control characters other than whitespace (tab and newline count as whitespace), and lone surrogates. */
const CONTROL = /\p{Cs}|(?!\p{White_Space})\p{Cc}/u;

function unusable(): never {
  throw refuse('attribute_unusable', 'a revealed attribute is empty, too long or has unsupported characters');
}

function fold(raw: string): string {
  if (raw.length === 0 || raw.length > MAX_ATTRIBUTE_LENGTH || CONTROL.test(raw)) unusable();
  return raw.normalize('NFKC').replace(IGNORABLE, '').toUpperCase().toLowerCase().normalize('NFKC');
}

/** Normalises an identifier such as a document or business number. */
export function normaliseIdentifier(raw: string): string {
  const v = fold(raw).replace(IDENTIFIER_SEPARATORS, '');
  if (!IDENTIFIER_OK.test(v)) unusable();
  return v;
}

/** Normalises a name such as a registration authority. */
export function normaliseName(raw: string): string {
  const v = fold(raw).replace(WHITESPACE_RUN, ' ').trim();
  if (!HAS_ALNUM.test(v)) unusable();
  return v;
}

/** The HMAC message for a tier and its already-normalised values. */
export function subjectKeyMessage(tier: 1 | 2, values: readonly [string, string]): Uint8Array {
  const parts: Uint8Array[] = [ascii(SUBJECT_KEY_TAG), Uint8Array.of(tier)];
  for (const v of values) {
    const bytes = utf8(v);
    const len = new Uint8Array(4);
    new DataView(len.buffer).setUint32(0, bytes.length, true);
    parts.push(len, bytes);
  }
  return concatBytes(...parts);
}

/** Holds `k_bureau` and derives subject keys from revealed values. */
export class SubjectKeyer {
  readonly #key: Uint8Array;

  constructor(key: Uint8Array) {
    if (key.length !== 32) throw new RangeError('the subject-key HMAC key must be 32 bytes');
    this.#key = Uint8Array.from(key);
  }

  /** `values` are the raw revealed values in subject-key order (`REVEALED_ATTRIBUTES` in policy.ts). */
  derive(tier: 1 | 2, values: readonly [string, string]): Uint8Array {
    const normalised: [string, string] =
      tier === 1
        ? [normaliseIdentifier(values[0]), normaliseIdentifier(values[1])]
        : [normaliseIdentifier(values[0]), normaliseName(values[1])];
    const message = subjectKeyMessage(tier, normalised);
    try {
      return hmacSha256(this.#key, message);
    } finally {
      message.fill(0);
    }
  }
}
