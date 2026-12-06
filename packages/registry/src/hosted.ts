/**
 * Client for the hosted Concordium Agent Registry service: the MCP endpoint (Streamable HTTP, via
 * the MCP SDK) and the REST check-badge route.
 *
 * - Every MCP call carries `network: "testnet"`; the hosted service defaults to MAINNET, so a call
 *   that names any other network is refused, and so are the two tools that take no network.
 *   Any payload that reports a `network` other than testnet is rejected.
 * - Results are kept in an LRU cache (with in-flight de-duplication).
 * - 429 and 503 responses close a shared gate until the `Retry-After` instant. Calls wait for the
 *   gate when the wait is short (`maxWaitMs`) and fail fast with {@link RateLimitedError} otherwise;
 *   nothing is sent while the gate is closed.
 *
 * OpenTab uses the hosted service only as a second opinion next to its own work, never as the
 * source of a decision: CI; onboarding (the CLI's `opentab init` and the registration scripts),
 * which compares every MCP-built parameter and message byte for byte with the codec's and stops the
 * step on a difference (an unreachable MCP is noted and skipped); Notary, whose MCP builders are
 * cross-checked locally the same way; and the hosted check-badge, which Meter and Scout read next to
 * their own badge recomputation. Decisions on the hot path read the chain directly (chain.ts) and
 * recompute badges locally (badge.ts).
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport, StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { FetchLike, Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { agentBadge, decodeTokenAddress, isAccountAddress } from './address.js';
import { toU64 } from './bytes.js';
import type { ExternalKeyId } from './cis8.js';
import { HOSTED_MCP_URL, HOSTED_NETWORK, HOSTED_REST_BASE } from './constants.js';
import { InvalidInputError, WrongNetworkError } from './errors.js';
import { LruCache } from './lru.js';
import { parseRetryAfter } from './retryAfter.js';

/** Tools that take no `network` argument; they are pure encoders, use address.ts instead. */
const NETWORKLESS_TOOLS = new Set(['parse_token_address', 'token_address']);

export class RateLimitedError extends Error {
  override readonly name = 'RateLimitedError';
  /** How long the service asked us to wait, in ms. */
  readonly retryAfterMs: number;

  constructor(retryAfterMs: number, cause?: unknown) {
    super(`hosted registry is rate limiting; retry in ${Math.ceil(retryAfterMs / 1000)} s`, cause === undefined ? undefined : { cause });
    this.retryAfterMs = retryAfterMs;
  }
}

/** The hosted tool answered with `isError: true`. */
export class HostedToolError extends Error {
  override readonly name = 'HostedToolError';
  readonly tool: string;

  constructor(tool: string, message: string) {
    super(`${tool}: ${message}`);
    this.tool = tool;
  }
}

/** A REST call returned a non-2xx status. */
export class HostedHttpError extends Error {
  override readonly name = 'HostedHttpError';
  readonly status: number;
  readonly body: unknown;

  constructor(status: number, message: string, body: unknown) {
    super(`HTTP ${status}: ${message}`);
    this.status = status;
    this.body = body;
  }
}

export interface HostedRegistryOptions {
  readonly mcpUrl?: string;
  readonly restBase?: string;
  /** LRU entries. Default 256. */
  readonly cacheSize?: number;
  /** Cache time-to-live in ms. Default 60 s. */
  readonly cacheTtlMs?: number;
  /** Retries after a 429/503. Default 2. */
  readonly maxRetries?: number;
  /** Longest `Retry-After` we are willing to sleep through, in ms. Default 10 s. */
  readonly maxWaitMs?: number;
  /** Backoff when a 429/503 carries no usable `Retry-After`. Default 1 s. */
  readonly defaultBackoffMs?: number;
  /** Per-request timeout in ms. Default 15 s. */
  readonly timeoutMs?: number;
  /** HTTP implementation for both MCP and REST (tests). Default: global fetch. */
  readonly fetch?: FetchLike;
  /** Replace the Streamable HTTP transport entirely (tests). */
  readonly transportFactory?: () => Transport;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
}

export interface HostedAgent {
  readonly tokenId: bigint;
  readonly tokenAddress: string;
  readonly ownerAccount: string;
  readonly agentUri: string | null;
  readonly metadataHash: string | null;
  readonly agentWallet: string | null;
  readonly status: 'Active' | 'Revoked';
  readonly raw: Readonly<Record<string, unknown>>;
}

export interface HostedBadgeCheck {
  readonly badgeValid: boolean;
  readonly tokenId: bigint | null;
  readonly tokenAddress: string | null;
  readonly cardSha256: string | null;
  readonly checks: Readonly<Record<string, unknown>>;
  readonly issues: readonly unknown[];
  readonly network: string;
  readonly raw: Readonly<Record<string, unknown>>;
}

const CLIENT_INFO = { name: 'opentab-registry', version: '0.0.0' };

function stableJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableJson).join(',')}]`;
  if (v !== null && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableJson(o[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v) ?? 'null';
}

function httpStatusOf(e: unknown): number | undefined {
  if (e instanceof StreamableHTTPError) return e.code;
  if (e instanceof HostedHttpError) return e.status;
  return undefined;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Reject payloads that say they are about another network. */
function assertTestnetPayload(v: unknown): void {
  if (isObject(v) && 'network' in v && v.network !== HOSTED_NETWORK) {
    throw new WrongNetworkError(HOSTED_NETWORK, String(v.network));
  }
}

function optString(o: Record<string, unknown>, k: string): string | null {
  const v = o[k];
  if (v === null || v === undefined) return null;
  if (typeof v !== 'string') throw new InvalidInputError(`hosted field ${k} is not a string`);
  return v;
}

function reqString(o: Record<string, unknown>, k: string): string {
  const v = optString(o, k);
  if (v === null) throw new InvalidInputError(`hosted field ${k} is missing`);
  return v;
}

/** Normalise the hosted `agent_of` payload. */
export function parseHostedAgent(v: unknown): HostedAgent {
  if (!isObject(v)) throw new InvalidInputError('hosted agent_of: not an object');
  assertTestnetPayload(v);
  const status = reqString(v, 'status');
  if (status !== 'Active' && status !== 'Revoked') throw new InvalidInputError(`hosted agent_of: unknown status ${status}`);
  const tokenId = toU64(typeof v.token_id === 'number' ? String(v.token_id) : reqString(v, 'token_id'), 'token_id');
  return {
    tokenId,
    tokenAddress: reqString(v, 'token_address'),
    ownerAccount: reqString(v, 'owner_account'),
    agentUri: optString(v, 'agent_uri'),
    metadataHash: optString(v, 'metadata_hash_hex'),
    agentWallet: optString(v, 'agent_wallet'),
    status,
    raw: v,
  };
}

/** Normalise a check-badge verdict (REST or MCP `check_badge` for one badge). */
export function parseHostedBadgeCheck(v: unknown): HostedBadgeCheck {
  if (!isObject(v)) throw new InvalidInputError('check-badge: not an object');
  assertTestnetPayload(v);
  if (typeof v.badge_valid !== 'boolean') throw new InvalidInputError('check-badge: badge_valid is not a boolean');
  const checks = isObject(v.checks) ? v.checks : {};
  const issues = Array.isArray(v.issues) ? v.issues : [];
  const rawId = v.token_id;
  const tokenId =
    typeof rawId === 'number' || typeof rawId === 'string' ? toU64(typeof rawId === 'number' ? String(rawId) : rawId, 'token_id') : null;
  return {
    badgeValid: v.badge_valid,
    tokenId,
    tokenAddress: optString(v, 'token_address'),
    cardSha256: optString(v, 'card_sha256'),
    checks,
    issues,
    network: typeof v.network === 'string' ? v.network : HOSTED_NETWORK,
    raw: v,
  };
}

type ToolResult = Awaited<ReturnType<Client['callTool']>>;

function textOf(result: ToolResult): string {
  const content = 'content' in result && Array.isArray(result.content) ? result.content : [];
  return content
    .filter((c): c is { type: 'text'; text: string } => isObject(c) && c.type === 'text' && typeof c.text === 'string')
    .map((c) => c.text)
    .join('');
}

export class HostedRegistry {
  readonly network = HOSTED_NETWORK;
  readonly #mcpUrl: string;
  readonly #restBase: string;
  readonly #maxRetries: number;
  readonly #maxWaitMs: number;
  readonly #defaultBackoffMs: number;
  readonly #timeoutMs: number;
  readonly #baseFetch: FetchLike;
  readonly #transportFactory: (() => Transport) | undefined;
  readonly #now: () => number;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #cache: LruCache<{ value: unknown }>;
  readonly #inflight = new Map<string, Promise<unknown>>();
  #client: Client | undefined;
  #connecting: Promise<Client> | undefined;
  #blockedUntil = 0;

  constructor(opts: HostedRegistryOptions = {}) {
    this.#mcpUrl = opts.mcpUrl ?? HOSTED_MCP_URL;
    this.#restBase = (opts.restBase ?? HOSTED_REST_BASE).replace(/\/+$/, '');
    this.#maxRetries = opts.maxRetries ?? 2;
    this.#maxWaitMs = opts.maxWaitMs ?? 10_000;
    this.#defaultBackoffMs = opts.defaultBackoffMs ?? 1_000;
    this.#timeoutMs = opts.timeoutMs ?? 15_000;
    this.#baseFetch = opts.fetch ?? ((url, init) => fetch(url, init));
    this.#transportFactory = opts.transportFactory;
    this.#now = opts.now ?? Date.now;
    this.#sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.#cache = new LruCache({ max: opts.cacheSize ?? 256, ttlMs: opts.cacheTtlMs ?? 60_000, now: this.#now });
  }

  /** Milliseconds until the rate-limit gate opens (0 when open). */
  get retryAfterMs(): number {
    return Math.max(0, this.#blockedUntil - this.#now());
  }

  /** fetch wrapper shared by MCP and REST: records 429/503 `Retry-After` in the gate. */
  readonly #fetch: FetchLike = async (url, init) => {
    const res = await this.#baseFetch(url, init);
    if (res.status === 429 || res.status === 503) {
      const wait = parseRetryAfter(res.headers.get('retry-after'), this.#now()) ?? this.#defaultBackoffMs;
      this.#blockedUntil = Math.max(this.#blockedUntil, this.#now() + wait);
    }
    return res;
  };

  async #waitForGate(): Promise<void> {
    const wait = this.#blockedUntil - this.#now();
    if (wait <= 0) return;
    if (wait > this.#maxWaitMs) throw new RateLimitedError(wait);
    await this.#sleep(wait);
  }

  async #withRetry<T>(op: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      await this.#waitForGate();
      try {
        return await op();
      } catch (e) {
        const status = httpStatusOf(e);
        if (status !== 429 && status !== 503) throw e;
        if (attempt >= this.#maxRetries) throw new RateLimitedError(Math.max(this.retryAfterMs, 0), e);
      }
    }
  }

  async #cached<T>(key: string, useCache: boolean, op: () => Promise<T>): Promise<T> {
    if (useCache) {
      const hit = this.#cache.get(key);
      if (hit !== undefined) return hit.value as T;
      const pending = this.#inflight.get(key);
      if (pending !== undefined) return pending as Promise<T>;
    }
    const p = this.#withRetry(op).then((value) => {
      this.#cache.set(key, { value });
      return value;
    });
    if (useCache) {
      this.#inflight.set(key, p);
      void p.then(
        () => this.#inflight.delete(key),
        () => this.#inflight.delete(key),
      );
    }
    return p;
  }

  #connect(): Promise<Client> {
    if (this.#client) return Promise.resolve(this.#client);
    this.#connecting ??= (async () => {
      const transport =
        this.#transportFactory?.() ??
        new StreamableHTTPClientTransport(new URL(this.#mcpUrl), { fetch: this.#fetch });
      const client = new Client(CLIENT_INFO, { capabilities: {} });
      await client.connect(transport, { timeout: this.#timeoutMs });
      this.#client = client;
      return client;
    })().finally(() => {
      this.#connecting = undefined;
    });
    return this.#connecting;
  }

  async #callOnce(name: string, args: Record<string, unknown>): Promise<unknown> {
    const client = await this.#connect();
    let result: ToolResult;
    try {
      result = await client.callTool({ name, arguments: args }, undefined, { timeout: this.#timeoutMs });
    } catch (e) {
      // A lost session or a closed transport: start over on the next call.
      if (httpStatusOf(e) === 404 || httpStatusOf(e) === 400) await this.#reset();
      throw e;
    }
    if ('isError' in result && result.isError === true) throw new HostedToolError(name, textOf(result) || 'tool error');
    let value: unknown;
    if ('structuredContent' in result && result.structuredContent !== undefined) value = result.structuredContent;
    else {
      const text = textOf(result);
      try {
        value = JSON.parse(text);
      } catch {
        value = text;
      }
    }
    assertTestnetPayload(value);
    return value;
  }

  async #reset(): Promise<void> {
    const c = this.#client;
    this.#client = undefined;
    await c?.close().catch(() => undefined);
  }

  /**
   * Call any hosted tool with `network: "testnet"` added. Returns the parsed JSON payload (or the
   * text when it is not JSON). Cached unless `cache: false`.
   */
  async callTool(name: string, args: Readonly<Record<string, unknown>> = {}, opts: { readonly cache?: boolean } = {}): Promise<unknown> {
    if (!/^[a-z][a-z0-9_]*$/.test(name)) throw new InvalidInputError(`bad tool name ${name}`);
    if (NETWORKLESS_TOOLS.has(name)) {
      throw new InvalidInputError(`${name} takes no network; use the local encoders in address.ts`);
    }
    if ('network' in args && args.network !== HOSTED_NETWORK) {
      throw new InvalidInputError(`refusing network ${String(args.network)}: this client only queries testnet`);
    }
    const full = { ...args, network: HOSTED_NETWORK };
    return this.#cached(`mcp:${name}:${stableJson(full)}`, opts.cache ?? true, () => this.#callOnce(name, full));
  }

  /** MCP `agent_of` on testnet; `null` when the agent does not exist. */
  async agentOf(tokenId: bigint | number | string): Promise<HostedAgent | null> {
    const v = await this.callTool('agent_of', { token_id: toU64(tokenId, 'token id').toString() });
    return v === null ? null : parseHostedAgent(v);
  }

  /** MCP `get_agent_wallet` on testnet. */
  async getAgentWallet(tokenId: bigint | number | string): Promise<string | null> {
    const v = await this.callTool('get_agent_wallet', { token_id: toU64(tokenId, 'token id').toString() });
    if (v === null) return null;
    if (!isObject(v)) throw new InvalidInputError('get_agent_wallet: not an object');
    return optString(v, 'agent_wallet');
  }

  /** MCP `owner_of_key` on testnet (raw payload; `null` when unbound). */
  ownerOfKey(key: ExternalKeyId): Promise<unknown> {
    return this.callTool('owner_of_key', {
      external_key: { namespace: key.namespace, key_type: key.keyType, public_key_hex: key.publicKey },
    });
  }

  /** MCP `contract_info` on testnet (addresses, module refs, admins). */
  contractInfo(): Promise<unknown> {
    return this.callTool('contract_info');
  }

  /**
   * REST `GET /v1/check-badge/<badge>?network=testnet`. The badge is validated locally first: it
   * must be a token address of the testnet CIS-8004 registry.
   */
  async checkBadge(badge: string, opts: { readonly cache?: boolean } = {}): Promise<HostedBadgeCheck> {
    // Decoding and re-encoding pins the registry contract and the canonical spelling, so nothing
    // but a base58 badge of a testnet CIS-8004 agent can reach the URL path.
    const t = decodeTokenAddress(badge);
    if (t.tokenId === null || agentBadge(t.tokenId) !== badge) throw new InvalidInputError('not a testnet CIS-8004 badge');
    const url = `${this.#restBase}/v1/check-badge/${badge}?network=${HOSTED_NETWORK}`;
    return this.#cached(`rest:check-badge:${badge}`, opts.cache ?? true, async () => {
      const raw = await this.#getJson(url);
      const verdict = parseHostedBadgeCheck(raw);
      if (verdict.tokenAddress !== null && verdict.tokenAddress !== badge) {
        throw new InvalidInputError(`check-badge answered for ${verdict.tokenAddress}, asked ${badge}`);
      }
      return verdict;
    });
  }

  /** REST check of every badge an account owns (`/v1/check-badge/<account>?network=testnet`), raw payload. */
  async checkAccountBadges(account: string, opts: { readonly cache?: boolean } = {}): Promise<unknown> {
    if (!isAccountAddress(account)) throw new InvalidInputError('not an account address');
    const url = `${this.#restBase}/v1/check-badge/${account}?network=${HOSTED_NETWORK}`;
    return this.#cached(`rest:check-badge:${account}`, opts.cache ?? true, () => this.#getJson(url));
  }

  async #getJson(url: string): Promise<unknown> {
    const res = await this.#fetch(url, {
      method: 'GET',
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(this.#timeoutMs),
    });
    const text = await res.text();
    let body: unknown = text;
    try {
      body = JSON.parse(text);
    } catch {
      // keep the text
    }
    if (!res.ok) {
      const msg = isObject(body) && typeof body.message === 'string' ? body.message : res.statusText;
      throw new HostedHttpError(res.status, msg, body);
    }
    assertTestnetPayload(body);
    return body;
  }

  /** Drop every cached result. */
  clearCache(): void {
    this.#cache.clear();
  }

  async close(): Promise<void> {
    await this.#reset();
  }
}
