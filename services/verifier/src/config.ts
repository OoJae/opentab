/**
 * Environment configuration of the attestor. Everything is validated at startup; a bad value stops
 * the process. Secrets are never in the environment, only paths to files outside the repository.
 */
import { fromHex, isAccountAddress, parseContractAddress, type ContractAddress } from '@opentab/codec';
import { z } from 'zod';
import type { ProxyMode } from './clientAddress.js';
import { DEFAULT_POLICY, EEA_COUNTRIES, type PolicyConfig, type TierNumber } from './policy.js';

export interface VerifierConfig {
  readonly host: string;
  readonly port: number;
  readonly cvsUrl: string;
  readonly cvsTimeoutMs: number;
  /** The verification service's health URL (its monitoring port's `/health`), or null to probe `cvsUrl`. */
  readonly cvsHealthUrl: string | null;
  readonly grpcHost: string;
  readonly grpcPort: number;
  readonly grpcTimeoutMs: number;
  readonly bureau: ContractAddress;
  readonly anchorAccount: string;
  readonly dbPath: string;
  readonly keyFiles: {
    /** Seed file of the production attestor; null when keyd holds the attestor keys. */
    readonly attestor: string | null;
    readonly ciAttestor: string | null;
    readonly subjectHmac: string;
    readonly audit: string;
  };
  /** The keyd daemon holding the attestor keys (production), or null for seed files (dev and CI). */
  readonly keyd: { readonly socketPath: string; readonly attestorKey: string; readonly ciAttestorKey: string | null } | null;
  readonly auditRetentionMs: number;
  readonly requestTtlMs: number;
  readonly attestationTtlMs: number;
  readonly maxVerifyAttempts: number;
  readonly ciTokenSha256: Uint8Array | null;
  readonly ciOwners: readonly string[];
  readonly policy: PolicyConfig;
  /** The tiers this attestor offers (OFFERED_TIERS, default T0 only); others are refused. */
  readonly offeredTiers: readonly TierNumber[];
  readonly corsOrigins: readonly string[];
  /** Which proxy names the client address (TRUST_PROXY; see clientAddress.ts). */
  readonly proxyMode: ProxyMode;
  /** Verification requests per client (an IPv6 client by its /48) per hour and per day. */
  readonly createPerClientPerHour: number;
  readonly createPerClientPerDay: number;
  /** Verification requests per owner account, and per line terms, from one client per hour. */
  readonly createPerOwnerPerHour: number;
  readonly createPerTermsPerHour: number;
  readonly anchorsPerDay: number;
  /**
   * The part of {@link anchorsPerDay} kept for owners with no verification request anchored today
   * (one request each): requests for other owners stop at the budget less this.
   */
  readonly anchorsReservedForNewOwners: number;
  readonly callsPerClientPerHour: number;
  /** `/healthz` reports `anchor_low_float` below this ANCHOR balance (microCCD). */
  readonly anchorLowFloatMicroCcd: bigint;
  /** SHA-256 of the bearer token that may read `/metrics` from outside the host; null: loopback only. */
  readonly metricsTokenSha256: Uint8Array | null;
  /** The commit the image was built from (OPENTAB_COMMIT, 7 to 64 hex characters), or null. */
  readonly commit: string | null;
}

const DAY = 86_400_000;
const int = (min: number, max: number) => z.coerce.number().int().min(min).max(max);
const list = (s: string | undefined): string[] =>
  s === undefined || s.trim() === '' ? [] : s.split(',').map((x) => x.trim()).filter((x) => x !== '');
const country = z.string().regex(/^[A-Z]{2}$/);
const idp = z.coerce.number().int().min(0).max(1_000_000);
const tier = z.enum(['0', '1', '2']).transform((t) => Number(t) as TierNumber);
/** A CCD amount with up to 6 decimals, as microCCD. */
const ccd = z
  .string()
  .regex(/^(0|[1-9][0-9]{0,11})(\.[0-9]{1,6})?$/, 'expected a CCD amount such as 200 or 0.5')
  .transform((v) => {
    const [whole = '0', frac = ''] = v.split('.');
    return BigInt(whole) * 1_000_000n + BigInt(frac.padEnd(6, '0'));
  });
const sha256Hex = z.string().regex(/^[0-9a-f]{64}$/);

/** Variables Railway sets in every service it runs. */
const RAILWAY_MARKERS = ['RAILWAY_PROJECT_ID', 'RAILWAY_SERVICE_ID', 'RAILWAY_ENVIRONMENT_ID', 'RAILWAY_PRIVATE_DOMAIN'] as const;
const COMMIT = /^[0-9a-f]{7,64}$/i;

/**
 * TRUST_PROXY spellings. `last-hop`, `off`, `true` and `false` are the names the indexer and the
 * Bureau use for the same rules (`@opentab/indexer-client` clientAddress.ts).
 */
const TRUST_PROXY_VALUES = ['0', '1', 'false', 'true', 'none', 'off', 'caddy', 'last-hop', 'railway'] as const;
type TrustProxy = (typeof TRUST_PROXY_VALUES)[number];

const envSchema = z.object({
  VERIFIER_HOST: z.string().default('0.0.0.0'),
  VERIFIER_PORT: int(1, 65535).default(8080),
  CVS_URL: z.url({ protocol: /^https?$/ }).default('http://cvs:8000'),
  CVS_TIMEOUT_MS: int(1_000, 600_000).default(100_000),
  CVS_HEALTH_URL: z.url({ protocol: /^https?$/ }).optional(),
  GRPC_HOST: z.string().min(1).default('grpc.testnet.concordium.com'),
  GRPC_PORT: int(1, 65535).default(20000),
  GRPC_TIMEOUT_MS: int(1_000, 120_000).default(15_000),
  BUREAU_CONTRACT: z.string().min(3),
  ANCHOR_ACCOUNT: z.string().refine(isAccountAddress, 'not a base58 account address'),
  DB_PATH: z.string().min(1).default('/data/verifier.sqlite'),
  ATTESTOR_SEED_FILE: z.string().min(1).optional(),
  CI_ATTESTOR_SEED_FILE: z.string().min(1).optional(),
  KEYD_SOCKET: z.string().min(1).optional(),
  KEYD_ATTESTOR_KEY: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/).default('attestor'),
  KEYD_CI_ATTESTOR_KEY: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/).optional(),
  SUBJECT_HMAC_KEY_FILE: z.string().min(1),
  AUDIT_KEY_FILE: z.string().min(1),
  AUDIT_RETENTION_DAYS: int(1, 3650).default(90),
  REQUEST_TTL_MINUTES: int(1, 24 * 60).default(30),
  ATTESTATION_TTL_MINUTES: int(1, 7 * 24 * 60).default(60),
  MAX_VERIFY_ATTEMPTS: int(1, 10).default(3),
  CI_TOKEN_SHA256: sha256Hex.optional(),
  CI_OWNERS: z.string().optional(),
  INDIVIDUAL_IDPS: z.string().optional(),
  COMPANY_IDPS: z.string().optional(),
  RESIDENCE_COUNTRIES: z.string().optional(),
  COMPANY_COUNTRIES: z.string().optional(),
  MIN_AGE: int(16, 99).default(DEFAULT_POLICY.minAge),
  OFFERED_TIERS: z.string().optional(),
  CORS_ORIGINS: z.string().optional(),
  TRUST_PROXY: z.enum(TRUST_PROXY_VALUES).default('0'),
  CREATE_PER_CLIENT_PER_HOUR: int(1, 10_000).default(10),
  CREATE_PER_CLIENT_PER_DAY: int(1, 100_000).default(40),
  CREATE_PER_OWNER_PER_HOUR: int(1, 10_000).default(20),
  CREATE_PER_TERMS_PER_HOUR: int(1, 10_000).default(5),
  ANCHORS_PER_DAY: int(1, 100_000).default(500),
  ANCHORS_RESERVED_FOR_NEW_OWNERS: int(0, 100_000).default(100),
  CALLS_PER_CLIENT_PER_HOUR: int(1, 100_000).default(120),
  ANCHOR_LOW_FLOAT_CCD: ccd.default(200_000_000n),
  METRICS_TOKEN_SHA256: sha256Hex.optional(),
  OPENTAB_COMMIT: z.string().optional(),
});

/**
 * TRUST_PROXY: `0`/`none` (or `false`/`off`) trusts no header; `caddy` (or `last-hop`) the last
 * X-Forwarded-For entry (the self-hosted Caddy front); `railway` X-Real-IP, then the leftmost
 * X-Forwarded-For entry. `1` (or `true`) means `railway` when Railway runs the process and `caddy`
 * otherwise, since Caddy does not run on Railway.
 */
function proxyModeOf(value: TrustProxy, env: Readonly<Record<string, string | undefined>>): ProxyMode {
  switch (value) {
    case '0':
    case 'false':
    case 'none':
    case 'off':
      return 'none';
    case 'caddy':
    case 'last-hop':
      return 'caddy';
    case 'railway':
      return 'railway';
    case '1':
    case 'true':
      return RAILWAY_MARKERS.some((k) => (env[k] ?? '').trim() !== '') ? 'railway' : 'caddy';
  }
}

export class ConfigError extends Error {
  override readonly name = 'ConfigError';
}

/** Reads the configuration. An empty variable counts as unset (compose passes optional ones as ""). */
export function loadConfig(env: Readonly<Record<string, string | undefined>>): VerifierConfig {
  const set = Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined && v.trim() !== ''));
  const parsed = envSchema.safeParse(set);
  if (!parsed.success) {
    throw new ConfigError(`invalid configuration: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
  }
  const e = parsed.data;
  const ciOwners = list(e.CI_OWNERS);
  for (const o of ciOwners) if (!isAccountAddress(o)) throw new ConfigError(`CI_OWNERS: ${o} is not an account address`);
  const parseList = <T>(raw: string | undefined, schema: z.ZodType<T>, fallback: readonly T[], what: string): T[] => {
    const items = list(raw);
    if (items.length === 0) return [...fallback];
    return items.map((x) => {
      const r = schema.safeParse(x);
      if (!r.success) throw new ConfigError(`${what}: invalid entry ${x}`);
      return r.data;
    });
  };
  let bureau: ContractAddress;
  try {
    bureau = parseContractAddress(e.BUREAU_CONTRACT);
  } catch {
    throw new ConfigError('BUREAU_CONTRACT: expected <index,subindex>');
  }
  if ((e.KEYD_SOCKET === undefined) === (e.ATTESTOR_SEED_FILE === undefined)) {
    throw new ConfigError('set exactly one of KEYD_SOCKET (keyd holds the attestor keys) and ATTESTOR_SEED_FILE');
  }
  if (e.KEYD_SOCKET !== undefined && e.CI_ATTESTOR_SEED_FILE !== undefined) {
    throw new ConfigError('with KEYD_SOCKET the CI attestor is a keyd key (KEYD_CI_ATTESTOR_KEY), not a seed file');
  }
  if (e.ANCHORS_RESERVED_FOR_NEW_OWNERS >= e.ANCHORS_PER_DAY) {
    throw new ConfigError('ANCHORS_RESERVED_FOR_NEW_OWNERS: must be less than ANCHORS_PER_DAY');
  }
  const offeredTiers = [...new Set(parseList<TierNumber>(e.OFFERED_TIERS, tier, [0], 'OFFERED_TIERS'))].sort((a, b) => a - b);
  const corsOrigins = list(e.CORS_ORIGINS);
  for (const o of corsOrigins) if (!/^https?:\/\/[^/\s]+$/.test(o)) throw new ConfigError(`CORS_ORIGINS: ${o} is not an origin`);
  return {
    host: e.VERIFIER_HOST,
    port: e.VERIFIER_PORT,
    cvsUrl: e.CVS_URL,
    cvsTimeoutMs: e.CVS_TIMEOUT_MS,
    cvsHealthUrl: e.CVS_HEALTH_URL ?? null,
    grpcHost: e.GRPC_HOST,
    grpcPort: e.GRPC_PORT,
    grpcTimeoutMs: e.GRPC_TIMEOUT_MS,
    bureau,
    anchorAccount: e.ANCHOR_ACCOUNT,
    dbPath: e.DB_PATH,
    keyFiles: {
      attestor: e.ATTESTOR_SEED_FILE ?? null,
      ciAttestor: e.CI_ATTESTOR_SEED_FILE ?? null,
      subjectHmac: e.SUBJECT_HMAC_KEY_FILE,
      audit: e.AUDIT_KEY_FILE,
    },
    keyd:
      e.KEYD_SOCKET === undefined
        ? null
        : { socketPath: e.KEYD_SOCKET, attestorKey: e.KEYD_ATTESTOR_KEY, ciAttestorKey: e.KEYD_CI_ATTESTOR_KEY ?? null },
    auditRetentionMs: e.AUDIT_RETENTION_DAYS * DAY,
    requestTtlMs: e.REQUEST_TTL_MINUTES * 60_000,
    attestationTtlMs: e.ATTESTATION_TTL_MINUTES * 60_000,
    maxVerifyAttempts: e.MAX_VERIFY_ATTEMPTS,
    ciTokenSha256: e.CI_TOKEN_SHA256 === undefined ? null : fromHex(e.CI_TOKEN_SHA256, 32),
    ciOwners,
    policy: {
      individualIdps: parseList(e.INDIVIDUAL_IDPS, idp, DEFAULT_POLICY.individualIdps, 'INDIVIDUAL_IDPS'),
      companyIdps: parseList(e.COMPANY_IDPS, idp, DEFAULT_POLICY.companyIdps, 'COMPANY_IDPS'),
      residenceCountries: parseList(e.RESIDENCE_COUNTRIES, country, EEA_COUNTRIES, 'RESIDENCE_COUNTRIES'),
      companyCountries: parseList(e.COMPANY_COUNTRIES, country, EEA_COUNTRIES, 'COMPANY_COUNTRIES'),
      minAge: e.MIN_AGE,
    },
    offeredTiers,
    corsOrigins,
    proxyMode: proxyModeOf(e.TRUST_PROXY, env),
    createPerClientPerHour: e.CREATE_PER_CLIENT_PER_HOUR,
    createPerClientPerDay: e.CREATE_PER_CLIENT_PER_DAY,
    createPerOwnerPerHour: e.CREATE_PER_OWNER_PER_HOUR,
    createPerTermsPerHour: e.CREATE_PER_TERMS_PER_HOUR,
    anchorsPerDay: e.ANCHORS_PER_DAY,
    anchorsReservedForNewOwners: e.ANCHORS_RESERVED_FOR_NEW_OWNERS,
    callsPerClientPerHour: e.CALLS_PER_CLIENT_PER_HOUR,
    anchorLowFloatMicroCcd: e.ANCHOR_LOW_FLOAT_CCD,
    metricsTokenSha256: e.METRICS_TOKEN_SHA256 === undefined ? null : fromHex(e.METRICS_TOKEN_SHA256, 32),
    // A label, not a setting: one that is not a commit hash is left out (main.ts logs it), never fatal.
    commit: e.OPENTAB_COMMIT !== undefined && COMMIT.test(e.OPENTAB_COMMIT.trim()) ? e.OPENTAB_COMMIT.trim().toLowerCase() : null,
  };
}
