/**
 * Environment configuration of tab-gate. Everything is validated at startup; a bad value stops the
 * process. Secrets are never in the environment, only paths to owner-only files.
 */
import { type ContractAddress, isAccountAddress, parseContractAddress } from '@opentab/codec';
import { type PaidTool, parsePaidTools } from '@opentab/mcp/wire';
import { z } from 'zod';
import type { TabGateMode } from './app.js';
import { checkMcpTools } from './mcp.js';
import type { HandshakeSettings } from './handshake.js';
import { parsePrices, type PriceRule } from './prices.js';

export interface TabGateEnv {
  readonly host: string;
  readonly port: number;
  readonly publicUrl: string;
  readonly upstream: URL;
  readonly sellerToken: bigint;
  readonly bureau: ContractAddress;
  readonly prices: readonly PriceRule[];
  readonly facilitatorUrl: string;
  readonly keydSocket: string | null;
  readonly keydSellerKey: string;
  readonly mode: TabGateMode;
  readonly passthroughSecretFile: string | null;
  readonly storePath: string;
  /** Override of the 402 `payTo`; default: the seller's registered snapshot wallet. */
  readonly payTo: string | null;
  /** Offer x402 `exact` at this price per call (microCCD); null to offer tabs only. */
  readonly exactPriceMicroCcd: bigint | null;
  readonly grpc: { readonly host: string; readonly port: number; readonly timeoutMs: number };
  /**
   * The finalized-block watcher's client. The web-sdk applies a client's call deadline to server
   * streams too, so the stream gets its own client with a long deadline (`GRPC_STREAM_TIMEOUT_MS`,
   * default 24 h) instead of being cut every `GRPC_TIMEOUT_MS`.
   */
  readonly grpcStream: { readonly host: string; readonly port: number; readonly timeoutMs: number };
  readonly reportIntervalMs: number;
  readonly upstreamTimeoutMs: number;
  /** Largest request body read and forwarded, in bytes. */
  readonly maxRequestBytes: number;
  /** The handshake's P1 checks, rate limits, client source and cache TTL (`handshake.ts`). */
  readonly handshake: HandshakeSettings;
  /** The agent's A2A endpoint relaying the handshake's A2A binding (`HANDSHAKE_A2A_URL`), or null. */
  readonly handshakeA2aUrl: string | null;
  /** The priced routes served as MCP tools at `POST /mcp` (`MCP_TOOLS`); null: no MCP endpoint. */
  readonly mcpTools: readonly PaidTool[] | null;
}

const int = (min: number, max: number) => z.coerce.number().int().min(min).max(max);
const u64 = z.string().regex(/^(0|[1-9][0-9]{0,19})$/).transform(BigInt).refine((v) => v < 1n << 64n, 'out of u64 range');
const httpUrl = z.url({ protocol: /^https?$/ });
const on = z.enum(['on', 'off']).default('on').transform((v) => v === 'on');

const schema = z.object({
  HOST: z.string().min(1).default('0.0.0.0'),
  PORT: int(1, 65535).default(8403),
  PUBLIC_URL: httpUrl,
  UPSTREAM_URL: httpUrl,
  SELLER_TOKEN: u64,
  BUREAU: z.string().min(3),
  PRICES: z.string().min(2).max(64 * 1024),
  FACILITATOR_URL: httpUrl,
  KEYD_SOCKET: z.string().min(1).optional(),
  KEYD_SELLER_KEY: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/).default('seller'),
  MODE: z.enum(['full', 'passthrough']).default('full'),
  PASSTHROUGH_SECRET_FILE: z.string().min(1).optional(),
  STORE_PATH: z.string().min(1).default('/data/tab-gate.sqlite'),
  PAY_TO: z.string().refine(isAccountAddress, 'not an account address').optional(),
  EXACT_PRICE_MICROCCD: u64.optional(),
  GRPC_HOST: z.string().min(1).default('grpc.testnet.concordium.com'),
  GRPC_PORT: int(1, 65535).default(20000),
  GRPC_TIMEOUT_MS: int(1_000, 120_000).default(15_000),
  GRPC_STREAM_TIMEOUT_MS: int(60_000, 7 * 86_400_000).default(86_400_000),
  REPORT_INTERVAL_MS: int(1_000, 3_600_000).default(30_000),
  UPSTREAM_TIMEOUT_MS: int(100, 600_000).default(30_000),
  MAX_REQUEST_BYTES: int(1, 64 * 1024 * 1024).default(1024 * 1024),
  // P1 handshake checks (docs/threat-model.md §5.4), each on unless set to `off`. The defaults here
  // are DEFAULT_HANDSHAKE's (handshake.ts); a test keeps them equal.
  HANDSHAKE_BADGE_CHECK: on,
  HANDSHAKE_CREDENTIAL_CHECK: on,
  HANDSHAKE_CARD_CHECK: on,
  // Token buckets: a burst, then a steady rate per minute. A burst of 0 turns the limit off.
  HANDSHAKE_BADGE_BURST: int(0, 10_000).default(5),
  HANDSHAKE_BADGE_PER_MINUTE: int(1, 60_000).default(6),
  HANDSHAKE_SOURCE_BURST: int(0, 10_000).default(30),
  HANDSHAKE_SOURCE_PER_MINUTE: int(1, 60_000).default(60),
  HANDSHAKE_CACHE_TTL_MS: int(0, 3_600_000).default(300_000),
  TRUST_PROXY: z.enum(['0', '1']).default('0'),
  // The seller agent's A2A endpoint (its card's JSON-RPC interface), when the agent relays the
  // handshake's A2A binding to this gate: hellos dialled there name it in aud.url.
  HANDSHAKE_A2A_URL: httpUrl
    .refine((s) => {
      const u = new URL(s);
      return u.username === '' && u.password === '' && u.hash === '' && !s.includes('#');
    }, 'no credentials or fragment')
    .optional(),
  // A JSON list of tools over priced routes (@opentab/mcp's PaidTool), e.g. Meter's meterMcpToolsJson().
  MCP_TOOLS: z.string().min(2).max(256 * 1024).optional(),
});

/** A token bucket of `burst` requests refilled at `perMinute`; null when the burst is 0 (off). */
function bucket(burst: number, perMinute: number): { readonly capacity: number; readonly refillPerSecond: number } | null {
  return burst === 0 ? null : { capacity: burst, refillPerSecond: perMinute / 60 };
}

/** Reads the configuration; an empty variable counts as unset. */
export function loadEnv(env: Readonly<Record<string, string | undefined>>): TabGateEnv {
  const set = Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined && v.trim() !== ''));
  const parsed = schema.safeParse(set);
  if (!parsed.success) {
    throw new Error(`invalid configuration: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
  }
  const e = parsed.data;
  let bureau: ContractAddress;
  try {
    bureau = parseContractAddress(e.BUREAU);
  } catch {
    throw new Error('BUREAU: expected <index,subindex>');
  }
  if (e.MODE === 'passthrough' && e.PASSTHROUGH_SECRET_FILE === undefined) {
    throw new Error('MODE=passthrough needs PASSTHROUGH_SECRET_FILE');
  }
  if (e.MODE === 'passthrough' && e.EXACT_PRICE_MICROCCD !== undefined) {
    throw new Error('in passthrough mode the upstream keeps its own x402 exact path; unset EXACT_PRICE_MICROCCD');
  }
  const prices = parsePrices(e.PRICES);
  let mcpTools: PaidTool[] | null = null;
  if (e.MCP_TOOLS !== undefined) {
    if (e.MODE !== 'full') throw new Error('MCP_TOOLS needs MODE=full');
    mcpTools = parsePaidTools(e.MCP_TOOLS);
    checkMcpTools(mcpTools, prices);
  }
  return {
    host: e.HOST,
    port: e.PORT,
    publicUrl: new URL(e.PUBLIC_URL).origin,
    upstream: new URL(e.UPSTREAM_URL),
    sellerToken: e.SELLER_TOKEN,
    bureau,
    prices,
    facilitatorUrl: e.FACILITATOR_URL,
    keydSocket: e.KEYD_SOCKET ?? null,
    keydSellerKey: e.KEYD_SELLER_KEY,
    mode: e.MODE,
    passthroughSecretFile: e.PASSTHROUGH_SECRET_FILE ?? null,
    storePath: e.STORE_PATH,
    payTo: e.PAY_TO ?? null,
    exactPriceMicroCcd: e.EXACT_PRICE_MICROCCD ?? null,
    grpc: { host: e.GRPC_HOST, port: e.GRPC_PORT, timeoutMs: e.GRPC_TIMEOUT_MS },
    grpcStream: { host: e.GRPC_HOST, port: e.GRPC_PORT, timeoutMs: e.GRPC_STREAM_TIMEOUT_MS },
    reportIntervalMs: e.REPORT_INTERVAL_MS,
    upstreamTimeoutMs: e.UPSTREAM_TIMEOUT_MS,
    maxRequestBytes: e.MAX_REQUEST_BYTES,
    handshake: {
      badgeCheck: e.HANDSHAKE_BADGE_CHECK,
      credentialCheck: e.HANDSHAKE_CREDENTIAL_CHECK,
      cardCheck: e.HANDSHAKE_CARD_CHECK,
      perBadgeLimit: bucket(e.HANDSHAKE_BADGE_BURST, e.HANDSHAKE_BADGE_PER_MINUTE),
      perSourceLimit: bucket(e.HANDSHAKE_SOURCE_BURST, e.HANDSHAKE_SOURCE_PER_MINUTE),
      trustProxy: e.TRUST_PROXY === '1',
      cacheTtlMs: e.HANDSHAKE_CACHE_TTL_MS,
    },
    // WHATWG canonical form: aud.url is compared byte for byte.
    handshakeA2aUrl: e.HANDSHAKE_A2A_URL === undefined ? null : new URL(e.HANDSHAKE_A2A_URL).href,
    mcpTools,
  };
}
