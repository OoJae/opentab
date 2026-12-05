/**
 * Environment configuration of the Bureau agent. Values are validated at start; errors name the
 * variable, never its value.
 */
import { BadgeParamsSchema, type BadgeParams, EnvError, envFields, loadEnv, type LogLevel } from '@opentab/agent-kit';
import { type ContractAddress, parseContractAddress } from '@opentab/codec';
import { onRailway, type ProxyMode, proxyModeOf } from '@opentab/indexer-client';
import { TESTNET_GRPC_HOST, TESTNET_GRPC_PORT } from '@opentab/registry';
import { z } from 'zod';
import { DEFAULT_DRP_ANCHOR_ACCOUNT, DEFAULT_DRP_NONCE_DB, type DrpAnchorConfig } from './drp.js';

export interface BureauConfig {
  readonly port: number;
  readonly publicBaseUrl: string;
  readonly indexerUrl: string;
  readonly bureau: ContractAddress;
  readonly grpc: { readonly host: string; readonly port: number };
  /** Set when model drafts are on (`LLM_DRAFTS=on`). */
  readonly anthropicApiKey: string | null;
  readonly draftsPerHour: number;
  readonly draftsPerClientPerHour: number;
  readonly reviewsPerHour: number;
  readonly reviewsPerClientPerHour: number;
  /**
   * How the client of a request is found (`TRUST_PROXY`: railway, last-hop, true, false; unset:
   * railway on Railway, where the edge sets X-Real-IP, else off).
   */
  readonly proxyMode: ProxyMode;
  /** Bearer token of the operator-only memo route; the route is off without it. */
  readonly operatorToken: string | null;
  readonly badge: BadgeParams | null;
  /** Onboarding's card directory and the pinned card's hash; null: the development card. */
  readonly cards: { readonly dir: string; readonly sha256: string } | null;
  readonly patternMinAccounts: number;
  /** The SQLite file of DRP-1's single-use nonces, or null when `DRP_NONCE_DB=memory`. */
  readonly drpNonceDb: string | null;
  /** The DRP-1 anchor account and its key file, or null when packs are not anchored. */
  readonly drpAnchor: DrpAnchorConfig | null;
  readonly logLevel: LogLevel;
}

const shape = {
  PORT: envFields.port(8080),
  PUBLIC_BASE_URL: envFields.publicBaseUrl(),
  INDEXER_URL: envFields.serviceUrl(),
  BUREAU: z.string().max(64).default('<13064,0>'),
  GRPC_HOST: z.string().min(1).max(255).default(TESTNET_GRPC_HOST),
  GRPC_PORT: envFields.int(1, 65_535, TESTNET_GRPC_PORT),
  LLM_DRAFTS: z.enum(['on', 'off']).default('off'),
  ANTHROPIC_API_KEY: envFields.anthropicApiKey().optional(),
  DRAFTS_PER_HOUR: envFields.int(0, 10_000, 30),
  DRAFTS_PER_CLIENT_PER_HOUR: envFields.int(0, 10_000, 2),
  REVIEWS_PER_HOUR: envFields.int(1, 100_000, 120),
  REVIEWS_PER_CLIENT_PER_HOUR: envFields.int(1, 10_000, 5),
  TRUST_PROXY: z.enum(['railway', 'last-hop', 'true', 'false', '1', '0']).optional(),
  OPERATOR_TOKEN: z.string().min(32, 'at least 32 characters').max(512).optional(),
  BADGE_PARAMS: z.string().max(16_384).optional(),
  CARDS_DIR: envFields.cardsDir(),
  CARD_SHA256: envFields.cardSha256(),
  DRP_PATTERN_MIN_ACCOUNTS: envFields.int(2, 1_000, 2),
  DRP_NONCE_DB: z.string().min(1).max(4_096).default(DEFAULT_DRP_NONCE_DB),
  DRP_ANCHOR_KEY_FILE: z.string().min(1).max(4_096).optional(),
  DRP_ANCHOR_ACCOUNT: z
    .string()
    .regex(/^[1-9A-HJ-NP-Za-km-z]{50}$/, 'expected a base58 account address')
    .default(DEFAULT_DRP_ANCHOR_ACCOUNT),
  LOG_LEVEL: envFields.logLevel(),
};

/** Reads the configuration from `env`. Throws {@link EnvError}. */
export function loadBureauConfig(env: Readonly<Record<string, string | undefined>> = process.env): BureauConfig {
  const e = loadEnv(shape, env);
  const problems: { variable: string; message: string }[] = [];
  let bureau: ContractAddress = { index: 0n, subindex: 0n };
  try {
    bureau = parseContractAddress(e.BUREAU);
  } catch {
    problems.push({ variable: 'BUREAU', message: 'expected <index,subindex>' });
  }
  if (e.LLM_DRAFTS === 'on' && e.ANTHROPIC_API_KEY === undefined) problems.push({ variable: 'ANTHROPIC_API_KEY', message: 'required when LLM_DRAFTS=on' });
  let badge: BadgeParams | null = null;
  if (e.BADGE_PARAMS !== undefined) {
    let json: unknown;
    try {
      json = JSON.parse(e.BADGE_PARAMS);
    } catch {
      json = undefined;
    }
    const parsed = BadgeParamsSchema.safeParse(json);
    if (parsed.success) badge = parsed.data;
    else problems.push({ variable: 'BADGE_PARAMS', message: 'expected the JSON badge block from build_agent_badge' });
  }
  if ((e.CARDS_DIR === undefined) !== (e.CARD_SHA256 === undefined)) problems.push({ variable: 'CARDS_DIR', message: 'CARDS_DIR and CARD_SHA256 go together' });
  if (problems.length > 0) throw new EnvError(problems);
  return {
    port: e.PORT,
    publicBaseUrl: e.PUBLIC_BASE_URL,
    indexerUrl: e.INDEXER_URL,
    bureau,
    grpc: { host: e.GRPC_HOST, port: e.GRPC_PORT },
    anthropicApiKey: e.LLM_DRAFTS === 'on' ? (e.ANTHROPIC_API_KEY ?? null) : null,
    draftsPerHour: e.DRAFTS_PER_HOUR,
    draftsPerClientPerHour: e.DRAFTS_PER_CLIENT_PER_HOUR,
    reviewsPerHour: e.REVIEWS_PER_HOUR,
    reviewsPerClientPerHour: e.REVIEWS_PER_CLIENT_PER_HOUR,
    proxyMode: proxyModeOf(e.TRUST_PROXY, env, onRailway(env) ? 'railway' : 'off'),
    operatorToken: e.OPERATOR_TOKEN ?? null,
    badge,
    cards: e.CARDS_DIR !== undefined && e.CARD_SHA256 !== undefined ? { dir: e.CARDS_DIR, sha256: e.CARD_SHA256 } : null,
    patternMinAccounts: e.DRP_PATTERN_MIN_ACCOUNTS,
    drpNonceDb: e.DRP_NONCE_DB === 'memory' ? null : e.DRP_NONCE_DB,
    drpAnchor: e.DRP_ANCHOR_KEY_FILE === undefined ? null : { keyFile: e.DRP_ANCHOR_KEY_FILE, account: e.DRP_ANCHOR_ACCOUNT },
    logLevel: e.LOG_LEVEL,
  };
}
