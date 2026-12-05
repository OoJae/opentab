/**
 * What Scout buys from Meter (agents/meter, behind tab-gate): decoded registry data on the indexer
 * API's paths, wrapped in Meter's answer envelopes (`{ source, agent }`, `{ source, token, items }`,
 * `{ source, items, next }`). The planner picks a query kind and a token; the path is built here,
 * never by the model, and every answer is validated with @opentab/indexer-client's zod schemas
 * before anything reads it. Meter's registry fallback (`source: "registry"`, no history) does not
 * carry what Scout's checks need and is reported as such.
 */
import {
  type AgentDetail,
  agentDetailSchema,
  type Cis8Key,
  cis8KeySchema,
  decimalSchema,
  type WalletHistory,
  walletHistorySchema,
} from '@opentab/indexer-client';
import { z } from 'zod';
import { type Registration, registrationOf, registrationWalletSet } from '../checks/agent.js';

const source = z.enum(['indexer', 'registry']);
/** `GET /v1/agents/:token`: the indexer's detail record; a registry fallback has another shape. */
const agentAnswer = z.object({ source, agent: z.unknown() });
/** `GET /v1/agents/:token/wallet-history`. */
const walletAnswer = walletHistorySchema.extend({ source, token: decimalSchema });
/** `GET /v1/cis8/keys?owner=…`: one page of keys. */
const keysAnswer = z.object({ source, items: z.array(cis8KeySchema), next: z.string().max(512).nullable() });

export const METER_QUERY_KINDS = ['agent_detail', 'wallet_history', 'owner_keys'] as const;
export type MeterQueryKind = (typeof METER_QUERY_KINDS)[number];

const ACCOUNT_RE = /^[1-9A-HJ-NP-Za-km-z]{50}$/;

/** The path of a query. `owner` is the agent's owner account (used by `owner_keys`). */
export function meterPath(kind: MeterQueryKind, token: bigint, owner: string): string {
  switch (kind) {
    case 'agent_detail':
      return `/v1/agents/${token}`;
    case 'wallet_history':
      return `/v1/agents/${token}/wallet-history`;
    case 'owner_keys':
      if (!ACCOUNT_RE.test(owner)) throw new TypeError('owner must be a base58 account address');
      return `/v1/cis8/keys?owner=${owner}&limit=100`;
  }
}

export type MeterData =
  | { readonly kind: 'agent_detail'; readonly value: AgentDetail }
  | { readonly kind: 'wallet_history'; readonly value: WalletHistory }
  | { readonly kind: 'owner_keys'; readonly value: { readonly items: readonly Cis8Key[] } };

const UTF8 = new TextDecoder('utf-8', { fatal: true });

/** Validates a 200 body for `kind` (and, for agent detail, that it is the agent asked for). */
export function parseMeterBody(kind: MeterQueryKind, token: bigint, owner: string, body: Uint8Array): { ok: true; data: MeterData } | { ok: false; error: string } {
  let json: unknown;
  try {
    json = JSON.parse(UTF8.decode(body));
  } catch {
    return { ok: false, error: 'not_json' };
  }
  switch (kind) {
    case 'agent_detail': {
      const envelope = agentAnswer.safeParse(json);
      if (!envelope.success) return { ok: false, error: 'schema_mismatch' };
      if (envelope.data.source === 'registry') return { ok: false, error: 'registry_fallback' };
      const p = agentDetailSchema.safeParse(envelope.data.agent);
      if (!p.success) return { ok: false, error: 'schema_mismatch' };
      if (p.data.token !== token.toString()) return { ok: false, error: 'wrong_agent' };
      return { ok: true, data: { kind, value: p.data } };
    }
    case 'wallet_history': {
      const p = walletAnswer.safeParse(json);
      if (!p.success) return { ok: false, error: 'schema_mismatch' };
      if (p.data.token !== token.toString()) return { ok: false, error: 'wrong_agent' };
      return { ok: true, data: { kind, value: { items: p.data.items } } };
    }
    case 'owner_keys': {
      const p = keysAnswer.safeParse(json);
      if (!p.success) return { ok: false, error: 'schema_mismatch' };
      if (p.data.items.some((k) => k.owner !== owner)) return { ok: false, error: 'wrong_owner' };
      return { ok: true, data: { kind, value: { items: p.data.items } } };
    }
  }
}

/**
 * Counts derived from bought data, for the planner (no free text from the seller). The wallet named
 * at registration is not counted as a change, as in the checks; for wallet history, `registration`
 * (from the agent's detail or chain record) says which item that is.
 */
export function summarizeMeterData(data: MeterData, sinceMs: number, registration?: Registration): Record<string, number> {
  const recent = (at: string): boolean => Date.parse(at) >= sinceMs;
  switch (data.kind) {
    case 'agent_detail': {
      const h = data.value.history;
      const reg = registrationOf(data.value, null);
      return {
        events: h.length,
        recentTransfers: h.filter((e) => e.kind === 'transferred' && recent(e.at)).length,
        recentWalletChanges: h.filter((e) => e.kind === 'walletChanged' && recent(e.at) && !registrationWalletSet(reg, e)).length,
        recentUriChanges: h.filter((e) => e.kind === 'uriChanged' && recent(e.at)).length,
        keys: data.value.keys.length,
        activeKeys: data.value.keys.filter((k) => k.status === 'Active').length,
      };
    }
    case 'wallet_history': {
      const changes = data.value.items.filter((i) => registration === undefined || !registrationWalletSet(registration, i));
      return { walletChanges: changes.length, recentWalletChanges: changes.filter((i) => recent(i.at)).length };
    }
    case 'owner_keys':
      return { keys: data.value.items.length, activeKeys: data.value.items.filter((k) => k.status === 'Active').length };
  }
}
