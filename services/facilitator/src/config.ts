/**
 * Configuration: the environment (parsed strictly with zod, failing closed) and the policy every
 * route enforces.
 */
import { isAbsolute } from 'node:path';
import { contractAddress, isAccountAddress, TESTNET_CAIP2, testnetGenesis, type ContractAddress } from '@opentab/codec';
import { z } from 'zod';
import { parseMicro } from './cost.js';
import { proxyModeOf, type ProxyMode } from './http/clientAddress.js';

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
  /**
   * Daily budget per owner account (every alias of it) in each pool (`/redeem`, the other
   * sponsored kinds, relayed reports), microEUR.
   */
  readonly ownerDailyMicroEur: bigint;
  /** Daily cap on everything the sponsor pays, microEUR. */
  readonly sponsorDailyMicroEur: bigint;
  /**
   * The part of {@link sponsorDailyMicroEur} only `/redeem` may use, microEUR: the other sponsored
   * kinds (x402 exact, `/sponsor/submit`, `/sponsor/build`) stop at the cap less this.
   */
  readonly redeemReservedDailyMicroEur: bigint;
  /** Daily cap on everything the relay account pays, microEUR. */
  readonly relayDailyMicroEur: bigint;
  /**
   * Daily cap on relayed `pruneExpired`, microEUR. It is part of {@link relayDailyMicroEur}: relayed
   * reports stop at the relay cap less this, so prunes can never use up what reports need.
   */
  readonly pruneDailyMicroEur: bigint;
  /**
   * Daily budget of relayed reports per seller owner account (every alias of it), microEUR. It is
   * kept well below the report cap (at most half of the part open to every seller), so one seller
   * owner cannot use up the reports of all the others.
   */
  readonly relayOwnerDailyMicroEur: bigint;
  /**
   * Seller owner accounts whose reports may use {@link relayReservedDailyMicroEur}, the part of the
   * report cap other owners cannot reach (the operator's own sellers). They keep the
   * {@link ownerDailyMicroEur} budget instead of {@link relayOwnerDailyMicroEur}.
   */
  readonly relayReservedOwners: readonly string[];
  /**
   * The part of the report cap (the relay cap less the prune cap) only {@link relayReservedOwners}
   * may use, microEUR: every other owner's reports stop at the report cap less this. Unused when
   * the list is empty.
   */
  readonly relayReservedDailyMicroEur: bigint;
  /** Smallest x402 exact CCD payment sponsored, microCCD. */
  readonly minExactMicroCcd: bigint;
  /**
   * An x402 exact transfer's total energy may be at most this many times what the same transfer
   * costs at the SDK's execution energy for its type (signatures and size included).
   */
  readonly exactEnergyMultiple: bigint;
  /**
   * A reservation another process wrote is released as abandoned only once it has not changed for
   * this long, ms: during a deploy the previous process keeps serving, and may be about to send it.
   */
  readonly recoveryGraceMs: number;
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
    redeemReservedDailyMicroEur: 8_000_000n,
    relayDailyMicroEur: 5_000_000n,
    pruneDailyMicroEur: 250_000n,
    relayOwnerDailyMicroEur: 500_000n,
    relayReservedOwners: [],
    relayReservedDailyMicroEur: 2_000_000n,
    minExactMicroCcd: 50_000n,
    exactEnergyMultiple: 2n,
    recoveryGraceMs: 120_000,
    lowFloatMicroCcd: 200_000_000n,
    pltAllowList: [],
    requirePaymentId: true,
    finalizationTimeoutMs: 60_000,
    maxQueueDepth: 8,
  };
}

/** Per-client request limits (token buckets); a rate of 0 turns that limit off. */
export interface ClientLimits {
  /** Where a request's client address comes from (http/clientAddress.ts). */
  readonly proxyMode: ProxyMode;
  /** Requests per minute per client on every POST route and /healthz. */
  readonly perMinute: number;
  readonly burst: number;
  /** Requests per minute per client on POST /relay (on top of the general limit). */
  readonly relayPerMinute: number;
  readonly relayBurst: number;
}

/** Everything `main.ts` needs to start the service. */
export interface ServiceConfig {
  readonly port: number;
  readonly host: string;
  /**
   * Port of a second listener that serves only GET /metrics (keep it off the public domain); null
   * serves /metrics on {@link port}, to private-network callers only behind Railway.
   */
  readonly metricsPort: number | null;
  readonly grpc: { readonly host: string; readonly port: number; readonly tls: boolean; readonly timeoutMs: number };
  readonly databaseUrl: string;
  readonly sponsorKeyFile: string;
  readonly relayKeyFile: string;
  readonly bodyLimitBytes: number;
  /** Web app origins allowed to call /sponsor/build and /sponsor/submit from the browser. */
  readonly corsOrigins: readonly string[];
  readonly clientLimits: ClientLimits;
  /** The commit the image was built from (`OPENTAB_COMMIT`, see {@link commitOf}), reported by /healthz. */
  readonly commit: string | null;
  readonly policy: Policy;
}

/**
 * The commit to report: `value` lowercased when it is 7 to 64 hex characters (a git object name),
 * else null (a malformed value is not reported, and does not stop the service).
 */
export function commitOf(value: string | undefined): string | null {
  const v = value?.trim() ?? '';
  return /^[0-9a-f]{7,64}$/i.test(v) ? v.toLowerCase() : null;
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
  METRICS_PORT: int(1, 65535).optional(),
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
  REDEEM_RESERVED_DAILY_EUR: euro.default(8_000_000n),
  RELAY_DAILY_CAP_EUR: euro.default(5_000_000n),
  RELAY_PRUNE_DAILY_CAP_EUR: euro.default(250_000n),
  RELAY_OWNER_DAILY_EUR: euro.default(500_000n),
  RELAY_RESERVED_DAILY_EUR: euro.default(2_000_000n),
  RELAY_RESERVED_OWNERS: z
    .string()
    .default('')
    .transform((v) => v.split(',').map((s) => s.trim()).filter((s) => s.length > 0))
    .pipe(z.array(z.string().refine(isAccountAddress, 'must be a comma-separated list of account addresses'))),
  EXACT_MIN_CCD: euro.default(50_000n),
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
  TRUST_PROXY: z.enum(['railway', 'last-hop', 'true', '1', 'false', '0', '']).optional(),
  RATE_LIMIT_PER_MINUTE: int(0, 100_000).default(120),
  RATE_LIMIT_BURST: int(1, 100_000).default(60),
  RELAY_RATE_LIMIT_PER_MINUTE: int(0, 100_000).default(6),
  RELAY_RATE_LIMIT_BURST: int(1, 100_000).default(6),
  OPENTAB_COMMIT: z.string().optional(),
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
  const problems: string[] = [];
  if (e.METRICS_PORT === e.PORT) problems.push('METRICS_PORT: must differ from PORT');
  if (e.REDEEM_RESERVED_DAILY_EUR > e.SPONSOR_DAILY_CAP_EUR) problems.push('REDEEM_RESERVED_DAILY_EUR: must be at most SPONSOR_DAILY_CAP_EUR');
  if (e.RELAY_PRUNE_DAILY_CAP_EUR > e.RELAY_DAILY_CAP_EUR) problems.push('RELAY_PRUNE_DAILY_CAP_EUR: must be at most RELAY_DAILY_CAP_EUR');
  const reportCap = e.RELAY_DAILY_CAP_EUR - e.RELAY_PRUNE_DAILY_CAP_EUR;
  const reserved = e.RELAY_RESERVED_OWNERS.length > 0 ? e.RELAY_RESERVED_DAILY_EUR : 0n;
  if (reserved > reportCap) problems.push('RELAY_RESERVED_DAILY_EUR: must be at most RELAY_DAILY_CAP_EUR less RELAY_PRUNE_DAILY_CAP_EUR');
  else if (e.RELAY_OWNER_DAILY_EUR * 2n > reportCap - reserved) {
    problems.push('RELAY_OWNER_DAILY_EUR: must be at most half of the report cap open to every seller (RELAY_DAILY_CAP_EUR less RELAY_PRUNE_DAILY_CAP_EUR and RELAY_RESERVED_DAILY_EUR)');
  }
  if (problems.length > 0) throw new Error(`invalid configuration: ${problems.join('; ')}`);
  const bureau = contractAddress(e.BUREAU_INDEX, e.BUREAU_SUBINDEX);
  return {
    port: e.PORT,
    host: e.HOST,
    metricsPort: e.METRICS_PORT ?? null,
    grpc: { host: e.GRPC_HOST, port: e.GRPC_PORT, tls: e.GRPC_TLS, timeoutMs: e.GRPC_TIMEOUT_MS },
    databaseUrl: e.DATABASE_URL,
    sponsorKeyFile: e.SPONSOR_KEY_FILE,
    relayKeyFile: e.RELAY_KEY_FILE,
    bodyLimitBytes: e.BODY_LIMIT_BYTES,
    corsOrigins: e.CORS_ORIGINS,
    clientLimits: {
      // Unset: `railway` when Railway's own variables are set, else the socket address.
      proxyMode: proxyModeOf(e.TRUST_PROXY, env, 'auto'),
      perMinute: e.RATE_LIMIT_PER_MINUTE,
      burst: e.RATE_LIMIT_BURST,
      relayPerMinute: e.RELAY_RATE_LIMIT_PER_MINUTE,
      relayBurst: e.RELAY_RATE_LIMIT_BURST,
    },
    commit: commitOf(e.OPENTAB_COMMIT),
    policy: {
      ...defaultPolicy(bureau),
      energyCap: e.ENERGY_CAP,
      energyMarginPct: e.ENERGY_MARGIN_PCT,
      energySlack: e.ENERGY_SLACK,
      maxExpirySeconds: e.MAX_EXPIRY_SECONDS,
      buildExpirySeconds: e.BUILD_EXPIRY_SECONDS,
      ownerDailyMicroEur: e.OWNER_DAILY_BUDGET_EUR,
      sponsorDailyMicroEur: e.SPONSOR_DAILY_CAP_EUR,
      redeemReservedDailyMicroEur: e.REDEEM_RESERVED_DAILY_EUR,
      relayDailyMicroEur: e.RELAY_DAILY_CAP_EUR,
      pruneDailyMicroEur: e.RELAY_PRUNE_DAILY_CAP_EUR,
      relayOwnerDailyMicroEur: e.RELAY_OWNER_DAILY_EUR,
      relayReservedOwners: e.RELAY_RESERVED_OWNERS,
      relayReservedDailyMicroEur: e.RELAY_RESERVED_DAILY_EUR,
      minExactMicroCcd: e.EXACT_MIN_CCD,
      lowFloatMicroCcd: e.LOW_FLOAT_CCD,
      pltAllowList: e.PLT_ALLOWLIST,
      requirePaymentId: e.REQUIRE_PAYMENT_ID,
      finalizationTimeoutMs: e.FINALIZATION_TIMEOUT_MS,
      maxQueueDepth: e.MAX_QUEUE_DEPTH,
    },
  };
}
