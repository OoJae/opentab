/**
 * What a lint or repair request names, resolved into a {@link LintSubject}: the registry record
 * (CIS-8004 `agentOf`) and the card bytes, inline or fetched from agent_uri with @opentab/registry's
 * SSRF-safe fetch.
 */
import { MAX_CARD_BYTES } from '@opentab/agent-kit';
import {
  type AgentView,
  type CardFetch,
  type Cis8Registration,
  checkCardSignatures,
  type ExternalKeyId,
  externalKeyId,
  fromCis8Registration,
  type SignerRegistration,
} from '@opentab/registry';
import { z } from 'zod';
import type { LintSubject } from './lint.js';

/** The registry reads Notary needs; `RegistryReader` implements them. */
export interface NotaryChain {
  agentOf(tokenId: bigint): Promise<AgentView | null>;
  /** CIS-8 `ownerOfKey` for a key that signed a card (spec §2.12). */
  ownerOfKey(key: ExternalKeyId): Promise<Cis8Registration | null>;
}

/** Fetches card bytes from an agent_uri; never throws (`fetchAgentCard` of @opentab/registry). */
export type CardFetcher = (uri: string) => Promise<CardFetch>;

/** The chain could not be read: answered 503, never charged. */
export class ChainUnavailableError extends Error {
  override readonly name = 'ChainUnavailableError';
}

const U64_RE = /^(0|[1-9][0-9]{0,19})$/;

/** A CIS-8004 token id. */
export const tokenParam = z
  .string()
  .regex(U64_RE, 'expected a u64 decimal string')
  .refine((s) => !U64_RE.test(s) || BigInt(s) < 1n << 64n, 'out of u64 range');

/** An inline card: the JSON object, or its exact text (the bytes that would be hosted). */
export const inlineCard = z.union([z.string().min(2).max(MAX_CARD_BYTES), z.record(z.string(), z.unknown())]);

/** `POST /v1/lint` and `/v1/lint/bulk`: a token, a card, or both (a draft checked against the record). */
export const LintRequest = z
  .strictObject({ token: tokenParam.optional(), card: inlineCard.optional() })
  .refine((r) => r.token !== undefined || r.card !== undefined, 'send a token, a card, or both');
export type LintRequest = z.infer<typeof LintRequest>;

/** The bytes of an inline card. */
export function inlineBytes(card: string | Record<string, unknown>): Uint8Array {
  return new TextEncoder().encode(typeof card === 'string' ? card : JSON.stringify(card));
}

export interface SubjectDeps {
  readonly chain: NotaryChain;
  readonly fetchCard: CardFetcher;
}

/** Reads the agent; chain failures become {@link ChainUnavailableError}. */
export async function readAgent(chain: NotaryChain, token: bigint): Promise<AgentView | null> {
  try {
    return await chain.agentOf(token);
  } catch {
    throw new ChainUnavailableError('the registry could not be read');
  }
}

const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });

/**
 * What CIS-8 answers for each key whose signature verifies over the card (spec §2.12), by kid: the
 * lint decides with these. Only keys that already verified are read, each once (at most 16).
 */
export async function readSigners(chain: NotaryChain, bytes: Uint8Array | null): Promise<ReadonlyMap<string, SignerRegistration | null>> {
  const out = new Map<string, SignerRegistration | null>();
  if (bytes === null || bytes.length > MAX_CARD_BYTES) return out;
  let card: unknown;
  try {
    card = JSON.parse(UTF8.decode(bytes));
  } catch {
    return out;
  }
  const scan = checkCardSignatures(card);
  if (scan.status === 'unsigned') return out;
  for (const e of scan.verified) {
    if (out.has(e.kid)) continue;
    const key = e.ref.keyId;
    try {
      out.set(e.kid, fromCis8Registration(await chain.ownerOfKey(externalKeyId(key.namespace, key.keyType, key.publicKey))));
    } catch {
      throw new ChainUnavailableError('the key registry (CIS-8) could not be read');
    }
  }
  return out;
}

/** Resolves a lint request into a subject, with the CIS-8 bindings of the keys that signed the card. */
export async function resolveSubject(req: LintRequest, deps: SubjectDeps): Promise<LintSubject> {
  const subject = await resolveCard(req, deps);
  return { ...subject, signers: await readSigners(deps.chain, subject.bytes) };
}

async function resolveCard(req: LintRequest, deps: SubjectDeps): Promise<LintSubject> {
  const bytes = req.card === undefined ? null : inlineBytes(req.card);
  if (req.token === undefined) return { mode: 'card', bytes };
  const token = BigInt(req.token);
  const agent = await readAgent(deps.chain, token);
  if (bytes !== null) return { mode: 'draft', token, agent, bytes };
  if (agent === null || agent.agentUri === null || agent.agentUri.length === 0) return { mode: 'token', token, agent, bytes: null, fetchError: 'no agent_uri' };
  const fetched = await deps.fetchCard(agent.agentUri);
  return fetched.ok && fetched.body !== undefined
    ? { mode: 'token', token, agent, bytes: fetched.body }
    : { mode: 'token', token, agent, bytes: null, fetchError: fetched.error ?? 'fetch failed' };
}
