/**
 * Typed fetch client for the indexer / standing API. Every response is validated with the zod
 * schemas in schemas.ts; a response that does not match fails closed with `IndexerApiError`
 * (`invalid_response`). Browser-safe: global fetch, AbortSignal and URL only.
 */
import type { z } from 'zod';
import {
  type AgentDetail,
  agentDetailSchema,
  agentPageSchema,
  type AgentSummary,
  type Anchors,
  anchorsSchema,
  apiErrorSchema,
  type BureauEvent,
  bureauEventPageSchema,
  type BureauModule,
  bureauModuleSchema,
  type BureauEventKind,
  type Cis8Key,
  cis8KeyPageSchema,
  cis8KeySchema,
  type Explain,
  explainSchema,
  type Health,
  healthSchema,
  type Ledger,
  ledgerSchema,
  type LineRecord,
  lineRecordSchema,
  type MetricsSummary,
  metricsSummarySchema,
  type OwnerRow,
  ownerPageSchema,
  type Page,
  type ReviewAccepted,
  reviewAcceptedSchema,
  type ReviewRequest,
  type SellerRecord,
  sellerRecordSchema,
  type Standing,
  standingSchema,
  type TabRecord,
  tabRecordSchema,
  type TxDetail,
  txDetailSchema,
  type WalletHistory,
  walletHistorySchema,
} from './schemas.js';

/** A non-2xx answer (with the server's error code), a timeout, or a response that fails validation. */
export class IndexerApiError extends Error {
  override readonly name = 'IndexerApiError';
  /** HTTP status, or 0 when no response arrived. */
  readonly status: number;
  /** The server's snake_case code, or `network_error` / `timeout` / `invalid_response`. */
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface IndexerClientOptions {
  /** Base URL of the indexer (configuration, for example `INDEXER_URL`). */
  readonly baseUrl: string;
  /** Default: global fetch. */
  readonly fetch?: FetchLike;
  /** Per-request timeout. Default 10 s. */
  readonly timeoutMs?: number;
  /** Largest response body accepted. Default 4 MiB. */
  readonly maxResponseBytes?: number;
}

export interface AgentQuery {
  readonly status?: 'Active' | 'Revoked';
  readonly owner?: string;
  /** At most 500. */
  readonly limit?: number;
  readonly cursor?: string;
}

export interface PageQuery {
  readonly limit?: number;
  readonly cursor?: string;
}

export interface Cis8KeyQuery extends PageQuery {
  readonly owner?: string;
  readonly namespace?: string;
  readonly status?: 'Active' | 'Revoked';
}

export interface BureauEventQuery {
  /** A block height (events after it) or the `next` cursor of a previous page. */
  readonly since?: string;
  readonly kind?: BureauEventKind;
  readonly limit?: number;
}

type Query = Readonly<Record<string, string | number | undefined>>;

export class IndexerClient {
  readonly #base: string;
  readonly #fetch: FetchLike;
  readonly #timeoutMs: number;
  readonly #maxBytes: number;

  constructor(opts: IndexerClientOptions) {
    const url = new URL(opts.baseUrl);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new TypeError('indexer baseUrl must be http(s)');
    this.#base = url.toString().replace(/\/+$/, '');
    this.#fetch = opts.fetch ?? ((input, init) => fetch(input, init));
    this.#timeoutMs = opts.timeoutMs ?? 10_000;
    this.#maxBytes = opts.maxResponseBytes ?? 4 * 1024 * 1024;
  }

  /** The normalized base URL (no trailing slash). */
  get baseUrl(): string {
    return this.#base;
  }

  agents(q: AgentQuery = {}): Promise<Page<AgentSummary>> {
    return this.#get('/v1/agents', agentPageSchema, { status: q.status, owner: q.owner, limit: q.limit, cursor: q.cursor });
  }

  agent(token: bigint | string): Promise<AgentDetail> {
    return this.#get(`/v1/agents/${seg(token)}`, agentDetailSchema);
  }

  walletHistory(token: bigint | string): Promise<WalletHistory> {
    return this.#get(`/v1/agents/${seg(token)}/wallet-history`, walletHistorySchema);
  }

  owners(q: PageQuery = {}): Promise<Page<OwnerRow>> {
    return this.#get('/v1/owners', ownerPageSchema, { limit: q.limit, cursor: q.cursor });
  }

  cis8Keys(q: Cis8KeyQuery = {}): Promise<Page<Cis8Key>> {
    return this.#get('/v1/cis8/keys', cis8KeyPageSchema, {
      owner: q.owner,
      namespace: q.namespace,
      status: q.status,
      limit: q.limit,
      cursor: q.cursor,
    });
  }

  cis8Key(namespace: string, keyId: string): Promise<Cis8Key> {
    return this.#get(`/v1/cis8/keys/${seg(namespace)}/${seg(keyId)}`, cis8KeySchema);
  }

  seller(token: bigint | string): Promise<SellerRecord> {
    return this.#get(`/v1/bureau/sellers/${seg(token)}`, sellerRecordSchema);
  }

  line(lineId: bigint | string): Promise<LineRecord> {
    return this.#get(`/v1/bureau/lines/${seg(lineId)}`, lineRecordSchema);
  }

  tab(tabId: bigint | string): Promise<TabRecord> {
    return this.#get(`/v1/bureau/tabs/${seg(tabId)}`, tabRecordSchema);
  }

  /** The module tab_bureau runs, the expected one and the module history (`GET /v1/bureau/module`). */
  bureauModule(): Promise<BureauModule> {
    return this.#get('/v1/bureau/module', bureauModuleSchema);
  }

  bureauEvents(q: BureauEventQuery = {}): Promise<Page<BureauEvent>> {
    return this.#get('/v1/bureau/events', bureauEventPageSchema, { since: q.since, kind: q.kind, limit: q.limit });
  }

  standing(key: string): Promise<Standing> {
    return this.#get(`/v1/standing/${seg(key)}`, standingSchema);
  }

  explain(key: string): Promise<Explain> {
    return this.#get(`/v1/standing/${seg(key)}/explain`, explainSchema);
  }

  requestReview(body: ReviewRequest): Promise<ReviewAccepted> {
    return this.#request('/v1/review', reviewAcceptedSchema, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(body),
    });
  }

  tx(hash: string): Promise<TxDetail> {
    return this.#get(`/v1/tx/${seg(hash)}`, txDetailSchema);
  }

  metricsSummary(): Promise<MetricsSummary> {
    return this.#get('/v1/metrics/summary', metricsSummarySchema);
  }

  ledger(): Promise<Ledger> {
    return this.#get('/v1/metrics/ledger', ledgerSchema);
  }

  anchors(): Promise<Anchors> {
    return this.#get('/v1/anchors', anchorsSchema);
  }

  health(): Promise<Health> {
    return this.#request('/healthz', healthSchema, { method: 'GET', headers: { accept: 'application/json' } }, true);
  }

  #get<S extends z.ZodType>(path: string, schema: S, query: Query = {}): Promise<z.infer<S>> {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(query)) if (v !== undefined) params.set(k, String(v));
    const qs = params.toString();
    return this.#request(qs === '' ? path : `${path}?${qs}`, schema, { method: 'GET', headers: { accept: 'application/json' } });
  }

  async #request<S extends z.ZodType>(path: string, schema: S, init: RequestInit, acceptAnyStatus = false): Promise<z.infer<S>> {
    let res: Response;
    try {
      res = await this.#fetch(`${this.#base}${path}`, { ...init, signal: AbortSignal.timeout(this.#timeoutMs) });
    } catch (e) {
      const timedOut = e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError');
      throw new IndexerApiError(0, timedOut ? 'timeout' : 'network_error', timedOut ? 'indexer request timed out' : `indexer unreachable: ${messageOf(e)}`);
    }
    const body = await readJson(res, this.#maxBytes);
    if (!res.ok && !acceptAnyStatus) {
      const err = apiErrorSchema.safeParse(body);
      if (err.success) throw new IndexerApiError(res.status, err.data.error, err.data.message);
      throw new IndexerApiError(res.status, 'http_error', `indexer answered HTTP ${res.status}`);
    }
    const parsed = schema.safeParse(body);
    if (!parsed.success) {
      throw new IndexerApiError(res.status, 'invalid_response', `indexer response does not match the contract: ${parsed.error.issues[0]?.message ?? 'invalid'}`);
    }
    return parsed.data;
  }
}

/** Encode one path segment; rejects empty segments and dot segments. */
function seg(v: bigint | string): string {
  const s = typeof v === 'bigint' ? v.toString() : v;
  if (s.length === 0 || s === '.' || s === '..' || s.length > 512) throw new TypeError(`invalid path segment ${JSON.stringify(s)}`);
  return encodeURIComponent(s);
}

async function readJson(res: Response, maxBytes: number): Promise<unknown> {
  const declared = Number(res.headers.get('content-length') ?? '0');
  if (declared > maxBytes) throw new IndexerApiError(res.status, 'invalid_response', 'indexer response too large');
  const text = await readText(res, maxBytes);
  if (text === '') return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new IndexerApiError(res.status, 'invalid_response', 'indexer response is not JSON');
  }
}

async function readText(res: Response, maxBytes: number): Promise<string> {
  if (res.body === null) return '';
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let out = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new IndexerApiError(res.status, 'invalid_response', 'indexer response too large');
    }
    out += decoder.decode(value, { stream: true });
  }
  return out + decoder.decode();
}

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
