/**
 * Configuration: the environment (parsed strictly with zod, failing closed) and the policy every
 * route enforces.
 */
import { isAbsolute } from 'node:path';
import { contractAddress, TESTNET_CAIP2, testnetGenesis, type ContractAddress } from '@opentab/codec';
import { z } from 'zod';
import { parseMicro } from './cost.js';

/** The limits and allow-lists the routes enforce. Amounts are bigint micro units. */
export interface Policy {
  /** CAIP-2 network id this facilitator serves (testnet). */
  readonly network: string;
  /** Genesis hash that every ccd-tab/v1 message must name. */
  readonly genesis: Uint8Array;
  /** The allow-listed tab_bureau instance. */
  readonly bureau: ContractAddress;
  /** Most total energy (NRG) one sponsored or relayed transaction may reserve. */
  readonly energyCap: bigint;
  /** Execution energy is set to (or may be at most) the dry run plus this percentage. */
  readonly energyMarginPct: number;
  /** Extra NRG a client-built transaction may carry over dry run + margin (its own dry run may differ). */
  readonly energySlack: bigint;
  /** Latest accepted transaction expiry, seconds from now. */
  readonly maxExpirySeconds: number;
  /** Expiry of transactions the facilitator builds (Browser Wallet builds, relay). */
  readonly buildExpirySeconds: number;
  /** Daily sponsorship budget per owner, microEUR. */
  readonly ownerDailyMicroEur: bigint;
  /** Daily cap on everything the sponsor pays, microEUR. */
  readonly sponsorDailyMicroEur: bigint;
  /** Daily cap on everything the relay account pays, microEUR. */
  readonly relayDailyMicroEur: bigint;
  /** Sponsor or relay balance below this raises the low-float alarm, microCCD. */
  readonly lowFloatMicroCcd: bigint;
  /** PLT token ids accepted for x402 exact; empty means CCD only. */
  readonly pltAllowList: readonly string[];
  /** Whether x402 exact payments must carry a payment-identifier. */
  readonly requirePaymentId: boolean;
  readonly finalizationTimeoutMs: number;
  /** Most requests running or waiting per payer. */
  readonly maxQueueDepth: number;
}

/** Defaults for everything but the bureau. */
export function defaultPolicy(bureau: ContractAddress): Policy {
  return {
    network: TESTNET_CAIP2,
    genesis: testnetGenesis(),
    bureau,
    energyCap: 25_000n,
    energyMarginPct: 20,
    energySlack: 1_000n,
    maxExpirySeconds: 600,
    buildExpirySeconds: 300,
    ownerDailyMicroEur: 500_000n,
    sponsorDailyMicroEur: 20_000_000n,
    relayDailyMicroEur: 5_000_000n,
    lowFloatMicroCcd: 200_000_000n,
    pltAllowList: [],
    requirePaymentId: true,
    finalizationTimeoutMs: 60_000,
    maxQueueDepth: 8,
  };
}

/** Everything `main.ts` needs to start the service. */
export interface ServiceConfig {
  readonly port: number;
  readonly host: string;
  readonly grpc: { readonly host: string; readonly port: number; readonly tls: boolean; readonly timeoutMs: number };
  readonly databaseUrl: string;
  readonly sponsorKeyFile: string;
  readonly relayKeyFile: string;
  readonly bodyLimitBytes: number;
  /** Bearer token tab-gate uses for POST /ledger/paid-calls; the route is off when null. */
  readonly reportToken: string | null;
  /** Web app origins allowed to call /sponsor/build and /sponsor/submit from the browser. */
  readonly corsOrigins: readonly string[];
  readonly policy: Policy;
}

const u64 = z.string().regex(/^\d{1,20}$/).transform(BigInt).refine((v) => v < 1n << 64n, 'out of u64 range');
const euro = z.string().transform((v, ctx) => {
  try {
    return parseMicro(v);
  } catch (e) {
    ctx.addIssue({ code: 'custom', message: e instanceof Error ? e.message : String(e) });
    return z.NEVER;
  }
});
const keyPath = z.string().refine(isAbsolute, 'must be an absolute path (outside the repository)');
const bool = z.enum(['true', 'false']).transform((v) => v === 'true');
const int = (min: number, max: number) => z.coerce.number().int().min(min).max(max);

const envSchema = z.object({
  PORT: int(1, 65535).default(8402),
  HOST: z.string().min(1).default('0.0.0.0'),
  GRPC_HOST: z.string().min(1).default('grpc.testnet.concordium.com'),
  GRPC_PORT: int(1, 65535).default(20000),
  GRPC_TLS: bool.default(true),
  GRPC_TIMEOUT_MS: int(1000, 120_000).default(15_000),
  DATABASE_URL: z.string().regex(/^postgres(ql)?:\/\//, 'must be a postgres:// URL'),
  BUREAU_INDEX: u64,
  BUREAU_SUBINDEX: u64.default(0n),
  SPONSOR_KEY_FILE: keyPath,
  RELAY_KEY_FILE: keyPath,
  ENERGY_CAP: u64.default(25_000n),
  ENERGY_MARGIN_PCT: int(0, 100).default(20),
  ENERGY_SLACK: u64.default(1_000n),
  MAX_EXPIRY_SECONDS: int(30, 600).default(600),
  BUILD_EXPIRY_SECONDS: int(30, 600).default(300),
  OWNER_DAILY_BUDGET_EUR: euro.default(500_000n),
  SPONSOR_DAILY_CAP_EUR: euro.default(20_000_000n),
  RELAY_DAILY_CAP_EUR: euro.default(5_000_000n),
  LOW_FLOAT_CCD: euro.default(200_000_000n),
  PLT_ALLOWLIST: z
    .string()
    .default('')
    .transform((v) => v.split(',').map((s) => s.trim()).filter((s) => s.length > 0))
    .pipe(z.array(z.string().regex(/^[A-Za-z0-9.%-]{1,128}$/))),
  REQUIRE_PAYMENT_ID: bool.default(true),
  FINALIZATION_TIMEOUT_MS: int(5_000, 300_000).default(60_000),
  MAX_QUEUE_DEPTH: int(1, 64).default(8),
  BODY_LIMIT_BYTES: int(1024, 1_048_576).default(32_768),
  REPORT_TOKEN: z.string().min(32).optional(),
  CORS_ORIGINS: z
    .string()
    .default('')
    .transform((v) => v.split(',').map((s) => s.trim()).filter((s) => s.length > 0))
    .pipe(z.array(z.string().regex(/^https?:\/\/[^/\s]+$/, 'must be a bare origin such as https://app.opentab.example'))),
});

/** Parses the environment; throws with every invalid variable listed. */
export function loadConfig(env: NodeJS.ProcessEnv): ServiceConfig {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`invalid configuration: ${issues}`);
  }
  const e = parsed.data;
  const bureau = contractAddress(e.BUREAU_INDEX, e.BUREAU_SUBINDEX);
  return {
    port: e.PORT,
    host: e.HOST,
    grpc: { host: e.GRPC_HOST, port: e.GRPC_PORT, tls: e.GRPC_TLS, timeoutMs: e.GRPC_TIMEOUT_MS },
    databaseUrl: e.DATABASE_URL,
    sponsorKeyFile: e.SPONSOR_KEY_FILE,
    relayKeyFile: e.RELAY_KEY_FILE,
    bodyLimitBytes: e.BODY_LIMIT_BYTES,
    reportToken: e.REPORT_TOKEN ?? null,
    corsOrigins: e.CORS_ORIGINS,
    policy: {
      ...defaultPolicy(bureau),
      energyCap: e.ENERGY_CAP,
      energyMarginPct: e.ENERGY_MARGIN_PCT,
      energySlack: e.ENERGY_SLACK,
      maxExpirySeconds: e.MAX_EXPIRY_SECONDS,
      buildExpirySeconds: e.BUILD_EXPIRY_SECONDS,
      ownerDailyMicroEur: e.OWNER_DAILY_BUDGET_EUR,
      sponsorDailyMicroEur: e.SPONSOR_DAILY_CAP_EUR,
      relayDailyMicroEur: e.RELAY_DAILY_CAP_EUR,
      lowFloatMicroCcd: e.LOW_FLOAT_CCD,
      pltAllowList: e.PLT_ALLOWLIST,
      requirePaymentId: e.REQUIRE_PAYMENT_ID,
      finalizationTimeoutMs: e.FINALIZATION_TIMEOUT_MS,
      maxQueueDepth: e.MAX_QUEUE_DEPTH,
    },
  };
}
