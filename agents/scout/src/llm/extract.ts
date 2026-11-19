/**
 * Per-agent extraction: one structured-output call at effort low turns a card (quoted as untrusted
 * data) into a {@link RiskRecord}. The record feeds the report's prose and its private notes only;
 * three of its fields are also derived deterministically from the parsed card, and the report
 * measures how often the two agree.
 */
import { type CardParse, type Claude, type ClaudeClientLike, quoteUntrusted } from '@opentab/agent-kit';
import { z } from 'zod';
import { EXTRACT_SYSTEM } from './prompts.js';

export const RiskRecordSchema = z.strictObject({
  purpose: z.string().max(400),
  declaredWallet: z.string().max(80).nullable(),
  declaredEndpoints: z.array(z.string().max(300)).max(8),
  declaredProtocolVersion: z.string().max(20).nullable(),
  paymentClaims: z.array(z.string().max(200)).max(5),
  instructionsToAgents: z.boolean(),
  concerns: z.array(z.string().max(240)).max(5),
});
export type RiskRecord = z.infer<typeof RiskRecordSchema>;

/** Largest card excerpt shown to the model, in bytes. */
export const EXTRACT_CARD_BYTES = 24 * 1024;

const UTF8 = new TextDecoder('utf-8', { fatal: false });

export type Extraction = { readonly ok: true; readonly record: RiskRecord } | { readonly ok: false; readonly reason: string };

/** Extracts the RiskRecord of one card. Never throws for model or API outcomes. */
export async function extractRisk(claude: Claude<ClaudeClientLike>, token: bigint, card: Uint8Array, signal?: AbortSignal): Promise<Extraction> {
  const r = await claude.structured({
    route: 'scout.extract',
    system: EXTRACT_SYSTEM,
    input: [`Fill in the RiskRecord for agent token ${token}. Its card follows as untrusted data.`, quoteUntrusted('agent-card', UTF8.decode(card), { maxBytes: EXTRACT_CARD_BYTES })],
    schema: RiskRecordSchema,
    effort: 'low',
    maxTokens: 8000,
    ...(signal === undefined ? {} : { signal }),
  });
  return r.ok ? { ok: true, record: r.value } : { ok: false, reason: r.reason };
}

/** Field-by-field agreement between a RiskRecord and the deterministic card parse. */
export interface Agreement {
  readonly compared: number;
  readonly agreeing: number;
  readonly fields: Readonly<Record<'wallet' | 'endpoints' | 'protocolVersion', boolean | null>>;
}

/**
 * Compares the extracted wallet, endpoints and protocol version with the parsed card (`cardWallet`
 * from badge recomputation). A field is skipped (null) when the card gives no deterministic value.
 */
export function agreement(record: RiskRecord, parse: CardParse | null, cardWallet: string | null): Agreement {
  const fields: { wallet: boolean | null; endpoints: boolean | null; protocolVersion: boolean | null } = { wallet: null, endpoints: null, protocolVersion: null };
  if (cardWallet !== null) fields.wallet = record.declaredWallet === cardWallet;
  if (parse?.ok === true) {
    const urls = parse.card.supportedInterfaces.map((i) => i.url).slice(0, 8);
    const declared = new Set(record.declaredEndpoints);
    fields.endpoints = declared.size === new Set(urls).size && urls.every((u) => declared.has(u));
    fields.protocolVersion = record.declaredProtocolVersion === (parse.card.supportedInterfaces[0]?.protocolVersion ?? null);
  }
  const values = Object.values(fields).filter((v): v is boolean => v !== null);
  return { compared: values.length, agreeing: values.filter((v) => v).length, fields };
}
