/**
 * Notary's environment. Empty variables count as unset; errors name variables, never values.
 */
import { envFields, loadEnv } from '@opentab/agent-kit';
import { parseContractAddress } from '@opentab/codec';
import { isAccountAddress, TESTNET_CAIP2, TESTNET_GRPC_HOST, TESTNET_GRPC_PORT } from '@opentab/registry';
import { z } from 'zod';
import { proxyModeOf } from './free.js';

const onOff = (fallback: 'on' | 'off') => z.enum(['on', 'off']).default(fallback).transform((v) => v === 'on');
const U64_RE = /^(0|[1-9][0-9]{0,19})$/;

export const notaryEnvShape = {
  PORT: envFields.port(8080),
  API_PORT: envFields.port(8081),
  PUBLIC_BASE_URL: envFields.publicBaseUrl(),
  TAB_GATE_URL: envFields.serviceUrl().optional(),
  BUREAU: z.string().min(3).max(64),
  CARDS_DIR: z.string().min(1).optional(),
  CARD_SHA256: z.string().regex(/^[0-9a-f]{64}$/, 'expected 64 lowercase hex digits').optional(),
  /** Enables prose edits and lint explanations in repairs; without it repairs use templates. */
  ANTHROPIC_API_KEY: envFields.anthropicApiKey().optional(),
  /** The facilitator (x402 exact verify/settle for repairs). Without it, or SELLER_TOKEN, repairs answer 503. */
  FACILITATOR_URL: envFields.serviceUrl().optional(),
  /** Notary's CIS-8004 token (the exact payment's `extra.sellerToken`). */
  SELLER_TOKEN: z.string().regex(U64_RE, 'expected a u64 decimal string').optional(),
  /** Notary's agentWallet; default: read from the registry for SELLER_TOKEN at start. */
  PAY_TO: z.string().refine(isAccountAddress, 'not an account address').optional(),
  NETWORK: z.string().regex(/^ccd:[0-9a-f]{32}$/, 'expected a Concordium CAIP-2 id').default(TESTNET_CAIP2),
  /** Use the hosted registry MCP builders (cross-checked locally) and the hosted check-badge. */
  HOSTED_REGISTRY: onOff('on'),
  /** Free lints and rechecks running at once, in all and per client (`free.ts`). */
  FREE_CONCURRENCY: envFields.int(1, 256, 8),
  FREE_PER_CLIENT: envFields.int(1, 256, 2),
  /** How long a free lint or recheck answer is kept, ms (0 keeps none). */
  FREE_CACHE_TTL_MS: envFields.int(0, 3_600_000, 60_000),
  /** Paid repairs asking the model at once (429 `repairs_busy` beyond). */
  REPAIR_CONCURRENCY: envFields.int(1, 64, 4),
  /**
   * How the client of a free request is found (`free.ts`): railway, last-hop, true, false, 1, 0.
   * Unset: railway on Railway (whose edge sets X-Real-IP), else the socket address.
   */
  TRUST_PROXY: z.enum(['railway', 'last-hop', 'true', 'false', '1', '0']).optional(),
  GRPC_HOST: z.string().min(1).default(TESTNET_GRPC_HOST),
  GRPC_PORT: envFields.int(1, 65_535, TESTNET_GRPC_PORT),
  LOG_LEVEL: envFields.logLevel(),
};

export type NotaryEnv = ReturnType<typeof loadNotaryEnv>;

export function loadNotaryEnv(env: Readonly<Record<string, string | undefined>> = process.env) {
  const e = loadEnv(notaryEnvShape, env);
  let bureau;
  try {
    bureau = parseContractAddress(e.BUREAU);
  } catch {
    throw new Error('invalid configuration: BUREAU: expected <index,subindex>');
  }
  if ((e.CARDS_DIR === undefined) !== (e.CARD_SHA256 === undefined)) throw new Error('invalid configuration: CARDS_DIR and CARD_SHA256 go together');
  if (e.PORT === e.API_PORT) throw new Error('invalid configuration: PORT and API_PORT must differ');
  if (e.SELLER_TOKEN !== undefined && BigInt(e.SELLER_TOKEN) >= 1n << 64n) throw new Error('invalid configuration: SELLER_TOKEN: out of u64 range');
  return { ...e, bureau, sellerToken: e.SELLER_TOKEN === undefined ? null : BigInt(e.SELLER_TOKEN), proxyMode: proxyModeOf(e.TRUST_PROXY, env) };
}
