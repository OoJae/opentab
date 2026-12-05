/**
 * Environment configuration of Lapse. `serve` needs only the card and state settings; the drill
 * commands (`run`, `cure`, `probe`, or `serve` with `RUN_ON_START=run|cure|probe`) need the tab settings too.
 * Errors name the variable, never its value.
 *
 * A drill opens a tab with its seller and leaves it unpaid, so that seller's gate reports a default
 * on chain: it may target only the team's own sellers ({@link TEAM_SELLER_TOKENS}, or
 * `DRILL_SELLER_TOKENS` where the team's sellers are registered under other tokens).
 */
import { BadgeParamsSchema, type BadgeParams, EnvError, envFields, loadEnv, type LogLevel } from '@opentab/agent-kit';
import { type ContractAddress, parseContractAddress } from '@opentab/codec';
import { TESTNET_GRPC_HOST, TESTNET_GRPC_PORT } from '@opentab/registry';
import { z } from 'zod';
import { PROBE_MAX_TAB_LIMIT_MICROCCD } from './probe.js';
import { DEFAULT_METER_QUERIES, type MeterQuery, parseMeterQueries } from './queries.js';
import type { LapseAgent } from './staged.js';
import { DrillIdSchema } from './state.js';
import { DEPLOYED_SETTLE_WINDOW_MS, type DrillTiming, timingProblems } from './timing.js';

const u64 = z
  .string()
  .regex(/^(0|[1-9][0-9]{0,19})$/, 'expected a u64 decimal')
  .transform(BigInt)
  .refine((v) => v < 1n << 64n, 'out of u64 range');

/** The team's sellers on testnet a drill may target: Meter (1494) and Notary (1495). */
export const TEAM_SELLER_TOKENS: readonly bigint[] = Object.freeze([1494n, 1495n]);

/**
 * How long Lapse waits for one keyd request, ms: above keyd's worst case of about 45 s (the first
 * voucher on a lane reads the terms on chain), so a slow answer is not given up on while keyd
 * commits it.
 */
export const KEYD_TIMEOUT_MS = 60_000;

/** The drill commands. Only `run` plans purchases, so only `run` needs the model. */
export type DrillCommand = 'run' | 'cure' | 'probe';

export interface ServeConfig {
  readonly agent: LapseAgent;
  readonly port: number;
  readonly publicBaseUrl: string;
  readonly bureau: ContractAddress;
  readonly stateFile: string;
  readonly badge: BadgeParams | null;
  /** Onboarding's card directory and the pinned card's hash; null: the development card. */
  readonly cards: { readonly dir: string; readonly sha256: string } | null;
  /** True when `onStart` is `run`. */
  readonly runOnStart: boolean;
  /** The command `serve` runs once at start (`RUN_ON_START`): the drill, the cure or the probe. */
  readonly onStart: 'off' | DrillCommand;
  readonly logLevel: LogLevel;
}

export interface DrillConfig extends ServeConfig {
  readonly meterUrl: string;
  /** One of the team's sellers ({@link TEAM_SELLER_TOKENS}, `DRILL_SELLER_TOKENS`). */
  readonly meterSellerToken: bigint;
  readonly meterQueries: readonly MeterQuery[];
  readonly agentToken: bigint;
  readonly lineId: bigint;
  readonly facilitatorUrl: string;
  readonly keydSocket: string;
  readonly keydBuyerKey: string;
  /** Per keyd request (`KEYD_TIMEOUT_MS`, at least {@link KEYD_TIMEOUT_MS}). */
  readonly keydTimeoutMs: number;
  readonly walletKeyFile: string;
  readonly grpc: { readonly host: string; readonly port: number };
  /** `DRILL_ID`: a value other than the state file's starts a new drill (see `drill.ts`). */
  readonly drillId: string | null;
  readonly switchAfterCalls: number;
  readonly callIntervalMs: number;
  /** `TAB_LIMIT_MICROCCD`, capped at {@link PROBE_MAX_TAB_LIMIT_MICROCCD} for `probe`. */
  readonly tabLimit: bigint;
  readonly maxLanes: number;
  readonly drill: DrillTiming;
  /** Set when the model planner is on and the command is `run`; otherwise Lapse follows the menu order. */
  readonly anthropicApiKey: string | null;
  /**
   * P1, before a tab is opened: Meter's badge recomputes valid, and its card at agent_uri hashes to
   * the on-chain metadata_hash and declares the handshake URL dialled (`HANDSHAKE_SELLER_CHECKS`).
   */
  readonly sellerChecks: boolean;
  /** `probe` only: wait up to this long for the owner to be flagged, reading every `probePollMs` (`PROBE_WAIT_MS`, `PROBE_POLL_MS`). */
  readonly probeWaitMs: number;
  readonly probePollMs: number;
}

const serveShape = {
  LAPSE_AGENT: z.enum(['Lapse-1', 'Lapse-2', 'Lapse-3']).default('Lapse-1'),
  PORT: envFields.port(8080),
  PUBLIC_BASE_URL: envFields.publicBaseUrl(),
  BUREAU: z.string().max(64).default('<13064,0>'),
  STATE_FILE: z.string().min(1).max(1024).default('/data/lapse-state.json'),
  BADGE_PARAMS: z.string().max(16_384).optional(),
  CARDS_DIR: envFields.cardsDir(),
  CARD_SHA256: envFields.cardSha256(),
  RUN_ON_START: z.enum(['off', 'run', 'cure', 'probe']).default('off'),
  LOG_LEVEL: envFields.logLevel(),
};

const drillShape = {
  METER_URL: envFields.serviceUrl(),
  METER_SELLER_TOKEN: u64,
  // The team's sellers a drill may target, comma-separated (default TEAM_SELLER_TOKENS).
  DRILL_SELLER_TOKENS: z.string().regex(/^(0|[1-9][0-9]{0,19})(,(0|[1-9][0-9]{0,19})){0,15}$/, 'expected comma-separated u64 decimals').optional(),
  METER_QUERIES: z.string().max(8192).optional(),
  AGENT_TOKEN: u64,
  LINE_ID: u64,
  FACILITATOR_URL: envFields.serviceUrl(),
  KEYD_SOCKET: z.string().min(1).max(1024),
  KEYD_BUYER_KEY: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/).default('buyer'),
  KEYD_TIMEOUT_MS: envFields.int(KEYD_TIMEOUT_MS, 600_000, KEYD_TIMEOUT_MS),
  WALLET_KEY_FILE: z.string().min(1).max(1024),
  GRPC_HOST: z.string().min(1).max(255).default(TESTNET_GRPC_HOST),
  GRPC_PORT: envFields.int(1, 65_535, TESTNET_GRPC_PORT),
  DRILL_ID: DrillIdSchema.optional(),
  // At least 2: a voucher acknowledges only the receipts before it, so one call proves no default.
  SWITCH_AFTER_CALLS: envFields.int(2, 10_000, 120),
  CALL_INTERVAL_MS: envFields.int(0, 60_000, 1000),
  TAB_LIMIT_MICROCCD: u64.default(200_000_000n),
  MAX_LANES: envFields.int(1, 16, 4),
  DRILL_CYCLE_MS: u64.default(120_000n),
  // What the deployment gives (timing.ts `deployedDrillTiming`): a tenth of the cycle, and 10 min.
  DRILL_GRACE_MS: u64.optional(),
  DRILL_SETTLE_WINDOW_MS: u64.default(DEPLOYED_SETTLE_WINDOW_MS),
  LLM_PLANNER: z.enum(['on', 'off']).default('on'),
  ANTHROPIC_API_KEY: envFields.anthropicApiKey().optional(),
  HANDSHAKE_SELLER_CHECKS: z.enum(['on', 'off']).default('on'),
  // probe: wait for the flag (armed before the report), then dial at once.
  PROBE_WAIT_MS: envFields.int(0, 3_600_000, 0),
  PROBE_POLL_MS: envFields.int(500, 60_000, 2_000),
};

function badgeFrom(text: string | undefined, problems: { variable: string; message: string }[]): BadgeParams | null {
  if (text === undefined) return null;
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  const parsed = BadgeParamsSchema.safeParse(json);
  if (parsed.success) return parsed.data;
  problems.push({ variable: 'BADGE_PARAMS', message: 'expected the JSON badge block from build_agent_badge' });
  return null;
}

/** The settings of `serve`. Throws {@link EnvError}. */
export function loadServeConfig(env: Readonly<Record<string, string | undefined>> = process.env): ServeConfig {
  const e = loadEnv(serveShape, env);
  const problems: { variable: string; message: string }[] = [];
  let bureau: ContractAddress = { index: 0n, subindex: 0n };
  try {
    bureau = parseContractAddress(e.BUREAU);
  } catch {
    problems.push({ variable: 'BUREAU', message: 'expected <index,subindex>' });
  }
  const badge = badgeFrom(e.BADGE_PARAMS, problems);
  if ((e.CARDS_DIR === undefined) !== (e.CARD_SHA256 === undefined)) problems.push({ variable: 'CARDS_DIR', message: 'CARDS_DIR and CARD_SHA256 go together' });
  if (problems.length > 0) throw new EnvError(problems);
  return {
    agent: e.LAPSE_AGENT,
    port: e.PORT,
    publicBaseUrl: e.PUBLIC_BASE_URL,
    bureau,
    stateFile: e.STATE_FILE,
    badge,
    cards: e.CARDS_DIR !== undefined && e.CARD_SHA256 !== undefined ? { dir: e.CARDS_DIR, sha256: e.CARD_SHA256 } : null,
    runOnStart: e.RUN_ON_START === 'run',
    onStart: e.RUN_ON_START,
    logLevel: e.LOG_LEVEL,
  };
}

/**
 * The variables that stop drill command `command` from loading, empty when it would load: what
 * `serve` logs at start with `RUN_ON_START=off`, so a missing variable shows before the drill
 * needs it (names only, never values).
 */
export function drillSettingsProblems(env: Readonly<Record<string, string | undefined>>, command: DrillCommand): readonly string[] {
  try {
    loadDrillConfig(env, command);
    return [];
  } catch (e) {
    if (e instanceof EnvError) return e.variables;
    throw e;
  }
}

/**
 * The settings of drill command `command` (default `run`). `cure` and `probe` plan nothing, so they
 * run without `ANTHROPIC_API_KEY` even with `LLM_PLANNER=on` (`lapse-3` need not hold a key). A
 * probe proposes at most {@link PROBE_MAX_TAB_LIMIT_MICROCCD}. Throws {@link EnvError}.
 */
export function loadDrillConfig(env: Readonly<Record<string, string | undefined>> = process.env, command: DrillCommand = 'run'): DrillConfig {
  const base = loadServeConfig(env);
  const e = loadEnv(drillShape, env);
  const problems: { variable: string; message: string }[] = [];
  let meterQueries: readonly MeterQuery[] = DEFAULT_METER_QUERIES;
  if (e.METER_QUERIES !== undefined) {
    try {
      meterQueries = parseMeterQueries(e.METER_QUERIES);
    } catch {
      problems.push({ variable: 'METER_QUERIES', message: 'expected a JSON array of { id, path, description, method? }' });
    }
  }
  const sellers = e.DRILL_SELLER_TOKENS === undefined ? TEAM_SELLER_TOKENS : e.DRILL_SELLER_TOKENS.split(',').map((t) => BigInt(t));
  if (!sellers.includes(e.METER_SELLER_TOKEN)) {
    problems.push({ variable: 'METER_SELLER_TOKEN', message: "not one of the team's sellers (DRILL_SELLER_TOKENS): a drill leaves its tab unpaid, so it targets only the team's own sellers" });
  }
  if (command === 'run' && meterQueries.some((q) => (q.method ?? 'GET') !== 'GET')) {
    problems.push({ variable: 'METER_QUERIES', message: 'run buys by GET only; a POST query is for probe' });
  }
  const drill: DrillTiming = { cycleMs: e.DRILL_CYCLE_MS, graceMs: e.DRILL_GRACE_MS ?? e.DRILL_CYCLE_MS / 10n, settleWindowMs: e.DRILL_SETTLE_WINDOW_MS };
  for (const p of timingProblems(drill)) problems.push({ variable: 'DRILL_*', message: p });
  const planner = command === 'run' && e.LLM_PLANNER === 'on';
  if (planner && e.ANTHROPIC_API_KEY === undefined) problems.push({ variable: 'ANTHROPIC_API_KEY', message: 'required when LLM_PLANNER=on' });
  if (problems.length > 0) throw new EnvError(problems);
  return {
    ...base,
    meterUrl: e.METER_URL,
    meterSellerToken: e.METER_SELLER_TOKEN,
    meterQueries,
    agentToken: e.AGENT_TOKEN,
    lineId: e.LINE_ID,
    facilitatorUrl: e.FACILITATOR_URL,
    keydSocket: e.KEYD_SOCKET,
    keydBuyerKey: e.KEYD_BUYER_KEY,
    keydTimeoutMs: e.KEYD_TIMEOUT_MS,
    walletKeyFile: e.WALLET_KEY_FILE,
    grpc: { host: e.GRPC_HOST, port: e.GRPC_PORT },
    drillId: e.DRILL_ID ?? null,
    switchAfterCalls: e.SWITCH_AFTER_CALLS,
    callIntervalMs: e.CALL_INTERVAL_MS,
    tabLimit: command === 'probe' && e.TAB_LIMIT_MICROCCD > PROBE_MAX_TAB_LIMIT_MICROCCD ? PROBE_MAX_TAB_LIMIT_MICROCCD : e.TAB_LIMIT_MICROCCD,
    maxLanes: e.MAX_LANES,
    drill,
    anthropicApiKey: planner ? (e.ANTHROPIC_API_KEY ?? null) : null,
    sellerChecks: e.HANDSHAKE_SELLER_CHECKS === 'on',
    probeWaitMs: e.PROBE_WAIT_MS,
    probePollMs: e.PROBE_POLL_MS,
  };
}
