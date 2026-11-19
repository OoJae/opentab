/**
 * What a lint or repair request names, resolved into a {@link LintSubject}: the registry record
 * (CIS-8004 `agentOf`) and the card bytes, inline or fetched from agent_uri with @opentab/registry's
 * SSRF-safe fetch.
 */
import { MAX_CARD_BYTES } from '@opentab/agent-kit';
import type { AgentView, CardFetch } from '@opentab/registry';
import { z } from 'zod';
import type { LintSubject } from './lint.js';

/** The registry reads Notary needs; `RegistryReader` implements them. */
export interface NotaryChain {
  agentOf(tokenId: bigint): Promise<AgentView | null>;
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

/** Resolves a lint request into a subject. */
export async function resolveSubject(req: LintRequest, deps: SubjectDeps): Promise<LintSubject> {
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
