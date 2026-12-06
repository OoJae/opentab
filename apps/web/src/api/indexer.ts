/**
 * The indexer / standing API, as the web app uses it. Every response schema and type comes from
 * @opentab/indexer-client (services/indexer/API.md is the contract); this module adds the small
 * port the pages depend on and its HTTP adapter over the app's fetch helper (timeouts, size caps,
 * `{ error, message }` bodies as ApiError, no credentials, no redirects).
 */
import {
  agentDetailSchema,
  bureauEventPageSchema,
  bureauModuleSchema,
  ciShareSchema,
  decimalSchema,
  explainSchema,
  ledgerSchema,
  lineRecordSchema,
  metricsSchema as indexerMetricsSchema,
  paidCallsSourceSchema,
  reviewAcceptedSchema,
  sellerRecordSchema,
  standingKeySchema,
  standingSchema,
  tabRecordSchema,
  txDetailSchema,
  type AgentDetail,
  type BureauEvent,
  type BureauEventKind,
  type BureauModule,
  type Explain,
  type Ledger,
  type LineRecord,
  type Page,
  type ReviewRequest,
  type SellerRecord,
  type Standing,
  type TabRecord,
  type TxDetail,
} from '@opentab/indexer-client';
import { z } from 'zod';
import { type FetchFn, joinUrl, requestJson } from '../lib/http.js';

export {
  agentDetailSchema,
  standingSchema,
  txDetailSchema,
  type AgentDetail,
  type AgentEvent,
  type AgentSummary,
  type BureauEvent,
  type BureauEventKind,
  type BureauModule,
  type BureauModuleEntry,
  type CiShare,
  type Cis8Key,
  type LedgerLine,
  type LineRecord,
  type Page,
  type PaidCallsSource,
  type ReviewRequest,
  type SellerRecord,
  type Standing,
  type TabRecord,
  type TxDetail,
} from '@opentab/indexer-client';

/** The standing explanation (`GET /v1/standing/:key/explain`). */
export type Explanation = Explain;
/** The three-line € ledger (`GET /v1/metrics/ledger`). */
export type MetricsLedger = Ledger;

/**
 * Metrics as the dashboard reads them: the indexer's metrics, with `settledCalls` and
 * `notaryPaidRepairs` optional so the page still reads an indexer deployed before them (it then
 * shows "not measured yet" for both).
 */
export const metricsSchema = indexerMetricsSchema.extend({
  settledCalls: decimalSchema.optional(),
  notaryPaidRepairs: decimalSchema.optional(),
});
export type Metrics = z.infer<typeof metricsSchema>;

/**
 * The part of `ours` the STAGED accounts account for: the owners and agentWallets of the agents
 * docs/deployments/testnet.json marks `staged` (docs/provenance.md: O3, O3p, W_lapse1 to W_lapse3).
 * The indexer does not report it yet (services/indexer/API.md); it has the metrics' own keys (so a
 * metric the indexer adds is a key here too), each optional, and the dashboard says "included, not
 * reported" for any it lacks.
 */
export const stagedShareSchema = metricsSchema.omit({ paidCallsPerSponsoredTx: true }).partial();
export type StagedShare = z.infer<typeof stagedShareSchema>;
/**
 * `ci` (CI's part of the by-account metrics), `staged` (the STAGED accounts' part) and
 * `paidCallsSource` are optional, so the page still reads an indexer deployed before them: it then
 * says CI or STAGED is included without its share.
 */
const metricsSummarySchema = z.object({
  ours: metricsSchema,
  external: metricsSchema,
  ci: ciShareSchema.optional(),
  staged: stagedShareSchema.optional(),
  paidCallsSource: paidCallsSourceSchema.nullable().optional(),
  generatedAt: z.iso.datetime(),
});
export type MetricsSummary = z.infer<typeof metricsSummarySchema>;

/** A query of `GET /v1/bureau/events`: `since` is a block height or the `next` cursor of the page before. */
export interface BureauEventQuery {
  readonly kind?: BureauEventKind;
  readonly since?: string;
  /** 1 to 500; the indexer's default is 100. */
  readonly limit?: number;
}

/** The calls the web app makes to the indexer. */
export interface IndexerClient {
  agent(token: string): Promise<AgentDetail>;
  tx(hash: string): Promise<TxDetail>;
  /** A tab's decoded `tabOf` view and events (`GET /v1/bureau/tabs/:tabId`). */
  tab(tabId: string): Promise<TabRecord>;
  /** A line's decoded `lineOf` view and events (`GET /v1/bureau/lines/:lineId`). */
  line(lineId: string): Promise<LineRecord>;
  /** A seller's decoded `sellerOf` view and events (`GET /v1/bureau/sellers/:token`). */
  seller(token: string): Promise<SellerRecord>;
  /** One page of tab_bureau events in chain order (`GET /v1/bureau/events`). */
  bureauEvents(query: BureauEventQuery): Promise<Page<BureauEvent>>;
  /** The module tab_bureau runs, the indexer's expected one and the module history (`GET /v1/bureau/module`). */
  bureauModule(): Promise<BureauModule>;
  metricsSummary(): Promise<MetricsSummary>;
  metricsLedger(): Promise<MetricsLedger>;
  standing(key: string): Promise<Standing>;
  explain(key: string): Promise<Explanation>;
  /** `existing: true`: the key already has an open request, and this one was not stored. */
  requestReview(request: ReviewRequest): Promise<{ reviewId: string; existing?: true | undefined }>;
}

const TOKEN = /^(0|[1-9][0-9]{0,19})$/;
const TX = /^[0-9a-f]{64}$/;
/** A `since` of the events route: a block height or an opaque cursor (base64url). */
const SINCE = /^[A-Za-z0-9_-]{1,512}$/;
/** Largest agent or standing record read (they carry full histories). */
const LARGE = { maxChars: 4_194_304 };

/** True for a standing key: an account address (T0) or 32 bytes of lowercase hex (T1/T2 subject key). */
export function isStandingKey(key: string): boolean {
  return standingKeySchema.safeParse(key).success;
}

function checked(value: string, ok: boolean, what: string): string {
  if (!ok) throw new TypeError(`invalid ${what}`);
  return encodeURIComponent(value);
}

/** IndexerClient over HTTP. Path parameters are validated before they are put in a URL. */
export function httpIndexerClient(baseUrl: string, fetchFn: FetchFn = (i, init) => fetch(i, init)): IndexerClient {
  const url = (path: string): string => joinUrl(baseUrl, path);
  return {
    agent: async (token) => requestJson(fetchFn, url(`/v1/agents/${checked(token, TOKEN.test(token), 'token id')}`), agentDetailSchema, LARGE),
    tx: async (hash) => requestJson(fetchFn, url(`/v1/tx/${checked(hash, TX.test(hash), 'transaction hash')}`), txDetailSchema),
    tab: async (tabId) => requestJson(fetchFn, url(`/v1/bureau/tabs/${checked(tabId, TOKEN.test(tabId), 'tab id')}`), tabRecordSchema, LARGE),
    line: async (lineId) => requestJson(fetchFn, url(`/v1/bureau/lines/${checked(lineId, TOKEN.test(lineId), 'line id')}`), lineRecordSchema, LARGE),
    seller: async (token) => requestJson(fetchFn, url(`/v1/bureau/sellers/${checked(token, TOKEN.test(token), 'token id')}`), sellerRecordSchema, LARGE),
    bureauEvents: async ({ kind, since, limit }) => {
      const params = new URLSearchParams();
      if (kind !== undefined) params.set('kind', kind);
      if (since !== undefined) {
        if (!SINCE.test(since)) throw new TypeError('invalid events cursor');
        params.set('since', since);
      }
      if (limit !== undefined) {
        if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new TypeError('invalid events limit');
        params.set('limit', String(limit));
      }
      const query = params.toString();
      return requestJson(fetchFn, url(`/v1/bureau/events${query === '' ? '' : `?${query}`}`), bureauEventPageSchema, LARGE);
    },
    bureauModule: () => requestJson(fetchFn, url('/v1/bureau/module'), bureauModuleSchema, LARGE),
    metricsSummary: () => requestJson(fetchFn, url('/v1/metrics/summary'), metricsSummarySchema),
    metricsLedger: () => requestJson(fetchFn, url('/v1/metrics/ledger'), ledgerSchema),
    standing: async (key) => requestJson(fetchFn, url(`/v1/standing/${checked(key, isStandingKey(key), 'standing key')}`), standingSchema, LARGE),
    explain: async (key) => requestJson(fetchFn, url(`/v1/standing/${checked(key, isStandingKey(key), 'standing key')}/explain`), explainSchema),
    requestReview: (request) =>
      requestJson(fetchFn, url('/v1/review'), reviewAcceptedSchema, {
        method: 'POST',
        body: request.contact === undefined ? { key: request.key, reason: request.reason } : request,
      }),
  };
}
