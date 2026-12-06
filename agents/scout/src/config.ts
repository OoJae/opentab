/**
 * Scout's configuration: the sellers it may buy from, its hard spending caps, the report scope and
 * the services it talks to. Everything is read from the environment; no domain is hardcoded (every
 * public URL derives from `PUBLIC_BASE_URL`, every service from its own `*_URL`).
 */
import os from 'node:os';
import path from 'node:path';
import { isServerIdentifier } from '@opentab/aauth';
import { envFields, loadEnv } from '@opentab/agent-kit';
import { contractAddress } from '@opentab/codec';
import { z } from 'zod';

/** What a seller sells: `meter`, decoded registry data (Meter); `notary`, detailed card lints (Notary). */
export const SELLER_APIS = ['meter', 'notary'] as const;
export type SellerApi = (typeof SELLER_APIS)[number];

/** A seller Scout may buy from (an allow-list entry). */
export interface SellerConfig {
  /** Short id the planner uses, e.g. `meter`. */
  readonly id: string;
  /** The seller's origin (scheme, host, port), e.g. `https://meter.opentab.example`. */
  readonly origin: string;
  /** The seller agent's CIS-8004 token id. */
  readonly token: bigint;
  /** A priced path; an unpaid request to it answers 402 with the seller's accepts. */
  readonly probePath: string;
  /** What it sells (default `meter`). */
  readonly api?: SellerApi;
  /** The probe's method (default: GET for Meter, POST for Notary, whose paid route is a POST). */
  readonly probeMethod?: 'GET' | 'POST';
  /** The most one tab call to this seller may charge, microCCD, in place of the policy's `maxPricePerCall`. */
  readonly maxPricePerCall?: bigint;
}

/** Notary's tab-paid detailed lint: one card per call (agents/notary `NOTARY_PRICES`). */
export const NOTARY_BULK_LINT_PATH = '/v1/lint/bulk';
const DEFAULT_PROBE_PATH: Readonly<Record<SellerApi, string>> = { meter: '/v1/agents?limit=1', notary: NOTARY_BULK_LINT_PATH };

/** What the seller sells. */
export function sellerApi(seller: SellerConfig): SellerApi {
  return seller.api ?? 'meter';
}

/** The method of the seller's unpaid probe. */
export function probeMethod(seller: SellerConfig): 'GET' | 'POST' {
  return seller.probeMethod ?? (sellerApi(seller) === 'notary' ? 'POST' : 'GET');
}

/** The most one tab call to the seller may charge: its own cap, else the policy's. */
export function tabPriceCap(seller: SellerConfig, policy: SpendPolicy): bigint {
  return seller.maxPricePerCall ?? policy.maxPricePerCall;
}

/** Hard caps. The model never sees a way around them; deterministic code enforces each one. */
export interface SpendPolicy {
  /** Most one tab call may charge (each voucher's `max_price`), microCCD. */
  readonly maxPricePerCall: bigint;
  /** Most one x402 exact payment may cost, microCCD. */
  readonly maxExactPerCall: bigint;
  /** Most reserved per seller in one run, microCCD (worst case: every call at its maximum). */
  readonly sellerBudget: bigint;
  /** Most reserved in one run across sellers, microCCD. */
  readonly runBudget: bigint;
  /** Most paid calls in one run. */
  readonly maxCalls: number;
  /** Terms Scout proposes when it opens a tab. */
  readonly tab: { readonly limit: bigint; readonly cycleMs: bigint; readonly lanes: number };
}

/** Which agents get per-agent detail. */
export interface ScopeConfig {
  /** Owner accounts in scope; null puts every Active agent in scope (up to `maxAgents`). */
  readonly owners: readonly string[] | null;
  /** Most agents checked in detail per run. */
  readonly maxAgents: number;
  /** Window of "recent" transfers and wallet changes, in days. */
  readonly recentDays: number;
}

/** Everything a report run needs besides its ports. */
export interface RunConfig {
  readonly network: string;
  readonly sellers: readonly SellerConfig[];
  readonly policy: SpendPolicy;
  readonly scope: ScopeConfig;
  /** Most planner turns (API requests) per run. */
  readonly plannerMaxTurns: number;
  /**
   * Most Claude calls per run: planner turns, card extractions and the synthesis (default
   * {@link DEFAULT_CLAUDE_MAX_CALLS}). One call is kept for the synthesis; extraction stops cleanly
   * when the rest is spent, and the report counts the cards it skipped.
   */
  readonly claudeMaxCalls?: number;
  /** How long one seller's settlement may take before the check moves on (ms, default {@link DEFAULT_SETTLE_DEADLINE_MS}). */
  readonly settleDeadlineMs?: number;
}

/**
 * Default Claude call budget per run. A run makes one extraction call per fetched card in scope, plus
 * its planner turns and one synthesis call: 2,000 covers `MAX_AGENTS` up to about 1,950.
 */
export const DEFAULT_CLAUDE_MAX_CALLS = 2_000;
/** Default per-seller settlement deadline. */
export const DEFAULT_SETTLE_DEADLINE_MS = 180_000;

/**
 * Where reports and `tabs.json` go by default: `~/.opentab/scout`, outside the repository, so the
 * private per-owner files are never one `git add` away from publication.
 */
export function defaultOutputDir(home: string = os.homedir()): string {
  return path.join(home, '.opentab', 'scout');
}

const ACCOUNT_RE = /^[1-9A-HJ-NP-Za-km-z]{50}$/;
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/** An origin: https, or http on localhost only; no credentials, path, query or fragment. */
export const OriginSchema = z
  .string()
  .max(2048)
  .superRefine((s, ctx) => {
    let u: URL;
    try {
      u = new URL(s);
    } catch {
      ctx.addIssue({ code: 'custom', message: 'expected an absolute URL' });
      return;
    }
    const secure = u.protocol === 'https:' || (u.protocol === 'http:' && LOCAL_HOSTS.has(u.hostname));
    if (!secure) ctx.addIssue({ code: 'custom', message: 'must be https (http only for localhost)' });
    if (u.username !== '' || u.password !== '') ctx.addIssue({ code: 'custom', message: 'must not contain credentials' });
    if ((u.pathname !== '/' && u.pathname !== '') || u.search !== '' || u.hash !== '') {
      ctx.addIssue({ code: 'custom', message: 'must be an origin without path, query or fragment' });
    }
  })
  .transform((s) => new URL(s).origin);

const u64 = z
  .union([z.string().regex(/^(0|[1-9][0-9]{0,19})$/), z.number().int().nonnegative()])
  .transform((v) => BigInt(v))
  .refine((v) => v < 1n << 64n, 'out of u64 range');

/**
 * One `SELLERS` entry. `api` (default `meter`) says what the seller sells; `probePath` defaults to
 * a priced path of that API. `maxPricePerCallMicroCcd` is this seller's own tab price cap (Notary's
 * lint costs 2 CCD a call, Meter's data 0.005 CCD).
 */
export const SellerConfigSchema = z
  .strictObject({
    id: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/, 'lowercase id, at most 32 characters'),
    origin: OriginSchema,
    token: u64,
    api: z.enum(SELLER_APIS).optional(),
    probePath: z
      .string()
      .max(512)
      .regex(/^\/[A-Za-z0-9._~\-/?=&%]*$/, 'an absolute path')
      .optional(),
    probeMethod: z.enum(['GET', 'POST']).optional(),
    maxPricePerCallMicroCcd: z.string().regex(/^(0|[1-9][0-9]{0,19})$/, 'microCCD as a decimal integer').transform(BigInt).optional(),
  })
  .transform(
    (s): SellerConfig => ({
      id: s.id,
      origin: s.origin,
      token: s.token,
      probePath: s.probePath ?? DEFAULT_PROBE_PATH[s.api ?? 'meter'],
      ...(s.api === undefined ? {} : { api: s.api }),
      ...(s.probeMethod === undefined ? {} : { probeMethod: s.probeMethod }),
      ...(s.maxPricePerCallMicroCcd === undefined ? {} : { maxPricePerCall: s.maxPricePerCallMicroCcd }),
    }),
  );

const SellersSchema = z
  .string()
  .max(16_384)
  .transform((s, ctx) => {
    try {
      return JSON.parse(s) as unknown;
    } catch {
      ctx.addIssue({ code: 'custom', message: 'expected JSON' });
      return z.NEVER;
    }
  })
  .pipe(z.array(SellerConfigSchema).max(8))
  .refine((list) => new Set(list.map((s) => s.id)).size === list.length, 'seller ids must be unique');

const microCcd = (fallback: bigint) =>
  z
    .string()
    .regex(/^(0|[1-9][0-9]{0,19})$/, 'microCCD as a decimal integer')
    .transform((s) => BigInt(s))
    .default(fallback);

const ownersSchema = z
  .string()
  .max(65_536)
  .transform((s) => s.split(',').map((x) => x.trim()).filter((x) => x !== ''))
  .refine((list) => list.every((a) => ACCOUNT_RE.test(a)), 'comma-separated base58 account addresses')
  .refine((list) => list.length <= 1000, 'at most 1000 owners');

const bureauSchema = z
  .string()
  .regex(/^<?(0|[1-9][0-9]{0,19}),(0|[1-9][0-9]{0,19})>?$/, 'index,subindex or <index,subindex>')
  .transform((s) => {
    const [i, j] = s.replace(/^<|>$/g, '').split(',') as [string, string];
    return contractAddress(BigInt(i), BigInt(j));
  });

const CCD = 1_000_000n;

/** The variables a report run reads (CLI and scheduled service runs). */
export const runEnvShape = {
  INDEXER_URL: envFields.serviceUrl(),
  NOTARY_URL: envFields.serviceUrl().optional(),
  SELLERS: SellersSchema.default([]),
  SCOPE_OWNERS: ownersSchema.optional(),
  MAX_AGENTS: envFields.int(1, 5000, 200),
  RECENT_DAYS: envFields.int(1, 365, 30),
  MAX_PRICE_PER_CALL_MICROCCD: microCcd(1n * CCD),
  MAX_EXACT_MICROCCD: microCcd(30n * CCD),
  SELLER_BUDGET_MICROCCD: microCcd(500n * CCD),
  RUN_BUDGET_MICROCCD: microCcd(600n * CCD),
  MAX_PAID_CALLS: envFields.int(0, 10_000, 600),
  TAB_LIMIT_MICROCCD: microCcd(500n * CCD),
  TAB_CYCLE_MS: envFields.int(60_000, 30 * 86_400_000, 86_400_000),
  TAB_LANES: envFields.int(1, 16, 16),
  PLANNER_MAX_TURNS: envFields.int(1, 200, 40),
  /** Most Claude calls per run (planner turns, extractions, synthesis); at least 2. */
  CLAUDE_MAX_CALLS: envFields.int(2, 100_000, DEFAULT_CLAUDE_MAX_CALLS),
  /** How long one seller's settlement may take before the settlement check moves on (ms). */
  SETTLE_DEADLINE_MS: envFields.int(10_000, 1_800_000, DEFAULT_SETTLE_DEADLINE_MS),
  OUTPUT_DIR: z.string().max(1024).default(() => defaultOutputDir()),
  BUREAU: bureauSchema.default(contractAddress(13064n, 0n)),
  GRPC_HOST: z.string().max(253).default('grpc.testnet.concordium.com'),
  GRPC_PORT: envFields.int(1, 65_535, 20_000),
  FACILITATOR_URL: envFields.serviceUrl().optional(),
  KEYD_SOCKET: z.string().max(1024).optional(),
  KEYD_BUYER_KEY: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/).default('scout'),
  SCOUT_TOKEN: u64.optional(),
  LINE_ID: u64.optional(),
  SCOUT_WALLET: z.string().regex(ACCOUNT_RE, 'base58 account address').optional(),
  WALLET_KEY_FILE: z.string().max(1024).optional(),
  WALLET_SIGNER: z.enum(['keyfile', 'ccd-signer']).default('keyfile'),
  ANCHOR_REPORTS: z.enum(['0', '1']).default('0'),
  /**
   * P1, before a tab is opened: the seller's badge recomputes valid, and its card at agent_uri hashes
   * to the on-chain metadata_hash and declares the handshake URL dialled (`off` to skip).
   */
  HANDSHAKE_SELLER_CHECKS: z.enum(['on', 'off']).default('on'),
  /**
   * The handshake's binding (spec §5.1): `auto` dials HTTP unless the seller's card declares the A2A
   * binding alone (read with the seller checks above); `http`; `a2a`, a `SendMessage` to the seller's
   * A2A endpoint (its card's JSON-RPC interface, else `<origin>/a2a/v1`).
   */
  HANDSHAKE_BINDING: z.enum(['auto', 'http', 'a2a']).default('auto'),
  /**
   * AAuth (opt-in): the AAuth agent provider that issues Scout's session key an agent token, e.g.
   * https://aauth-testnet.agentcards.site. Scout then presents it, signed per request by keyd, on its
   * calls to the sellers; keyd signs them only for the hosts in its KEYD_AAUTH_AUTHORITIES. Unset: off.
   */
  AAUTH_PROVIDER: z.string().max(260).refine((s) => isServerIdentifier(s), 'an https issuer identifier (no path, no trailing slash)').optional(),
  /** The badge the provider should find the key linked from (a hint; default SCOUT_TOKEN). */
  AAUTH_BADGE: u64.optional(),
  LOG_LEVEL: envFields.logLevel(),
} as const;

export type RunEnv = z.infer<z.ZodObject<typeof runEnvShape>>;

/** Parses the run variables. @throws EnvError naming each bad variable (never its value). */
export function loadRunEnv(env: Readonly<Record<string, string | undefined>> = process.env): RunEnv {
  return loadEnv(runEnvShape, env);
}

/** The run configuration a parsed environment describes. */
export function runConfigFrom(env: RunEnv, network: string): RunConfig {
  return {
    network,
    sellers: env.SELLERS,
    policy: {
      maxPricePerCall: env.MAX_PRICE_PER_CALL_MICROCCD,
      maxExactPerCall: env.MAX_EXACT_MICROCCD,
      sellerBudget: env.SELLER_BUDGET_MICROCCD,
      runBudget: env.RUN_BUDGET_MICROCCD,
      maxCalls: env.MAX_PAID_CALLS,
      tab: { limit: env.TAB_LIMIT_MICROCCD, cycleMs: BigInt(env.TAB_CYCLE_MS), lanes: env.TAB_LANES },
    },
    scope: { owners: env.SCOPE_OWNERS ?? null, maxAgents: env.MAX_AGENTS, recentDays: env.RECENT_DAYS },
    plannerMaxTurns: env.PLANNER_MAX_TURNS,
    claudeMaxCalls: env.CLAUDE_MAX_CALLS,
    settleDeadlineMs: env.SETTLE_DEADLINE_MS,
  };
}

/** The variables the long-running service reads. */
export const serviceEnvShape = {
  PORT: envFields.port(8080),
  PUBLIC_BASE_URL: envFields.publicBaseUrl(),
  LOG_LEVEL: envFields.logLevel(),
  OUTPUT_DIR: z.string().max(1024).default(() => defaultOutputDir()),
  BUREAU: bureauSchema.default(contractAddress(13064n, 0n)),
  SCOUT_TOKEN: u64,
  SCOUT_OWNER: z.string().regex(ACCOUNT_RE, 'base58 account address'),
  SCOUT_WALLET: z.string().regex(ACCOUNT_RE, 'base58 account address'),
  /** Run a report this often (ms); unset: no scheduled runs. */
  RUN_EVERY_MS: envFields.int(60_000, 7 * 86_400_000).optional(),
  /**
   * `run`: one paid report run when the service starts, at most once per deployment: the run is
   * marked on the volume with `RAILWAY_DEPLOYMENT_ID`, so a restart of the same deployment (which
   * keeps its old variables) does not run again. Without a deployment id every start runs one.
   */
  RUN_ON_START: z.enum(['off', 'run']).default('off'),
  /** Set by Railway for each deployment; a restart of the deployment keeps it. Only compared, never parsed. */
  RAILWAY_DEPLOYMENT_ID: z.string().min(1).max(256).optional(),
  /**
   * How often held tabs are checked for a finished, unsettled cycle (ms). The check runs whenever
   * `LINE_ID` is set (or runs are scheduled), whether or not a report run is due.
   */
  SETTLE_EVERY_MS: envFields.int(5_000, 3_600_000, 60_000),
  /** Scout's line: when set, the service checks settlements even with no run scheduled. */
  LINE_ID: u64.optional(),
  /** Onboarding's card directory and the pinned card's hash; unset: the development card. */
  CARDS_DIR: envFields.cardsDir(),
  CARD_SHA256: envFields.cardSha256(),
  /**
   * `on`: a visitor may start a live run (`POST /v1/live-run`), a few paid calls on the tab Scout
   * already holds with `LIVE_RUN_SELLER` (src/liveRun.ts). Off by default.
   */
  LIVE_RUN: z.enum(['off', 'on']).default('off'),
  /** Paid calls per live run. */
  LIVE_RUN_CALLS: envFields.int(1, 50, 20),
  /** Least time from one live run's start to the next (ms). */
  LIVE_RUN_MIN_INTERVAL_MS: envFields.int(10_000, 86_400_000, 180_000),
  /** Most live runs per UTC day. */
  LIVE_RUN_DAILY_CAP: envFields.int(1, 1_000, 30),
  /**
   * The tab credit a live run must leave for the scheduled report (microCCD); unset: what a report
   * run may put on the tab at most (`MAX_PAID_CALLS` calls at the tab's per-call maximum).
   */
  LIVE_RUN_RESERVE_MICROCCD: z.string().regex(/^(0|[1-9][0-9]{0,19})$/, 'microCCD as a decimal integer').transform((s) => BigInt(s)).optional(),
  /** The `SELLERS` id of the seller a live run pays (a Meter seller). */
  LIVE_RUN_SELLER: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/, 'a SELLERS id').default('meter'),
  /** The web origins allowed to call the live-run routes from a browser (CORS), comma-separated. */
  LIVE_RUN_CORS_ORIGINS: z
    .string()
    .max(4096)
    .default('https://app.useopentab.com')
    .transform((s, ctx) => {
      const out: string[] = [];
      for (const part of s.split(',').map((x) => x.trim()).filter((x) => x !== '')) {
        const parsed = OriginSchema.safeParse(part);
        if (!parsed.success) {
          ctx.addIssue({ code: 'custom', message: 'comma-separated origins such as https://app.opentab.example' });
          return z.NEVER;
        }
        out.push(parsed.data);
      }
      return out;
    }),
} as const;

export type ServiceEnv = z.infer<z.ZodObject<typeof serviceEnvShape>>;

/** Parses the service variables. @throws EnvError naming each bad variable. */
export function loadServiceEnv(env: Readonly<Record<string, string | undefined>> = process.env): ServiceEnv {
  return loadEnv(serviceEnvShape, env);
}

