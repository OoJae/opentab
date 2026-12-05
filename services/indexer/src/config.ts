/**
 * Configuration from the environment (.env.example lists every variable). Public URLs and origins
 * come only from here; nothing is hardcoded to a domain.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isAccountAddress } from '@opentab/codec';
import { type ProxyMode, proxyModeOf } from '@opentab/indexer-client';
import { z } from 'zod';
import type { ContractRef } from './chain/types.js';
import { labelled, parseProvenance, type Provenance } from './provenance.js';

const REPO = join(import.meta.dirname, '..', '..', '..');

const bool = z.enum(['true', 'false', '1', '0']).transform((v) => v === 'true' || v === '1');
const int = (min: number, max: number) => z.coerce.number().int().min(min).max(max);
const u64 = z.string().regex(/^(0|[1-9][0-9]{0,19})$/).transform((v) => BigInt(v));
const csv = z
  .string()
  .default('')
  .transform((v) => v.split(',').map((s) => s.trim()).filter((s) => s.length > 0));
const httpUrl = z.url({ protocol: /^https?$/ });

const envSchema = z.object({
  PORT: int(1, 65_535).default(8080),
  HOST: z.string().default('0.0.0.0'),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  DATABASE_URL: z.string().min(1),
  GRPC_HOST: z.string().default('grpc.testnet.concordium.com'),
  GRPC_PORT: int(1, 65_535).default(20_000),
  GRPC_TLS: bool.default(true),
  GRPC_TIMEOUT_MS: int(1_000, 120_000).default(30_000),
  DEPLOYMENT_PATH: z.string().default(join(REPO, 'docs', 'deployments', 'testnet.json')),
  PROVENANCE_PATH: z.string().default(join(REPO, 'docs', 'provenance.md')),
  // Empty or unset: the module is read and shown, not checked.
  EXPECTED_BUREAU_MODULE: z
    .string()
    .regex(/^(|[0-9a-f]{64})$/, 'must be the 64 lowercase hex characters of a module reference')
    .default('')
    .transform((v) => (v === '' ? null : v)),
  BUREAU_MODULE_CHECK_SECONDS: int(10, 3_600).default(60),
  BUREAU_START_HEIGHT: u64.optional(),
  CIS8_START_HEIGHT: u64.optional(),
  SPONSOR_ACCOUNTS: csv,
  NOTARY_WALLET: z.string().optional(),
  ANCHOR_KEY_FILE: z.string().optional(),
  ANCHOR_ACCOUNT: z.string().optional(),
  ANCHOR_DELAY_MINUTES: int(0, 720).default(10),
  HOSTED_INDEXER_URL: z.string().default('https://agent-registry-indexer.concordium.com'),
  LOCAL_BADGES: bool.default(true),
  HOSTED_BADGES: bool.default(true),
  BADGE_TTL_MINUTES: int(1, 100_000).default(360),
  HOSTED_BADGE_TTL_MINUTES: int(1, 100_000).default(1_440),
  BADGE_READS_PER_SECOND: z.coerce.number().positive().max(50).default(1),
  BADGE_READ_CONCURRENCY: int(1, 8).default(1),
  FACILITATOR_URL: httpUrl.optional(),
  TAB_GATE_URLS: csv,
  METRICS_SCRAPE_SECONDS: int(10, 3_600).default(60),
  CORS_ORIGINS: csv,
  // railway | last-hop | true | false | 1 | 0 (src/http/app.ts; @opentab/indexer-client clientAddress).
  TRUST_PROXY: z.enum(['railway', 'last-hop', 'true', 'false', '1', '0']).default('false'),
  RATE_LIMIT_PER_MINUTE: int(1, 100_000).default(300),
  PRIVATE_RATE_LIMIT_PER_MINUTE: int(1, 1_000_000).default(3_000),
  REVIEWS_PER_HOUR: int(1, 1_000).default(5),
  REVIEW_WEBHOOK_URL: httpUrl.optional(),
  LIVE_TX_LOOKUP: bool.default(true),
  LIVE_TX_PER_CLIENT_PER_MINUTE: int(1, 10_000).default(20),
  LIVE_TX_READS_PER_SECOND: z.coerce.number().positive().max(50).default(1),
  LIVE_TX_MAX_PENDING: int(1, 64).default(4),
  FOLLOWER_STALE_SECONDS: int(10, 3_600).default(90),
  CHAIN_READS_PER_SECOND: z.coerce.number().min(0).max(100).default(6.5),
  FOLLOW_CONCURRENCY: int(1, 32).default(4),
  FOLLOW_WINDOW: int(1, 10_000).default(64),
  FOLLOW_POLL_MS: int(250, 60_000).default(2_000),
  BOOTSTRAP_CONCURRENCY: int(1, 16).default(4),
  BACKFILL_CONCURRENCY: int(1, 16).default(2),
  SSE_MAX_CLIENTS: int(1, 10_000).default(200),
  SSE_MAX_PER_CLIENT: int(1, 10_000).default(5),
  SSE_BUFFER: int(8, 10_000).default(256),
  SSE_HEARTBEAT_MS: int(1_000, 120_000).default(15_000),
});

const deploymentSchema = z.object({
  network: z.literal('testnet'),
  instance: z.object({ index: z.string().regex(/^\d+$/), subindex: z.string().regex(/^\d+$/) }),
  initTx: z.string().regex(/^[0-9a-f]{64}$/),
});

export interface Config {
  readonly port: number;
  readonly host: string;
  readonly logLevel: 'debug' | 'info' | 'warn' | 'error';
  readonly databaseUrl: string;
  readonly grpc: { readonly host: string; readonly port: number; readonly tls: boolean; readonly timeoutMs: number };
  readonly bureau: ContractRef;
  readonly bureauInitTx: string;
  /** The module tab_bureau must run (`EXPECTED_BUREAU_MODULE`); null: not checked. */
  readonly expectedBureauModule: string | null;
  readonly bureauModuleCheckMs: number;
  readonly bureauStartHeight: bigint | null;
  readonly cis8StartHeight: bigint | null;
  readonly provenance: Provenance;
  readonly sponsors: readonly string[];
  /** The CI accounts: provenance labels starting `CI_` (the nightly end-to-end run, CI's badge repairs). */
  readonly ciAccounts: readonly string[];
  readonly notaryWallet: string | null;
  readonly anchor: { readonly keyFile: string | null; readonly account: string | null; readonly delayMs: number };
  readonly hostedIndexerUrl: string | null;
  readonly badges: {
    readonly local: boolean;
    readonly hosted: boolean;
    readonly ttlMs: number;
    readonly hostedTtlMs: number;
    /** Node reads of local badge checks: started per second and in flight at once (src/badges/registryPort.ts). */
    readonly readsPerSecond: number;
    readonly readConcurrency: number;
  };
  readonly facilitatorUrl: string | null;
  readonly tabGateUrls: readonly string[];
  readonly metricsScrapeMs: number;
  readonly corsOrigins: readonly string[];
  /** How the client of a request is found (`TRUST_PROXY`; README "Clients and limits"). */
  readonly proxyMode: ProxyMode;
  /** Whether request headers name the client at all (`proxyMode` is not `off`). */
  readonly trustProxy: boolean;
  readonly rateLimitPerMinute: number;
  /** Requests per minute for each caller on Railway's private network (`railway` mode). */
  readonly privateRateLimitPerMinute: number;
  readonly reviewsPerHour: number;
  /** Receives an id-only POST for each new review request; null: none. */
  readonly reviewWebhookUrl: string | null;
  readonly liveTxLookup: boolean;
  /** Live transaction lookups: per client per minute, node reads started per second, lookups in flight or queued. */
  readonly liveTx: { readonly perClientPerMinute: number; readonly readsPerSecond: number; readonly maxPending: number };
  /** `/healthz` is degraded when the node has not answered the follower's tip read for this long. */
  readonly followerStaleMs: number;
  /**
   * Node reads started per second by every job together (follower, backfill, checks, badge reads),
   * evenly spaced; 0: no limit (src/chain/retry.ts, README "Catch-up speed").
   */
  readonly chainReadsPerSecond: number;
  readonly follow: { readonly concurrency: number; readonly window: number; readonly pollMs: number };
  readonly bootstrapConcurrency: number;
  readonly backfillConcurrency: number;
  readonly sse: { readonly maxClients: number; readonly maxPerClient: number; readonly buffer: number; readonly heartbeatMs: number };
}

function account(v: string, what: string): string {
  if (!isAccountAddress(v)) throw new Error(`${what} is not a base58 account address`);
  return v;
}

function origin(v: string): string {
  const u = new URL(v);
  if ((u.protocol !== 'https:' && u.protocol !== 'http:') || u.origin !== v.replace(/\/+$/, '')) {
    throw new Error(`CORS_ORIGINS entries must be bare origins such as https://opentab.example, got ${v}`);
  }
  return u.origin;
}

/** Parses the environment; `readFile` is injectable for tests. */
export function loadConfig(env: NodeJS.ProcessEnv, readFile: (path: string) => string = (p) => readFileSync(p, 'utf8')): Config {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    throw new Error(`invalid configuration: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
  }
  const e = parsed.data;
  const deployment = deploymentSchema.parse(JSON.parse(readFile(e.DEPLOYMENT_PATH)));
  const provenance = parseProvenance(readFile(e.PROVENANCE_PATH));
  const sponsors = e.SPONSOR_ACCOUNTS.length > 0 ? e.SPONSOR_ACCOUNTS.map((a) => account(a, 'SPONSOR_ACCOUNTS')) : labelled(provenance, 'SPONSOR');
  const notary = e.NOTARY_WALLET ?? provenance.accounts.get('W_notary') ?? null;
  const anchorAccount = e.ANCHOR_ACCOUNT ?? provenance.accounts.get('ANCHOR') ?? null;
  const proxyMode = proxyModeOf(e.TRUST_PROXY, env, 'off');
  return {
    port: e.PORT,
    host: e.HOST,
    logLevel: e.LOG_LEVEL,
    databaseUrl: e.DATABASE_URL,
    grpc: { host: e.GRPC_HOST, port: e.GRPC_PORT, tls: e.GRPC_TLS, timeoutMs: e.GRPC_TIMEOUT_MS },
    bureau: { index: BigInt(deployment.instance.index), subindex: BigInt(deployment.instance.subindex) },
    bureauInitTx: deployment.initTx,
    expectedBureauModule: e.EXPECTED_BUREAU_MODULE,
    bureauModuleCheckMs: e.BUREAU_MODULE_CHECK_SECONDS * 1_000,
    bureauStartHeight: e.BUREAU_START_HEIGHT ?? null,
    cis8StartHeight: e.CIS8_START_HEIGHT ?? null,
    provenance,
    sponsors,
    ciAccounts: labelled(provenance, 'CI_'),
    notaryWallet: notary === null ? null : account(notary, 'NOTARY_WALLET'),
    anchor: {
      keyFile: e.ANCHOR_KEY_FILE ?? null,
      account: anchorAccount === null ? null : account(anchorAccount, 'ANCHOR_ACCOUNT'),
      delayMs: e.ANCHOR_DELAY_MINUTES * 60_000,
    },
    hostedIndexerUrl: e.HOSTED_INDEXER_URL === '' ? null : e.HOSTED_INDEXER_URL,
    badges: {
      local: e.LOCAL_BADGES,
      hosted: e.HOSTED_BADGES,
      ttlMs: e.BADGE_TTL_MINUTES * 60_000,
      hostedTtlMs: e.HOSTED_BADGE_TTL_MINUTES * 60_000,
      readsPerSecond: e.BADGE_READS_PER_SECOND,
      readConcurrency: e.BADGE_READ_CONCURRENCY,
    },
    facilitatorUrl: e.FACILITATOR_URL ?? null,
    tabGateUrls: e.TAB_GATE_URLS.map((u) => httpUrl.parse(u)),
    metricsScrapeMs: e.METRICS_SCRAPE_SECONDS * 1_000,
    corsOrigins: e.CORS_ORIGINS.map(origin),
    proxyMode,
    trustProxy: proxyMode !== 'off',
    rateLimitPerMinute: e.RATE_LIMIT_PER_MINUTE,
    privateRateLimitPerMinute: e.PRIVATE_RATE_LIMIT_PER_MINUTE,
    reviewsPerHour: e.REVIEWS_PER_HOUR,
    reviewWebhookUrl: e.REVIEW_WEBHOOK_URL ?? null,
    liveTxLookup: e.LIVE_TX_LOOKUP,
    liveTx: { perClientPerMinute: e.LIVE_TX_PER_CLIENT_PER_MINUTE, readsPerSecond: e.LIVE_TX_READS_PER_SECOND, maxPending: e.LIVE_TX_MAX_PENDING },
    followerStaleMs: e.FOLLOWER_STALE_SECONDS * 1_000,
    chainReadsPerSecond: e.CHAIN_READS_PER_SECOND,
    follow: { concurrency: e.FOLLOW_CONCURRENCY, window: e.FOLLOW_WINDOW, pollMs: e.FOLLOW_POLL_MS },
    bootstrapConcurrency: e.BOOTSTRAP_CONCURRENCY,
    backfillConcurrency: e.BACKFILL_CONCURRENCY,
    sse: { maxClients: e.SSE_MAX_CLIENTS, maxPerClient: e.SSE_MAX_PER_CLIENT, buffer: e.SSE_BUFFER, heartbeatMs: e.SSE_HEARTBEAT_MS },
  };
}
