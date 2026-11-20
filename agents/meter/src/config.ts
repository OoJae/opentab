/**
 * Meter's environment. Empty variables count as unset; errors name variables, never values.
 */
import { envFields, loadEnv } from '@opentab/agent-kit';
import { parseContractAddress } from '@opentab/codec';
import { TESTNET_GRPC_HOST, TESTNET_GRPC_PORT } from '@opentab/registry';
import { z } from 'zod';

const onOff = (fallback: 'on' | 'off') => z.enum(['on', 'off']).default(fallback).transform((v) => v === 'on');

export const meterEnvShape = {
  /** Public listener (Railway's `PORT`): card, A2A, catalog, and the edge to tab-gate. */
  PORT: envFields.port(8080),
  /** Private listener: the paid API tab-gate forwards to (`UPSTREAM_URL` of tab-gate). Never expose it publicly. */
  API_PORT: envFields.port(8081),
  /** The agent's public origin; every public URL is built from it. */
  PUBLIC_BASE_URL: envFields.publicBaseUrl(),
  /** This seller's tab-gate on the private network; without it paid routes are not reachable publicly. */
  TAB_GATE_URL: envFields.serviceUrl().optional(),
  /** The indexer / standing API (services/indexer). */
  INDEXER_URL: envFields.serviceUrl(),
  /** tab_bureau as `<index,subindex>`, named in the development card. */
  BUREAU: z.string().min(3).max(64),
  /** Directory of `<sha256>.json` cards from onboarding, and the current card's hash. */
  CARDS_DIR: z.string().min(1).optional(),
  CARD_SHA256: z.string().regex(/^[0-9a-f]{64}$/, 'expected 64 lowercase hex digits').optional(),
  /** Enables `POST /v1/ask`; without it `ask` answers 503 (uncharged). */
  ANTHROPIC_API_KEY: envFields.anthropicApiKey().optional(),
  /** Read single agents and keys from the chain when the indexer is down, and recompute badges locally. */
  REGISTRY_READS: onOff('on'),
  /** Refresh the hosted check-badge in the background. */
  HOSTED_BADGE_REFRESH: onOff('on'),
  BADGE_TTL_MS: envFields.int(1_000, 86_400_000, 300_000),
  /** Per tab or exact payer: `ask` model calls regained per minute, and calls allowed at once (the edge answers 429 beyond). */
  ASK_LIMIT_PER_MINUTE: envFields.int(1, 6_000, 6),
  ASK_BURST: envFields.int(1, 1_000, 10),
  GRPC_HOST: z.string().min(1).default(TESTNET_GRPC_HOST),
  GRPC_PORT: envFields.int(1, 65_535, TESTNET_GRPC_PORT),
  LOG_LEVEL: envFields.logLevel(),
};

export type MeterEnv = ReturnType<typeof loadMeterEnv>;

/** Reads and checks the environment. Throws `EnvError` naming each bad variable. */
export function loadMeterEnv(env: Readonly<Record<string, string | undefined>> = process.env) {
  const e = loadEnv(meterEnvShape, env);
  let bureau;
  try {
    bureau = parseContractAddress(e.BUREAU);
  } catch {
    throw new Error('invalid configuration: BUREAU: expected <index,subindex>');
  }
  if ((e.CARDS_DIR === undefined) !== (e.CARD_SHA256 === undefined)) {
    throw new Error('invalid configuration: CARDS_DIR and CARD_SHA256 go together');
  }
  if (e.PORT === e.API_PORT) throw new Error('invalid configuration: PORT and API_PORT must differ');
  return { ...e, bureau };
}
