/**
 * zod schemas for every response of the OpenTab indexer / standing API (services/indexer/API.md is
 * the authoritative contract). Token ids, amounts and counters are decimal strings; account
 * addresses are base58check; bytes are lowercase hex; times are ISO-8601 UTC.
 *
 * Browser-safe: zod only.
 */
import { z } from 'zod';

// ---------------------------------------------------------------------------
// Scalars

/** A non-negative decimal integer without leading zeros (u64 ids, amounts, counters). */
export const decimalSchema = z.string().max(80).regex(/^(0|[1-9][0-9]*)$/, 'decimal string');
/** A decimal ratio with exactly two fractional digits, e.g. "400.00". */
export const ratioSchema = z.string().max(40).regex(/^(0|[1-9][0-9]*)\.[0-9]{2}$/, 'ratio with two decimals');
/** Lowercase hex of whole bytes. */
export const hexSchema = z.string().max(4096).regex(/^(?:[0-9a-f]{2})*$/, 'lowercase hex');
/** A 32-byte hash (transaction hash, block hash, SHA-256), lowercase hex. */
export const hash32Schema = z.string().regex(/^[0-9a-f]{64}$/, '32-byte lowercase hex');
/** A base58check Concordium account address (50 characters). */
export const accountSchema = z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{50}$/, 'base58 account address');
/** A contract address as `<index,subindex>`. */
export const contractSchema = z.string().max(45).regex(/^<(0|[1-9][0-9]*),(0|[1-9][0-9]*)>$/, 'contract address');
/** ISO-8601 UTC time (`Z` suffix). */
export const isoTimeSchema = z.iso.datetime();
/**
 * A standing key: the owner account (base58) for a T0 line, or the 32-byte subject key (hex) for a
 * T1/T2 line.
 */
export const standingKeySchema = z.union([accountSchema, hash32Schema]);
/** Event and record data: flat string fields (decimal, hex, base58 or text), or null. */
export const eventDataSchema = z.record(z.string().max(64), z.string().max(4096).nullable());
export const agentStatusSchema = z.enum(['Active', 'Revoked']);

// ---------------------------------------------------------------------------
// Errors

export const apiErrorSchema = z.object({
  error: z.string().max(64).regex(/^[a-z][a-z0-9_]*$/),
  message: z.string().max(2000),
});
export type ApiErrorBody = z.infer<typeof apiErrorSchema>;

// ---------------------------------------------------------------------------
// Agents (CIS-8004)

export const badgeResultSchema = z.object({
  valid: z.boolean(),
  source: z.enum(['local', 'hosted']),
  checkedAt: isoTimeSchema,
  reasons: z.array(z.string().max(500)).max(64),
});
export type BadgeResult = z.infer<typeof badgeResultSchema>;

export const agentSummarySchema = z.object({
  token: decimalSchema,
  owner: accountSchema,
  agentWallet: accountSchema.nullable(),
  uri: z.string().max(8192).nullable(),
  status: agentStatusSchema,
  registeredAt: isoTimeSchema,
  updatedAt: isoTimeSchema,
  badge: badgeResultSchema.nullable(),
  ours: z.boolean(),
});
export type AgentSummary = z.infer<typeof agentSummarySchema>;

export const AGENT_EVENT_KINDS = ['registered', 'uriChanged', 'walletChanged', 'metadataChanged', 'transferred', 'revoked'] as const;
export const agentEventKindSchema = z.enum(AGENT_EVENT_KINDS);
export type AgentEventKind = z.infer<typeof agentEventKindSchema>;

export const agentEventSchema = z.object({
  kind: agentEventKindSchema,
  txHash: hash32Schema,
  blockHeight: decimalSchema,
  at: isoTimeSchema,
  data: eventDataSchema,
});
export type AgentEvent = z.infer<typeof agentEventSchema>;

export const cis8KeySchema = z.object({
  namespace: z.string().max(256),
  /** The key type of the ExternalKeyId (for example `ed25519`). */
  keyType: z.string().max(256),
  /** Hex of the public key bytes. */
  keyId: hexSchema,
  owner: accountSchema,
  status: agentStatusSchema,
  registeredAt: isoTimeSchema,
  txHash: hash32Schema,
  revokedAt: isoTimeSchema.nullable(),
});
export type Cis8Key = z.infer<typeof cis8KeySchema>;

export const agentDetailSchema = agentSummarySchema.extend({
  history: z.array(agentEventSchema),
  keys: z.array(cis8KeySchema),
});
export type AgentDetail = z.infer<typeof agentDetailSchema>;

/** A page of items with an opaque `next` cursor (null on the last page). */
export function pageSchema<T extends z.ZodType>(item: T) {
  return z.object({ items: z.array(item), next: z.string().max(512).nullable() });
}
export interface Page<T> {
  items: T[];
  next: string | null;
}

export const agentPageSchema = pageSchema(agentSummarySchema);

export const walletHistorySchema = z.object({
  items: z.array(z.object({ wallet: accountSchema.nullable(), txHash: hash32Schema, at: isoTimeSchema })),
});
export type WalletHistory = z.infer<typeof walletHistorySchema>;

export const ownerRowSchema = z.object({
  owner: accountSchema,
  agents: decimalSchema,
  active: decimalSchema,
  badgeValid: decimalSchema,
  ours: z.boolean(),
});
export type OwnerRow = z.infer<typeof ownerRowSchema>;
export const ownerPageSchema = pageSchema(ownerRowSchema);
export const cis8KeyPageSchema = pageSchema(cis8KeySchema);

// ---------------------------------------------------------------------------
// tab_bureau

export const BUREAU_EVENT_KINDS = [
  'SellerRegistered',
  'LineOpened',
  'TabOpened',
  'TabSettled',
  'CapStepped',
  'DefaultReported',
  'DefaultCured',
  'TabClosed',
  'LineClosed',
  'FlagCleared',
  'ParamsChanged',
] as const;
export const bureauEventKindSchema = z.enum(BUREAU_EVENT_KINDS);
export type BureauEventKind = z.infer<typeof bureauEventKindSchema>;

export const bureauEventSchema = z.object({
  kind: bureauEventKindSchema,
  txHash: hash32Schema,
  blockHeight: decimalSchema,
  at: isoTimeSchema,
  data: eventDataSchema,
});
export type BureauEvent = z.infer<typeof bureauEventSchema>;
export const bureauEventPageSchema = pageSchema(bureauEventSchema);

export const externalKeyIdSchema = z.object({
  namespace: z.string().max(256),
  keyType: z.string().max(256),
  publicKey: hexSchema,
});

export const sellerPolicyJsonSchema = z.object({
  maxTabLimit: decimalSchema,
  minBuyerTier: z.number().int().min(0).max(255),
  minBuyerK: z.number().int().min(0).max(255),
  minCycleMs: decimalSchema,
  maxCycleMs: decimalSchema,
  maxNewTabsPerDay: decimalSchema,
  priceScheduleHash: hash32Schema,
  admitBadgeInvalid: z.boolean(),
});

/** The decoded `sellerOf` view. */
export const sellerViewJsonSchema = z.object({
  token: decimalSchema,
  owner: accountSchema,
  wallet: accountSchema,
  idp: z.number().int().min(0),
  createdAt: isoTimeSchema,
  sessionKey: externalKeyIdSchema,
  policy: sellerPolicyJsonSchema,
  registeredAt: isoTimeSchema,
  day: decimalSchema,
  tabsToday: decimalSchema,
});
export type SellerViewJson = z.infer<typeof sellerViewJsonSchema>;

/** The decoded `lineOf` view. */
export const lineViewJsonSchema = z.object({
  lineId: decimalSchema,
  buyerToken: decimalSchema,
  owner: accountSchema,
  buyerWallet: accountSchema.nullable(),
  sessionKey: externalKeyIdSchema,
  tier: z.number().int().min(0).max(255),
  standingKey: standingKeySchema,
  lineLimit: decimalSchema,
  perSellerMax: decimalSchema,
  maxCycleMs: decimalSchema,
  validUntil: isoTimeSchema,
  openTotal: decimalSchema,
  ci: z.boolean(),
  status: z.enum(['Active', 'Closed']),
  steppedBy: z.array(accountSchema),
  openTabs: z.array(decimalSchema),
  termsHash: hash32Schema,
  openedAt: isoTimeSchema,
});
export type LineViewJson = z.infer<typeof lineViewJsonSchema>;

/** The decoded `tabOf` view. */
export const tabViewJsonSchema = z.object({
  tabId: decimalSchema,
  lineId: decimalSchema,
  sellerToken: decimalSchema,
  sellerOwner: accountSchema,
  sellerWallet: accountSchema,
  sellerKey: hash32Schema,
  limit: decimalSchema,
  cycleMs: decimalSchema,
  graceMs: decimalSchema,
  settleWindowMs: decimalSchema,
  maxLanes: z.number().int().min(0),
  openedAt: isoTimeSchema,
  lanes: z.array(z.object({ seq: decimalSchema, chargedCumulative: decimalSchema })),
  settledTotal: decimalSchema,
  lastSettledCycle: decimalSchema.nullable(),
  lastSettledAt: isoTimeSchema.nullable(),
  lastAcked: z.boolean(),
  lastOnTime: z.boolean(),
  reportedTotal: decimalSchema,
  status: z.enum(['Active', 'Defaulted', 'Closed']),
  closeRequestedAt: isoTimeSchema.nullable(),
  curedAt: isoTimeSchema.nullable(),
  agreementHash: hash32Schema,
});
export type TabViewJson = z.infer<typeof tabViewJsonSchema>;

export const sellerRecordSchema = z.object({ view: sellerViewJsonSchema, events: z.array(bureauEventSchema) });
export const lineRecordSchema = z.object({ view: lineViewJsonSchema, events: z.array(bureauEventSchema) });
export const tabRecordSchema = z.object({ view: tabViewJsonSchema, events: z.array(bureauEventSchema) });
export type SellerRecord = z.infer<typeof sellerRecordSchema>;
export type LineRecord = z.infer<typeof lineRecordSchema>;
export type TabRecord = z.infer<typeof tabRecordSchema>;

// ---------------------------------------------------------------------------
// Standing

export const standingSchema = z.object({
  key: standingKeySchema,
  /** 0 for an owner-account key; 1 or 2 for a subject key; null when no line names the key yet. */
  tier: z.number().int().min(0).max(255).nullable(),
  k: z.number().int().min(0).max(255),
  openLimits: decimalSchema,
  flagUntil: isoTimeSchema.nullable(),
  counters: z.record(z.string().max(64), decimalSchema),
  history: z.array(bureauEventSchema),
});
export type Standing = z.infer<typeof standingSchema>;

export const explainSchema = z.object({
  key: standingKeySchema,
  facts: z.array(z.string().max(1000)).max(64),
  explanation: z.string().max(20_000),
  generatedBy: z.enum(['template', 'llm-draft']),
});
export type Explain = z.infer<typeof explainSchema>;

export const reviewRequestSchema = z.strictObject({
  key: standingKeySchema,
  reason: z.string().trim().min(1).max(2000),
  contact: z.string().trim().min(1).max(200).optional(),
});
export type ReviewRequest = z.infer<typeof reviewRequestSchema>;
/**
 * `existing: true` (HTTP 200): the key already had the most review requests a day allows, so the
 * request was not stored and `reviewId` names the key's latest open request instead. Absent on a new
 * request (202) and from indexers that predate it.
 */
export const reviewAcceptedSchema = z.object({ reviewId: z.uuid(), existing: z.literal(true).optional() });
export type ReviewAccepted = z.infer<typeof reviewAcceptedSchema>;

/**
 * `GET /v1/review/:id`: the request's status and, once a decision was sent on chain, its
 * transaction; nothing else about the request. `status` is `open`, `resolved` or `declined` (set
 * by the operator who closes it; another lowercase word if the operator used one).
 */
export const reviewStatusSchema = z.strictObject({
  status: z.string().regex(/^[a-z_]{1,32}$/),
  txHash: hash32Schema.nullable(),
});
export type ReviewStatus = z.infer<typeof reviewStatusSchema>;

// ---------------------------------------------------------------------------
// Transactions

export const txDetailSchema = z.object({
  hash: hash32Schema,
  blockHeight: decimalSchema,
  at: isoTimeSchema,
  sender: accountSchema,
  sponsor: accountSchema.nullable(),
  costMicroCcd: decimalSchema,
  costEurMicro: decimalSchema.nullable(),
  events: z.array(z.object({ contract: contractSchema, kind: z.string().max(64), data: eventDataSchema })),
  transfers: z.array(
    z.object({ from: z.union([accountSchema, contractSchema]), to: accountSchema, amountMicroCcd: decimalSchema }),
  ),
});
export type TxDetail = z.infer<typeof txDetailSchema>;

// ---------------------------------------------------------------------------
// Metrics, ledger, anchors

export const metricsSchema = z.object({
  sellers: decimalSchema,
  buyers: decimalSchema,
  lines: decimalSchema,
  tabs: decimalSchema,
  settledCycles: decimalSchema,
  settledMicroCcd: decimalSchema,
  /** Paid calls the settlements' close vouchers proved (the sum of `TabSettled` calls). */
  settledCalls: decimalSchema,
  defaults: decimalSchema,
  /** Defaults cured by a settlement. */
  cures: decimalSchema,
  /**
   * Defaults the bureau's admin resolved after a human review, without payment (`resolveDefault`:
   * a `DefaultCured` that a `FlagCleared` follows in the same transaction); not in `cures`. Absent
   * from indexers before 29 Nov 2026, which counted them as cures.
   */
  resolutions: decimalSchema.optional(),
  vouchersReported: decimalSchema,
  /** Sponsored exact payments into Notary's agentWallet: repairs paid for, whatever came of them. */
  notaryPaidRepairs: decimalSchema,
  /**
   * Paid repairs that were completed: after the payment, an agent of the payer (owned by it, or
   * with it as agentWallet) was re-pinned with setAgentURI, and that agent's badge check after its
   * latest URI change is valid.
   */
  notaryRepairs: decimalSchema,
  sponsoredTx: decimalSchema,
  sponsorSpendMicroCcd: decimalSchema,
  paidCallsPerSponsoredTx: ratioSchema.nullable(),
});
export type Metrics = z.infer<typeof metricsSchema>;

/**
 * The part of `ours` that the CI accounts (docs/provenance.md labels `CI_…`: the nightly end-to-end
 * run and CI's badge repairs) account for, in the metrics that count by account and so include CI:
 * sellers by owner, sponsored transactions and sponsor spend by sender, Notary repairs by payer.
 * Every other metric leaves lines opened with the flagged CI attestor out altogether.
 */
export const ciShareSchema = z.object({
  sellers: decimalSchema,
  sponsoredTx: decimalSchema,
  sponsorSpendMicroCcd: decimalSchema,
  notaryPaidRepairs: decimalSchema,
  notaryRepairs: decimalSchema,
});
export type CiShare = z.infer<typeof ciShareSchema>;

/**
 * Where `paidCallsPerSponsoredTx` came from: the facilitator's ledger (paid calls it recorded over
 * every transaction it put on chain), or, without it, the tab-gates' paid calls over
 * `ours.sponsoredTx`.
 */
export const paidCallsSourceSchema = z.enum(['facilitator', 'tabGates']);
export type PaidCallsSource = z.infer<typeof paidCallsSourceSchema>;

export const metricsSummarySchema = z.object({
  ours: metricsSchema,
  external: metricsSchema,
  /** Absent from an indexer deployed before it. */
  ci: ciShareSchema.optional(),
  /** Null when there is no ratio; absent from an indexer deployed before it. */
  paidCallsSource: paidCallsSourceSchema.nullable().optional(),
  generatedAt: isoTimeSchema,
});
export type MetricsSummary = z.infer<typeof metricsSummarySchema>;

/** The most hashes a ledger line lists. */
export const LEDGER_LINE_MAX_HASHES = 100;

/**
 * One line of the € ledger. `txHashes` are the transactions its figure is computed from, newest
 * first, at most {@link LEDGER_LINE_MAX_HASHES}; `txCount` is how many there are, so the list is
 * complete exactly when its length equals `txCount`. An indexer deployed before `txCount` listed at
 * most 10 (30 for `firstCycleAllIn`) and does not send it.
 */
export const ledgerLineSchema = z.object({
  perCallEurMicro: decimalSchema.nullable(),
  basis: z.string().max(1000),
  txHashes: z.array(hash32Schema).max(LEDGER_LINE_MAX_HASHES),
  txCount: decimalSchema.optional(),
});
export type LedgerLine = z.infer<typeof ledgerLineSchema>;
export const ledgerSchema = z.object({
  exact: ledgerLineSchema,
  steadyStateTab: ledgerLineSchema,
  firstCycleAllIn: ledgerLineSchema,
});
export type Ledger = z.infer<typeof ledgerSchema>;

export const anchorsSchema = z.object({
  items: z.array(
    z.object({
      date: z.iso.date(),
      root: hash32Schema,
      txHash: hash32Schema.nullable(),
      /** The block of the latest standing change the root includes: the root covers the records as they stood after it. Absent from indexers that predate it. */
      asOfHeight: decimalSchema.optional(),
      /** Standing records in the tree; absent from indexers that predate it. */
      leaves: z.number().int().min(0).optional(),
    }),
  ),
  /** `off`: this indexer has no anchor key, so roots are computed and served but never anchored. Absent from indexers that predate it. */
  anchoring: z.enum(['on', 'off']).optional(),
});
export type Anchors = z.infer<typeof anchorsSchema>;

export const healthSchema = z.object({
  status: z.enum(['ok', 'degraded', 'down']),
  database: z.enum(['ok', 'down']),
  follower: z.object({
    height: decimalSchema.nullable(),
    tip: decimalSchema.nullable(),
    lag: decimalSchema.nullable(),
    halted: z.string().max(500).nullable(),
    /** When the node last answered the follower's tip read (null: never); absent from indexers that predate it. */
    tipReadAt: isoTimeSchema.nullable().optional(),
  }),
  bootstrap: z.object({ cis8004: z.string().max(64), cis8: z.string().max(64) }),
  /**
   * Logged events the indexer could not decode that came from history before the module it pins for
   * their contract: stored raw and skipped (services/indexer README, "Undecodable events"). An
   * undecodable event that may come from a pinned module halts the job instead. Absent from indexers
   * that predate it.
   */
  undecodable: z.object({ recorded: z.number().int().min(0) }).optional(),
  /** The module tab_bureau runs at the last finalized block it was read at, against the expected one. */
  bureauModule: z.object({
    expected: hash32Schema.nullable(),
    live: hash32Schema.nullable(),
    matches: z.boolean().nullable(),
    checkedAt: isoTimeSchema.nullable(),
  }),
});
export type Health = z.infer<typeof healthSchema>;

// ---------------------------------------------------------------------------
// The tab_bureau module (GET /v1/bureau/module)

/** One module change of tab_bureau: the module it was created from, or an upgrade. */
export const bureauModuleEntrySchema = z.object({
  kind: z.enum(['init', 'upgrade']),
  moduleRef: hash32Schema,
  /** The module before an upgrade; null for the init. */
  previous: hash32Schema.nullable(),
  blockHeight: decimalSchema,
  txHash: hash32Schema,
  at: isoTimeSchema,
});
export type BureauModuleEntry = z.infer<typeof bureauModuleEntrySchema>;

export const bureauModuleSchema = z.object({
  contract: contractSchema,
  /** The indexer's `EXPECTED_BUREAU_MODULE`; null when it is not set. */
  expected: hash32Schema.nullable(),
  /** The module read at the last finalized block; null before the first successful read. */
  live: z.object({ moduleRef: hash32Schema, height: decimalSchema, checkedAt: isoTimeSchema }).nullable(),
  /** live = expected; null when either is unknown. */
  matches: z.boolean().nullable(),
  /** Why the last read of the live module failed; null after a successful one. */
  error: z.string().max(500).nullable(),
  /** Oldest first: the init module and every upgrade the indexer has seen. */
  history: z.array(bureauModuleEntrySchema).max(1000),
  /** The height through which `history` is complete (the follower's height); null while it is not. */
  historyThrough: decimalSchema.nullable(),
});
export type BureauModule = z.infer<typeof bureauModuleSchema>;

// ---------------------------------------------------------------------------
// SSE stream (GET /v1/events)

export const cis8StreamEventSchema = z.object({
  kind: z.enum(['registered', 'revoked', 'metadataUpdated']),
  namespace: z.string().max(256),
  keyType: z.string().max(256),
  keyId: hexSchema,
  owner: accountSchema.nullable(),
  txHash: hash32Schema,
  blockHeight: decimalSchema,
  at: isoTimeSchema,
});
export type Cis8StreamEvent = z.infer<typeof cis8StreamEventSchema>;

export const registryStreamEventSchema = agentEventSchema.extend({ token: decimalSchema });
export type RegistryStreamEvent = z.infer<typeof registryStreamEventSchema>;

export const resyncStreamEventSchema = z.object({ reason: z.string().max(500) });

/** One message of the SSE feed: `id` is the indexer's event sequence number. */
export type IndexerStreamEvent =
  | { readonly type: 'bureau'; readonly id: string; readonly data: BureauEvent }
  | { readonly type: 'cis8'; readonly id: string; readonly data: Cis8StreamEvent }
  | { readonly type: 'registry'; readonly id: string; readonly data: RegistryStreamEvent }
  | { readonly type: 'resync'; readonly id: string | null; readonly data: { reason: string } };
