/**
 * Database reads behind the API routes, returning API objects (services/indexer/API.md).
 */
import type {
  AgentDetail,
  AgentEvent,
  AgentSummary,
  Anchors,
  BadgeResult,
  BureauEvent,
  BureauEventKind,
  Cis8Key,
  LineViewJson,
  OwnerRow,
  Page,
  SellerViewJson,
  Standing,
  TabViewJson,
  TxDetail,
} from '@opentab/indexer-client';
import { agentEventFromRow, bureauEventFromRow, EVENT_COLUMNS, EVENT_ORDER, type EventRow, type StreamItem, streamItemFromRow } from '../db/rows.js';
import type { Queryable } from '../db/sql.js';
import { iso } from '../ingest/eventData.js';
import type { StandingFacts } from '../standing/explain.js';

/** Most events returned with one record. */
const RECORD_EVENTS = 500;

// ---------------------------------------------------------------------------
// Cursors: opaque base64url of a JSON array of strings.

export function encodeCursor(parts: readonly string[]): string {
  return Buffer.from(JSON.stringify(parts), 'utf8').toString('base64url');
}

/** Decodes a cursor of exactly `n` parts matching `re`; null when malformed. */
export function decodeCursor(text: string, n: number, re: RegExp): string[] | null {
  if (text.length > 512 || !/^[A-Za-z0-9_-]+$/.test(text)) return null;
  let v: unknown;
  try {
    v = JSON.parse(Buffer.from(text, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!Array.isArray(v) || v.length !== n || !v.every((p) => typeof p === 'string' && re.test(p))) return null;
  return v as string[];
}

// ---------------------------------------------------------------------------
// Agents

interface AgentRow {
  token: string;
  owner: string;
  agent_wallet: string | null;
  uri: string | null;
  status: 'Active' | 'Revoked';
  registered_at_ms: string;
  updated_at_ms: string;
  b_valid: boolean | null;
  b_source: 'local' | 'hosted' | null;
  b_reasons: string[] | null;
  b_checked_at_ms: string | null;
}

const AGENT_SELECT = `
  SELECT a.token::text AS token, a.owner, a.agent_wallet, a.uri, a.status, a.registered_at_ms::text AS registered_at_ms,
         a.updated_at_ms::text AS updated_at_ms, b.valid AS b_valid, b.source AS b_source, b.reasons AS b_reasons,
         b.checked_at_ms::text AS b_checked_at_ms
  FROM agents a
  LEFT JOIN LATERAL (SELECT valid, source, reasons, checked_at_ms FROM badges WHERE token = a.token
                     ORDER BY (source = 'local') DESC LIMIT 1) b ON true`;

function badgeOf(r: AgentRow): BadgeResult | null {
  if (r.b_valid === null || r.b_source === null || r.b_checked_at_ms === null) return null;
  return { valid: r.b_valid, source: r.b_source, checkedAt: iso(Number(r.b_checked_at_ms)), reasons: r.b_reasons ?? [] };
}

function agentOf(r: AgentRow, team: ReadonlySet<string>): AgentSummary {
  return {
    token: r.token,
    owner: r.owner,
    agentWallet: r.agent_wallet,
    uri: r.uri,
    status: r.status,
    registeredAt: iso(Number(r.registered_at_ms)),
    updatedAt: iso(Number(r.updated_at_ms)),
    badge: badgeOf(r),
    ours: team.has(r.owner),
  };
}

export interface AgentFilter {
  readonly status: 'Active' | 'Revoked' | null;
  readonly owner: string | null;
  readonly after: string | null;
  readonly limit: number;
}

export async function listAgents(q: Queryable, f: AgentFilter, team: ReadonlySet<string>): Promise<Page<AgentSummary>> {
  const rows = await q.query<AgentRow>(
    `${AGENT_SELECT}
     WHERE ($1::text IS NULL OR a.status = $1) AND ($2::text IS NULL OR a.owner = $2) AND ($3::numeric IS NULL OR a.token > $3::numeric)
     ORDER BY a.token LIMIT $4`,
    [f.status, f.owner, f.after, f.limit + 1],
  );
  const page = rows.slice(0, f.limit);
  const last = page.at(-1);
  return { items: page.map((r) => agentOf(r, team)), next: rows.length > f.limit && last !== undefined ? encodeCursor([last.token]) : null };
}

async function cis8KeysOfOwner(q: Queryable, owner: string): Promise<Cis8Key[]> {
  return (await q.query<KeyRow>(`${KEY_SELECT} WHERE owner = $1 ORDER BY namespace, key_type, key_hex LIMIT 500`, [owner])).map(keyOf);
}

export async function agentDetail(q: Queryable, token: string, team: ReadonlySet<string>): Promise<AgentDetail | null> {
  const row = (await q.query<AgentRow>(`${AGENT_SELECT} WHERE a.token = $1::numeric`, [token]))[0];
  if (row === undefined) return null;
  const events = await q.query<EventRow>(
    `SELECT ${EVENT_COLUMNS} FROM events WHERE source = 'cis8004' AND token = $1::numeric ORDER BY ${EVENT_ORDER} LIMIT 1000`,
    [token],
  );
  const history = events.map(agentEventFromRow).filter((e): e is AgentEvent => e !== null);
  return { ...agentOf(row, team), history, keys: await cis8KeysOfOwner(q, row.owner) };
}

export async function walletHistory(q: Queryable, token: string): Promise<{ items: { wallet: string | null; txHash: string; at: string }[] } | null> {
  const known = await q.query('SELECT 1 FROM agents WHERE token = $1::numeric', [token]);
  if (known.length === 0) return null;
  const rows = await q.query<EventRow>(
    `SELECT ${EVENT_COLUMNS} FROM events WHERE source = 'cis8004' AND token = $1::numeric AND kind = 'AgentWalletSet' ORDER BY ${EVENT_ORDER}`,
    [token],
  );
  return { items: rows.map((r) => ({ wallet: r.data.wallet ?? null, txHash: r.tx_hash, at: iso(Number(r.at_ms)) })) };
}

export async function listOwners(q: Queryable, after: string | null, limit: number, team: ReadonlySet<string>): Promise<Page<OwnerRow>> {
  const rows = await q.query<{ owner: string; agents: string; active: string; badge_valid: string }>(
    `SELECT a.owner, COUNT(*)::text AS agents, COUNT(*) FILTER (WHERE a.status = 'Active')::text AS active,
            COUNT(*) FILTER (WHERE b.valid)::text AS badge_valid
     FROM agents a
     LEFT JOIN LATERAL (SELECT valid FROM badges WHERE token = a.token ORDER BY (source = 'local') DESC LIMIT 1) b ON true
     WHERE ($1::text IS NULL OR a.owner > $1)
     GROUP BY a.owner ORDER BY a.owner LIMIT $2`,
    [after, limit + 1],
  );
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    items: page.map((r) => ({ owner: r.owner, agents: r.agents, active: r.active, badgeValid: r.badge_valid, ours: team.has(r.owner) })),
    next: rows.length > limit && last !== undefined ? encodeCursor([last.owner]) : null,
  };
}

// ---------------------------------------------------------------------------
// CIS-8 keys

interface KeyRow {
  namespace: string;
  key_type: string;
  key_hex: string;
  owner: string;
  status: 'Active' | 'Revoked';
  registered_at_ms: string;
  tx_hash: string;
  revoked_at_ms: string | null;
}

const KEY_SELECT = `SELECT namespace, key_type, key_hex, owner, status, registered_at_ms::text AS registered_at_ms, tx_hash,
                           revoked_at_ms::text AS revoked_at_ms FROM cis8_keys`;

function keyOf(r: KeyRow): Cis8Key {
  return {
    namespace: r.namespace,
    keyType: r.key_type,
    keyId: r.key_hex,
    owner: r.owner,
    status: r.status,
    registeredAt: iso(Number(r.registered_at_ms)),
    txHash: r.tx_hash,
    revokedAt: r.revoked_at_ms === null ? null : iso(Number(r.revoked_at_ms)),
  };
}

export interface KeyFilter {
  readonly owner: string | null;
  readonly namespace: string | null;
  readonly status: 'Active' | 'Revoked' | null;
  readonly after: readonly [string, string, string] | null;
  readonly limit: number;
}

export async function listCis8Keys(q: Queryable, f: KeyFilter): Promise<Page<Cis8Key>> {
  const rows = await q.query<KeyRow>(
    `${KEY_SELECT}
     WHERE ($1::text IS NULL OR owner = $1) AND ($2::text IS NULL OR namespace = $2) AND ($3::text IS NULL OR status = $3)
       AND ($4::text IS NULL OR (namespace, key_type, key_hex) > ($4::text, $5::text, $6::text))
     ORDER BY namespace, key_type, key_hex LIMIT $7`,
    [f.owner, f.namespace, f.status, f.after?.[0] ?? null, f.after?.[1] ?? null, f.after?.[2] ?? null, f.limit + 1],
  );
  const page = rows.slice(0, f.limit);
  const last = page.at(-1);
  return {
    items: page.map(keyOf),
    next: rows.length > f.limit && last !== undefined ? encodeCursor([last.namespace, last.key_type, last.key_hex]) : null,
  };
}

/** The registration of `keyHex` in `namespace` (the Active one first when several key types share it). */
export async function cis8Key(q: Queryable, namespace: string, keyHex: string): Promise<Cis8Key | null> {
  const row = (await q.query<KeyRow>(
    `${KEY_SELECT} WHERE namespace = $1 AND key_hex = $2 ORDER BY (cis8_keys.status = 'Active') DESC, cis8_keys.registered_at_ms DESC LIMIT 1`,
    [namespace, keyHex],
  ))[0];
  return row === undefined ? null : keyOf(row);
}

// ---------------------------------------------------------------------------
// Bureau records

async function bureauEvents(q: Queryable, where: string, params: readonly unknown[]): Promise<BureauEvent[]> {
  const rows = await q.query<EventRow>(
    `SELECT * FROM (SELECT ${EVENT_COLUMNS}, block_height AS bh, tx_index AS ti, event_index AS ei FROM events
                    WHERE source = 'bureau' AND ${where}
                    ORDER BY events.block_height DESC, events.tx_index DESC, events.event_index DESC LIMIT ${RECORD_EVENTS}) x
     ORDER BY bh, ti, ei`,
    params,
  );
  return rows.map(bureauEventFromRow);
}

export async function sellerRecord(q: Queryable, token: string): Promise<{ view: SellerViewJson; events: BureauEvent[] } | null> {
  const row = (await q.query<{ view: SellerViewJson }>('SELECT view FROM sellers WHERE token = $1::numeric', [token]))[0];
  if (row === undefined) return null;
  return { view: row.view, events: await bureauEvents(q, 'token = $1::numeric', [token]) };
}

export async function lineRecord(q: Queryable, lineId: string): Promise<{ view: LineViewJson; events: BureauEvent[] } | null> {
  const row = (await q.query<{ view: LineViewJson }>('SELECT view FROM lines WHERE line_id = $1::numeric', [lineId]))[0];
  if (row === undefined) return null;
  return { view: row.view, events: await bureauEvents(q, 'line_id = $1::numeric', [lineId]) };
}

export async function tabRecord(q: Queryable, tabId: string): Promise<{ view: TabViewJson; events: BureauEvent[] } | null> {
  const row = (await q.query<{ view: TabViewJson }>('SELECT view FROM tabs WHERE tab_id = $1::numeric', [tabId]))[0];
  if (row === undefined) return null;
  return { view: row.view, events: await bureauEvents(q, 'tab_id = $1::numeric', [tabId]) };
}

export interface BureauEventFilter {
  /** Events after this chain position (block height, tx index, event index). */
  readonly after: readonly [string, string, string];
  readonly kind: BureauEventKind | null;
  readonly limit: number;
}

export async function listBureauEvents(q: Queryable, f: BureauEventFilter): Promise<Page<BureauEvent>> {
  const rows = await q.query<EventRow & { tx_index_t: string; event_index_t: string }>(
    `SELECT ${EVENT_COLUMNS}, tx_index::text AS tx_index_t, event_index::text AS event_index_t FROM events
     WHERE source = 'bureau' AND ($1::text IS NULL OR kind = $1)
       AND (block_height, tx_index, event_index) > ($2::bigint, $3::integer, $4::integer)
     ORDER BY events.block_height, events.tx_index, events.event_index LIMIT $5`,
    [f.kind, f.after[0], f.after[1], f.after[2], f.limit],
  );
  const last = rows.at(-1);
  return {
    items: rows.map(bureauEventFromRow),
    next: last === undefined ? null : encodeCursor([last.block_height, last.tx_index_t, last.event_index_t]),
  };
}

// ---------------------------------------------------------------------------
// Standing

interface StandingRow {
  key: string;
  kind: 'account' | 'subject';
  tier: number | null;
  k: number;
  open_limits: string;
  open_defaults: number;
  flag_until_ms: string;
  defaults_total: string;
  on_time_cycles: string;
  cap: string | null;
  as_of_height: string;
}

/** Facts for one standing key, or null when the indexer has never seen it. */
export async function standingFacts(q: Queryable, key: string, bureau: string): Promise<StandingFacts | null> {
  const s = (await q.query<StandingRow>(
    `SELECT key, kind, tier, k, open_limits::text AS open_limits, open_defaults, flag_until_ms::text AS flag_until_ms,
            defaults_total::text AS defaults_total, on_time_cycles::text AS on_time_cycles, cap::text AS cap, as_of_height::text AS as_of_height
     FROM standing WHERE key = $1`,
    [key],
  ))[0];
  if (s === undefined) return null;
  // An owner account key answers for every line of that owner (T1/T2 lines link to it).
  const lineWhere = s.kind === 'account' ? 'l.owner = $1' : 'l.standing_key = $1';
  const c = (await q.query<{ lines: string; open_lines: string; tabs: string; late: string; cures: string }>(
    `SELECT (SELECT COUNT(*) FROM lines l WHERE ${lineWhere})::text AS lines,
            (SELECT COUNT(*) FROM lines l WHERE ${lineWhere} AND l.view->>'status' = 'Active')::text AS open_lines,
            (SELECT COUNT(*) FROM tabs t JOIN lines l ON l.line_id = t.line_id WHERE ${lineWhere})::text AS tabs,
            (SELECT COUNT(*) FROM settlements st JOIN tabs t ON t.tab_id = st.tab_id JOIN lines l ON l.line_id = t.line_id
              WHERE ${lineWhere} AND NOT st.on_time)::text AS late,
            (SELECT COUNT(*) FROM events e WHERE e.source = 'bureau' AND e.kind = 'DefaultCured' AND e.standing_keys @> ARRAY[$1]::text[])::text AS cures`,
    [key],
  ))[0] ?? { lines: '0', open_lines: '0', tabs: '0', late: '0', cures: '0' };
  const lastOf = async (kind: string): Promise<EventRow | undefined> =>
    (await q.query<EventRow>(
      `SELECT ${EVENT_COLUMNS} FROM events WHERE source = 'bureau' AND kind = $2 AND standing_keys @> ARRAY[$1]::text[]
       ORDER BY events.block_height DESC, events.tx_index DESC, events.event_index DESC LIMIT 1`,
      [key, kind],
    ))[0];
  const settled = await lastOf('TabSettled');
  const reported = await lastOf('DefaultReported');
  return {
    key: s.key,
    kind: s.kind,
    tier: s.tier === null ? null : Number(s.tier),
    k: Number(s.k),
    openLimits: BigInt(s.open_limits),
    openDefaults: Number(s.open_defaults),
    flagUntil: BigInt(s.flag_until_ms),
    defaultsTotal: BigInt(s.defaults_total),
    onTimeCycles: BigInt(s.on_time_cycles),
    cap: s.cap === null ? null : BigInt(s.cap),
    lines: BigInt(c.lines),
    openLines: BigInt(c.open_lines),
    tabs: BigInt(c.tabs),
    lateCycles: BigInt(c.late),
    cures: BigInt(c.cures),
    lastSettlement:
      settled === undefined
        ? null
        : { tabId: settled.data.tabId ?? '?', cycle: settled.data.cycle ?? '?', onTime: settled.data.onTime === 'true', at: Number(settled.at_ms) },
    lastDefault: reported === undefined ? null : { tabId: reported.data.tabId ?? '?', at: Number(reported.at_ms) },
    asOfHeight: BigInt(s.as_of_height),
    bureau,
  };
}

export async function standingRecord(q: Queryable, f: StandingFacts): Promise<Standing> {
  const history = await bureauEvents(q, 'standing_keys @> ARRAY[$1]::text[]', [f.key]);
  const settledCycles = (await q.query<{ n: string }>(
    `SELECT COUNT(*)::text AS n FROM settlements st JOIN tabs t ON t.tab_id = st.tab_id JOIN lines l ON l.line_id = t.line_id
     WHERE ${f.kind === 'account' ? 'l.owner = $1' : 'l.standing_key = $1'}`,
    [f.key],
  ))[0]?.n ?? '0';
  return {
    key: f.key,
    tier: f.tier,
    k: f.k,
    openLimits: f.openLimits.toString(),
    flagUntil: f.openDefaults > 0 && f.flagUntil > 0n ? iso(f.flagUntil) : null,
    counters: {
      openDefaults: f.openDefaults.toString(),
      defaultsTotal: f.defaultsTotal.toString(),
      onTimeCycles: f.onTimeCycles.toString(),
      settledCycles,
      lateCycles: f.lateCycles.toString(),
      cures: f.cures.toString(),
      lines: f.lines.toString(),
      openLines: f.openLines.toString(),
      tabs: f.tabs.toString(),
    },
    history,
  };
}

export async function storeReview(q: Queryable, id: string, key: string, reason: string, contact: string | null, nowMs: number): Promise<void> {
  await q.query('INSERT INTO reviews (id, standing_key, reason, contact, created_at_ms) VALUES ($1::uuid, $2, $3, $4, $5)', [id, key, reason, contact, nowMs]);
}

// ---------------------------------------------------------------------------
// Transactions and anchors

export async function storedTx(q: Queryable, hash: string): Promise<TxDetail | null> {
  const r = (await q.query<{
    hash: string;
    block_height: string;
    at_ms: string;
    sender: string;
    sponsor: string | null;
    cost_micro_ccd: string;
    cost_eur_micro: string | null;
    detail: { events: TxDetail['events']; transfers: TxDetail['transfers'] };
  }>(
    `SELECT hash, block_height::text AS block_height, at_ms::text AS at_ms, sender, sponsor, cost_micro_ccd::text AS cost_micro_ccd,
            cost_eur_micro::text AS cost_eur_micro, detail FROM txs WHERE hash = $1`,
    [hash],
  ))[0];
  if (r === undefined) return null;
  return {
    hash: r.hash,
    blockHeight: r.block_height,
    at: iso(Number(r.at_ms)),
    sender: r.sender,
    sponsor: r.sponsor,
    costMicroCcd: r.cost_micro_ccd,
    costEurMicro: r.cost_eur_micro,
    events: r.detail.events,
    transfers: r.detail.transfers,
  };
}

export async function listAnchors(q: Queryable): Promise<Anchors> {
  const rows = await q.query<{ day: string; root: string; tx_hash: string | null; status: string }>(
    `SELECT to_char(day, 'YYYY-MM-DD') AS day, root, tx_hash, status FROM anchors ORDER BY day DESC LIMIT 366`,
  );
  return { items: rows.map((r) => ({ date: r.day, root: r.root, txHash: r.status === 'finalized' ? r.tx_hash : null })) };
}

// ---------------------------------------------------------------------------
// SSE replay

/** Stream messages for events with id greater than `afterId`, ascending, from at most `limit` rows. */
export async function replayEvents(q: Queryable, afterId: bigint, limit: number): Promise<StreamItem[]> {
  const rows = await q.query<EventRow>(`SELECT ${EVENT_COLUMNS} FROM events WHERE events.id > $1::bigint ORDER BY events.id LIMIT $2`, [afterId.toString(), limit]);
  return rows.map(streamItemFromRow).filter((i): i is StreamItem => i !== null);
}
