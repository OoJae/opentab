/**
 * The buyer owner's opt-in: a CIS-8004 on-chain metadata entry on the buyer agent,
 * `setMetadata(token, "opentab.erc8004/v1", value)`, written by the agent's owner. Deleting it or
 * setting it empty (or `{"revoked":true,"v":1}`) withdraws it.
 *
 * The value is JCS JSON of at most 400 bytes with exactly these members:
 *
 *   {"agentId":"<ERC-8004 agent id>","agentRegistry":"eip155:84532:0x8004A818…BD9e",
 *    "metric":"paymentReliability","notAfter":"2027-03-31T00:00:00Z","owner":"<base58 owner>",
 *    "reputationRegistry":"eip155:84532:0x8004B663…8713","sellers":["1494","1495"],"v":1}
 *
 * The owner address appears in Concordium metadata only, where it is already public as the
 * agent's owner; it never goes to Base.
 */
import { isAccountAddress, sha256, toHex } from '@opentab/codec';
import { AGENT_REGISTRY_ID, CONSENT_KEY, MAX_CONSENT_BYTES, REPUTATION_REGISTRY_ID, TAG1 } from './constants.js';
import { jcsBytes, parseJcs } from './jcs.js';

export { CONSENT_KEY };

export interface ConsentV1 {
  readonly v: 1;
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
const KEYS = ['agentId', 'agentRegistry', 'metric', 'notAfter', 'owner', 'reputationRegistry', 'sellers', 'v'];

function isU64(s: unknown): s is string {
  return typeof s === 'string' && DEC.test(s) && BigInt(s) < 1n << 64n;
}

/** The consent bytes to write (JCS). Throws when the value would not parse back as valid. */
export function buildConsentValue(c: Omit<ConsentV1, 'v' | 'agentRegistry' | 'reputationRegistry' | 'metric'>): Uint8Array {
  const value: ConsentV1 = {
    v: 1,
    owner: c.owner,
    agentRegistry: AGENT_REGISTRY_ID,
    agentId: c.agentId,
    reputationRegistry: REPUTATION_REGISTRY_ID,
    sellers: [...c.sellers],
    metric: TAG1,
    notAfter: c.notAfter,
  };
  const bytes = jcsBytes(value);
  const back = parseConsentValue(bytes);
  if (back.kind !== 'consent') throw new Error(`the consent value would not be valid: ${back.kind === 'invalid' ? back.reason : back.kind}`);
  return bytes;
}

/** The withdrawal value: `{"revoked":true,"v":1}`. An empty value also withdraws. */
export const WITHDRAWN_VALUE: Uint8Array = jcsBytes({ v: 1, revoked: true });

/** Parses a consent value strictly; null bytes mean the key is absent. Never throws. */
export function parseConsentValue(bytes: Uint8Array | null): ParsedConsent {
  if (bytes === null) return { kind: 'absent' };
  if (bytes.length === 0) return { kind: 'withdrawn' };
  if (bytes.length > MAX_CONSENT_BYTES) return { kind: 'invalid', reason: `the value is ${bytes.length} bytes, more than ${MAX_CONSENT_BYTES}` };
  let v: unknown;
  try {
    v = parseJcs(bytes);
  } catch (e) {
    return { kind: 'invalid', reason: (e as Error).message };
  }
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return { kind: 'invalid', reason: 'not a JSON object' };
  const o = v as Record<string, unknown>;
  const keys = Object.keys(o).sort();
  if (keys.length === 2 && o.v === 1 && o.revoked === true) return { kind: 'withdrawn' };
  if (o.v !== 1) return { kind: 'invalid', reason: 'v is not 1' };
  if (keys.join(',') !== KEYS.join(',')) return { kind: 'invalid', reason: `members must be exactly ${KEYS.join(', ')}` };
  if (typeof o.owner !== 'string' || !isAccountAddress(o.owner)) return { kind: 'invalid', reason: 'owner is not a Concordium account address' };
  if (o.agentRegistry !== AGENT_REGISTRY_ID) return { kind: 'invalid', reason: `agentRegistry is not ${AGENT_REGISTRY_ID}` };
  if (!isU64(o.agentId)) return { kind: 'invalid', reason: 'agentId is not a decimal u64 string' };
  if (o.reputationRegistry !== REPUTATION_REGISTRY_ID) return { kind: 'invalid', reason: `reputationRegistry is not ${REPUTATION_REGISTRY_ID}` };
  if (!Array.isArray(o.sellers) || o.sellers.length === 0 || o.sellers.length > 16 || !o.sellers.every(isU64)) {
    return { kind: 'invalid', reason: 'sellers must list 1 to 16 decimal token ids' };
  }
  if (new Set(o.sellers).size !== o.sellers.length) return { kind: 'invalid', reason: 'sellers has duplicates' };
  if (o.metric !== TAG1) return { kind: 'invalid', reason: `metric is not ${TAG1}` };
  if (typeof o.notAfter !== 'string' || !ISO_SECONDS.test(o.notAfter) || Number.isNaN(Date.parse(o.notAfter)) || new Date(o.notAfter).toISOString().replace('.000Z', 'Z') !== o.notAfter) {
    return { kind: 'invalid', reason: 'notAfter is not an ISO 8601 UTC time with seconds precision' };
  }
  return { kind: 'consent', consent: o as unknown as ConsentV1 };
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
