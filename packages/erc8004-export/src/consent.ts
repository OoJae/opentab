/**
 * The buyer owner's opt-in: a CIS-8004 on-chain metadata entry on the buyer agent,
 * `setMetadata(token, "opentab.erc8004/v1", value)`, written by the agent's owner. Setting it to
 * `opentab.erc8004/v1;revoked` or to an empty value withdraws it.
 *
 * The value is one line of printable ASCII, at most 400 bytes, with exactly these fields in this
 * order (the canonical form; anything else is invalid):
 *
 *   opentab.erc8004/v1;owner=<base58 owner>;agentRegistry=eip155:84532:0x8004A818…BD9e;
 *   agentId=<ERC-8004 agent id>;reputationRegistry=eip155:84532:0x8004B663…8713;
 *   sellers=1494,1495;metric=paymentReliability;notAfter=2027-03-31T00:00:00Z
 *
 * (without the line breaks). It is not JSON because the live CIS-8004 module (12802,0) rejects a
 * metadata value holding `"`, `'`, `<`, `>`, `&` or a control character with InvalidMetadata
 * (-7208); invokeContract dry runs on 5 Dec 2026 showed it, and accepted `=`, `;`, `:`, `,` and `/`.
 *
 * The owner address appears in Concordium metadata only, where it is already public as the
 * agent's owner; it never goes to Base.
 */
import { isAccountAddress, sha256, toHex, utf8 } from '@opentab/codec';
import { AGENT_REGISTRY_ID, CONSENT_KEY, MAX_CONSENT_BYTES, REPUTATION_REGISTRY_ID, TAG1 } from './constants.js';

export { CONSENT_KEY };

export interface ConsentV1 {
  /** Base58 account: the buyer agent's owner when the consent was given. */
  readonly owner: string;
  readonly agentRegistry: string;
  /** The buyer's ERC-8004 agent id (decimal string). */
  readonly agentId: string;
  readonly reputationRegistry: string;
  /** CIS-8004 token ids of the sellers that may post (decimal strings). */
  readonly sellers: readonly string[];
  readonly metric: string;
  /** ISO 8601 UTC, seconds precision: the consent ends here. */
  readonly notAfter: string;
}

export type ParsedConsent =
  | { readonly kind: 'absent' }
  | { readonly kind: 'withdrawn' }
  | { readonly kind: 'invalid'; readonly reason: string }
  | { readonly kind: 'consent'; readonly consent: ConsentV1 };

const DEC = /^(0|[1-9][0-9]{0,19})$/;
const ISO_SECONDS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const FIELDS = ['owner', 'agentRegistry', 'agentId', 'reputationRegistry', 'sellers', 'metric', 'notAfter'] as const;
/** Printable ASCII the live module accepts in a metadata value. */
const ALLOWED = /^[\x20-\x7e]*$/;
const FORBIDDEN = /["'<>&]/;

function isU64(s: unknown): s is string {
  return typeof s === 'string' && DEC.test(s) && BigInt(s) < 1n << 64n;
}

/** The canonical text of a consent (no validation). */
function render(c: ConsentV1): string {
  return [CONSENT_KEY, ...FIELDS.map((f) => `${f}=${f === 'sellers' ? c.sellers.join(',') : c[f]}`)].join(';');
}

/** The consent bytes to write. Throws when the value would not parse back as valid. */
export function buildConsentValue(c: Omit<ConsentV1, 'agentRegistry' | 'reputationRegistry' | 'metric'>): Uint8Array {
  const bytes = utf8(render({ owner: c.owner, agentRegistry: AGENT_REGISTRY_ID, agentId: c.agentId, reputationRegistry: REPUTATION_REGISTRY_ID, sellers: [...c.sellers], metric: TAG1, notAfter: c.notAfter }));
  const back = parseConsentValue(bytes);
  if (back.kind !== 'consent') throw new Error(`the consent value would not be valid: ${back.kind === 'invalid' ? back.reason : back.kind}`);
  return bytes;
}

/** The withdrawal value. An empty value also withdraws. */
export const WITHDRAWN_VALUE: Uint8Array = utf8(`${CONSENT_KEY};revoked`);

/** Parses a consent value strictly; null bytes mean the key is absent. Never throws. */
export function parseConsentValue(bytes: Uint8Array | null): ParsedConsent {
  if (bytes === null) return { kind: 'absent' };
  if (bytes.length === 0) return { kind: 'withdrawn' };
  if (bytes.length > MAX_CONSENT_BYTES) return { kind: 'invalid', reason: `the value is ${bytes.length} bytes, more than ${MAX_CONSENT_BYTES}` };
  const text = String.fromCharCode(...bytes);
  if (!ALLOWED.test(text) || FORBIDDEN.test(text)) return { kind: 'invalid', reason: 'the value is not printable ASCII without quotes, <, > or &' };
  if (text === `${CONSENT_KEY};revoked`) return { kind: 'withdrawn' };
  const parts = text.split(';');
  if (parts[0] !== CONSENT_KEY) return { kind: 'invalid', reason: `the value does not start with ${CONSENT_KEY};` };
  if (parts.length !== FIELDS.length + 1) return { kind: 'invalid', reason: `the value must have exactly the fields ${FIELDS.join(', ')}` };
  const o: Record<string, string> = {};
  for (let i = 0; i < FIELDS.length; i++) {
    const part = parts[i + 1]!;
    const at = part.indexOf('=');
    if (at < 0 || part.slice(0, at) !== FIELDS[i]) return { kind: 'invalid', reason: `field ${i + 1} must be ${FIELDS[i]}=…` };
    o[FIELDS[i]!] = part.slice(at + 1);
  }
  const sellers = o.sellers!.split(',');
  const c: ConsentV1 = { owner: o.owner!, agentRegistry: o.agentRegistry!, agentId: o.agentId!, reputationRegistry: o.reputationRegistry!, sellers, metric: o.metric!, notAfter: o.notAfter! };
  if (!isAccountAddress(c.owner)) return { kind: 'invalid', reason: 'owner is not a Concordium account address' };
  if (c.agentRegistry !== AGENT_REGISTRY_ID) return { kind: 'invalid', reason: `agentRegistry is not ${AGENT_REGISTRY_ID}` };
  if (!isU64(c.agentId)) return { kind: 'invalid', reason: 'agentId is not a decimal u64' };
  if (c.reputationRegistry !== REPUTATION_REGISTRY_ID) return { kind: 'invalid', reason: `reputationRegistry is not ${REPUTATION_REGISTRY_ID}` };
  if (sellers.length === 0 || sellers.length > 16 || !sellers.every(isU64)) return { kind: 'invalid', reason: 'sellers must list 1 to 16 decimal token ids' };
  if (new Set(sellers).size !== sellers.length) return { kind: 'invalid', reason: 'sellers has duplicates' };
  if (c.metric !== TAG1) return { kind: 'invalid', reason: `metric is not ${TAG1}` };
  if (!ISO_SECONDS.test(c.notAfter) || Number.isNaN(Date.parse(c.notAfter)) || new Date(c.notAfter).toISOString().replace('.000Z', 'Z') !== c.notAfter) {
    return { kind: 'invalid', reason: 'notAfter is not an ISO 8601 UTC time with seconds precision' };
  }
  // Canonical form only: the same consent always has the same bytes (and hash).
  if (render(c) !== text) return { kind: 'invalid', reason: 'the value is not in canonical form' };
  return { kind: 'consent', consent: c };
}

/** Lowercase hex SHA-256 of a consent value (the feedback file records it). */
export const consentValueSha256 = (bytes: Uint8Array): string => toHex(sha256(bytes));

/** The facts a consent is judged against, all read at the same Concordium block. */
export interface ConsentFacts {
  /** The metadata value at the block, or null when the key is absent. */
  readonly value: Uint8Array | null;
  /** The buyer agent at the block, or null when there is none. */
  readonly agent: { readonly owner: string; readonly status: 'Active' | 'Revoked' } | null;
  /** The time the consent must hold at (ms). */
  readonly atMs: bigint;
  readonly sellerToken: bigint;
  /** The ERC-8004 agent id the post goes to. */
  readonly erc8004AgentId: bigint;
}

export interface ConsentVerdict {
  readonly ok: boolean;
  readonly reasons: readonly string[];
  readonly consent: ConsentV1 | null;
  readonly valueSha256: string | null;
}

/**
 * Spec of a valid consent (the ERC-8004 identity link is checked separately, links.ts): the key
 * exists and parses strictly; its owner is the agent's current owner (metadata survives a transfer,
 * so an old owner's consent dies with it); the agent is Active; the time is before notAfter; the
 * posting seller is listed; and it names the agent id the post goes to.
 */
export function evaluateConsent(f: ConsentFacts): ConsentVerdict {
  const parsed = parseConsentValue(f.value);
  const sha = f.value === null ? null : consentValueSha256(f.value);
  if (parsed.kind !== 'consent') {
    const why = parsed.kind === 'absent' ? `no ${CONSENT_KEY} metadata on the buyer agent` : parsed.kind === 'withdrawn' ? 'the consent was withdrawn' : `the consent value is invalid: ${parsed.reason}`;
    return { ok: false, reasons: [why], consent: null, valueSha256: sha };
  }
  const c = parsed.consent;
  const reasons: string[] = [];
  if (f.agent === null) reasons.push('the buyer agent does not exist');
  else {
    if (f.agent.owner !== c.owner) reasons.push(`the consent names owner ${c.owner}, but the agent's owner is ${f.agent.owner}`);
    if (f.agent.status !== 'Active') reasons.push(`the buyer agent is ${f.agent.status}`);
  }
  if (f.atMs >= BigInt(Date.parse(c.notAfter))) reasons.push(`the consent ended at ${c.notAfter}`);
  if (!c.sellers.includes(f.sellerToken.toString())) reasons.push(`seller ${f.sellerToken} is not listed in the consent (${c.sellers.join(', ')})`);
  if (c.agentId !== f.erc8004AgentId.toString()) reasons.push(`the consent names ERC-8004 agent ${c.agentId}, not ${f.erc8004AgentId}`);
  return { ok: reasons.length === 0, reasons, consent: c, valueSha256: sha };
}
