/**
 * Server configuration from the environment. Every public URL comes from here, so one build serves
 * any domain. Invalid configuration stops the process before it listens.
 */
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { type RuntimeConfig, runtimeConfigSchema } from '../src/runtimeConfig.js';

export interface ServerConfig {
  /** TCP port (Railway sets PORT). */
  readonly port: number;
  readonly host: string;
  /** Directory of the Vite build output. */
  readonly distDir: string;
  /** Directory of the run records served under `/evidence/` (server/evidence.ts). */
  readonly evidenceDir: string;
  /** Directory of the CI agent cards served under `/ci/cards/` (server/ciCards.ts). */
  readonly ciCardsDir: string;
  /** Served as `/config.json`. */
  readonly runtime: RuntimeConfig;
}

/** The default build output: `apps/web/dist`, next to this package. */
export const DEFAULT_DIST_DIR = fileURLToPath(new URL('../dist', import.meta.url));

/** The default run records: the repository's e2e/runs (the image holds the whole repository). */
export const DEFAULT_EVIDENCE_DIR = fileURLToPath(new URL('../../../e2e/runs', import.meta.url));

/** The default CI agent cards: the repository's e2e/testnet/cards (the image holds the whole repository). */
export const DEFAULT_CI_CARDS_DIR = fileURLToPath(new URL('../../../e2e/testnet/cards', import.meta.url));

/** The public testnet node, over gRPC-web (the CLI's default node, OPENTAB_GRPC_HOST/PORT). */
export const DEFAULT_NODE_URL = 'https://grpc.testnet.concordium.com:20000';

const envSchema = z.object({
  PORT: z
    .string()
    .regex(/^[0-9]{1,5}$/, 'PORT must be a port number')
    .transform(Number)
    .refine((n) => n > 0 && n < 65536, 'PORT must be 1..65535')
    .default(8080),
  HOST: z.string().min(1).max(255).default('0.0.0.0'),
  DIST_DIR: z.string().min(1).max(4096).optional(),
  EVIDENCE_DIR: z.string().min(1).max(4096).optional(),
  CI_CARDS_DIR: z.string().min(1).max(4096).optional(),
  NETWORK: z.literal('testnet', { error: 'NETWORK must be testnet' }).default('testnet'),
  INDEXER_URL: z.string({ error: 'INDEXER_URL is required' }),
  FACILITATOR_URL: z.string({ error: 'FACILITATOR_URL is required' }),
  VERIFIER_URL: z.string({ error: 'VERIFIER_URL is required' }),
  BUREAU_INDEX: z.string({ error: 'BUREAU_INDEX is required' }),
  EVIDENCE_URL: z.string().optional(),
  NODE_URL: z.string().default(DEFAULT_NODE_URL),
  SCOUT_URL: z.string().optional(),
});

/** Thrown for an unusable environment; the message names the variables but never their values. */
export class ConfigError extends Error {
  override readonly name = 'ConfigError';
}

const RUNTIME_ENV_NAMES: Readonly<Record<keyof RuntimeConfig, string>> = {
  network: 'NETWORK',
  indexerUrl: 'INDEXER_URL',
  facilitatorUrl: 'FACILITATOR_URL',
  verifierUrl: 'VERIFIER_URL',
  bureauIndex: 'BUREAU_INDEX',
  evidenceUrl: 'EVIDENCE_URL',
  nodeUrl: 'NODE_URL',
  scoutUrl: 'SCOUT_URL',
};

/** Reads and validates the environment. Empty strings count as unset. */
export function loadServerConfig(env: Readonly<Record<string, string | undefined>>): ServerConfig {
  const cleaned = Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined && v.trim() !== ''));
  const parsed = envSchema.safeParse(cleaned);
  if (!parsed.success) {
    throw new ConfigError(`invalid environment: ${parsed.error.issues.map((i) => i.message).join('; ')}`);
  }
  const e = parsed.data;
  const runtime = runtimeConfigSchema.safeParse({
    network: e.NETWORK,
    indexerUrl: e.INDEXER_URL.trim(),
    facilitatorUrl: e.FACILITATOR_URL.trim(),
    verifierUrl: e.VERIFIER_URL.trim(),
    bureauIndex: e.BUREAU_INDEX.trim(),
    evidenceUrl: e.EVIDENCE_URL?.trim() ?? null,
    nodeUrl: e.NODE_URL.trim(),
    scoutUrl: e.SCOUT_URL?.trim() ?? null,
  });
  if (!runtime.success) {
    const names = runtime.error.issues.map((i) => {
      const key = i.path[0];
      return typeof key === 'string' && key in RUNTIME_ENV_NAMES ? `${RUNTIME_ENV_NAMES[key as keyof RuntimeConfig]}: ${i.message}` : i.message;
    });
    throw new ConfigError(`invalid environment: ${names.join('; ')}`);
  }
  return {
    port: e.PORT,
    host: e.HOST,
    distDir: e.DIST_DIR ?? DEFAULT_DIST_DIR,
    evidenceDir: e.EVIDENCE_DIR ?? DEFAULT_EVIDENCE_DIR,
    ciCardsDir: e.CI_CARDS_DIR ?? DEFAULT_CI_CARDS_DIR,
    runtime: runtime.data,
  };
}

/** The distinct origins the browser may call (CSP `connect-src`), from the runtime configuration. */
export function connectOrigins(runtime: RuntimeConfig): string[] {
  const urls = [runtime.indexerUrl, runtime.facilitatorUrl, runtime.verifierUrl, runtime.evidenceUrl, runtime.nodeUrl, runtime.scoutUrl];
  const origins = new Set<string>();
  for (const u of urls) {
    if (u === null || u.startsWith('/')) continue;
    origins.add(new URL(u).origin);
  }
  return [...origins].sort();
}
