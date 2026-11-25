/**
 * Applies one fetched and enriched block in a single database transaction: transactions, decoded
 * events (idempotent per block, tx, contract and event index), settlements with the calls their
 * close vouchers proved, the latest bureau views and standing, the agent and CIS-8 key projections,
 * and the follower cursor. Returns the SSE messages for the events it newly inserted.
 */
import {
  BUREAU_CONTRACT_NAME,
  BUREAU_ENTRYPOINTS,
  decodeReportDefaultParams,
  decodeSettleTabParams,
  type LineView,
  type StandingKey,
  type TabView,
  toHex,
} from '@opentab/codec';
import { formatContract, type WatchedContracts } from '../chain/types.js';
import { setKv } from '../db/kv.js';
import { type EventRow, type StreamItem, streamItemFromRow } from '../db/rows.js';
import type { Queryable, Sql } from '../db/sql.js';
import { formatStandingKey, lineViewJson, sellerViewJson, tabViewJson } from '../bureau/views.js';
import { microCcdToMicroEur } from '../metrics/eur.js';
import type { DecodedEvent, DecodedTx } from './decode.js';
import { type BlockEnrichment, lineKeys } from './enrich.js';
import { account, bureauData, cis8004Data, cis8004Token, cis8Data, cis8Key, type EventData } from './eventData.js';
import type { FetchedBlock } from './fetch.js';
import { insertEvent, type NewEvent, refreshProjections } from './insert.js';
import { type PinnedModules, recordUndecodable } from './undecodable.js';
import { recordBureauModules } from '../bureau/module.js';

/** A registry the indexer decodes was upgraded: its event layouts may have changed, so following stops. */
export class RegistryUpgradedError extends Error {
  override readonly name = 'RegistryUpgradedError';
}

/** A registry upgrade in `fb` that following must stop at, or undefined. */
export function haltingRegistryUpgrade(fb: FetchedBlock, pinned: PinnedModules | undefined): DecodedTx['upgrades'][number] | undefined {
  // An upgrade to the module the indexer pins for that registry is one a person reviewed: the pins
  // move only with tab_bureau's repinRegistry (docs/runbooks/registry-upgrade.md), so the index
  // goes on through it. Any other registry upgrade stops following.
  return fb.txs.flatMap((d) => d.upgrades).find((u) => u.source !== 'bureau' && u.to !== pinned?.[u.source]);
}

export interface ApplyOptions {
  /** The kv key to advance to this block's height in the same transaction. */
  readonly cursorKey: string | null;
}

interface Settlement {
  readonly tabId: bigint;
  readonly calls: bigint;
  readonly amount: bigint;
  readonly lanes: readonly { readonly lane: number; readonly seq: bigint }[];
}

const nonNull = <T>(v: T | null): v is T => v !== null;

/** Calls proven by a settleTab: the sum over stated lanes of the seq increase over the recorded seq. */
async function settlementFor(q: Queryable, d: DecodedTx): Promise<Settlement | null> {
  const call = d.bureauCall;
  if (call === null || call.entrypoint !== BUREAU_ENTRYPOINTS.settleTab || d.tx.kind !== 'update') return null;
  const close = decodeSettleTabParams(call.parameter).close;
  const prev = new Map<number, bigint>(
    (await q.query<{ lane: number; seq: string }>('SELECT lane, seq::text AS seq FROM tab_lanes WHERE tab_id = $1::numeric', [close.tabId.toString()])).map(
      (r) => [Number(r.lane), BigInt(r.seq)],
    ),
  );
  let calls = 0n;
  for (const l of close.lanes) {
    const before = prev.get(l.lane) ?? 0n;
    if (l.seq > before) calls += l.seq - before;
  }
  const amount = d.bureauTransfers.reduce((s, t) => s + t.amount, 0n);
  return { tabId: close.tabId, calls, amount, lanes: close.lanes.map((l) => ({ lane: l.lane, seq: l.seq })) };
}

async function recordSettlement(q: Queryable, fb: FetchedBlock, txHash: string, s: Settlement, cycle: number, onTime: boolean, acked: boolean): Promise<void> {
  const first = (await q.query('SELECT 1 FROM settlements WHERE tab_id = $1::numeric LIMIT 1', [s.tabId.toString()])).length === 0;
  for (const l of s.lanes) {
    await q.query(
      `INSERT INTO tab_lanes (tab_id, lane, seq) VALUES ($1::numeric, $2, $3::numeric)
       ON CONFLICT (tab_id, lane) DO UPDATE SET seq = GREATEST(tab_lanes.seq, EXCLUDED.seq)`,
      [s.tabId.toString(), l.lane, l.seq.toString()],
    );
  }
  await q.query(
    `INSERT INTO settlements (tx_hash, tab_id, cycle, on_time, acked, amount_micro_ccd, calls, first_for_tab, block_height)
     VALUES ($1, $2::numeric, $3, $4, $5, $6::numeric, $7::numeric, $8, $9) ON CONFLICT (tx_hash) DO NOTHING`,
    [txHash, s.tabId.toString(), cycle, onTime, acked, s.amount.toString(), s.calls.toString(), first, fb.height.toString()],
  );
}

interface BureauContext {
  readonly enr: BlockEnrichment;
  readonly d: DecodedTx;
  readonly settlement: Settlement | null;
}

function lineOfTab(enr: BlockEnrichment, tabId: bigint): { tab: TabView | null; line: LineView | null } {
  const tab = enr.tabs.get(tabId) ?? null;
  return { tab, line: tab === null ? null : (enr.lines.get(tab.lineId) ?? null) };
}

const keysText = (keys: readonly StandingKey[]): string[] => keys.map(formatStandingKey);

/** The extra data, lookup ids and standing keys of a bureau event. */
function bureauExtras(ev: Extract<DecodedEvent, { source: 'bureau' }>, ctx: BureauContext): Pick<NewEvent, 'data' | 'token' | 'lineId' | 'tabId' | 'standingKeys'> {
  const e = ev.event;
  const base = bureauData(e);
  const { enr, d } = ctx;
  const lineFields = (line: LineView | null): EventData =>
    line === null ? { owner: null } : { owner: account(line.owner) };
  switch (e.type) {
    case 'SellerRegistered': {
      const s = enr.sellers.get(e.tokenId) ?? null;
      return {
        data: { ...base, owner: s === null ? null : account(s.owner), wallet: s === null ? null : account(s.wallet) },
        token: e.tokenId,
      };
    }
    case 'LineOpened':
    case 'CapStepped':
    case 'LineClosed': {
      const line = enr.lines.get(e.lineId) ?? null;
      const extra: EventData =
        line === null
          ? { owner: null }
          : {
              owner: account(line.owner),
              standingKey: formatStandingKey(line.standingKey),
              ...(e.type === 'LineOpened'
                ? { buyerToken: line.buyerToken.toString(), tier: line.tier.toString(), lineLimit: line.lineLimit.toString(), ci: String(line.ci) }
                : {}),
            };
      return { data: { ...base, ...extra }, lineId: e.lineId, standingKeys: line === null ? [] : keysText(lineKeys(line)) };
    }
    case 'TabOpened': {
      const { tab, line } = lineOfTab(enr, e.tabId);
      return {
        data: {
          ...base,
          ...lineFields(line),
          limit: tab?.limit.toString() ?? null,
          sellerOwner: tab === null ? null : account(tab.sellerOwner),
          sellerWallet: tab === null ? null : account(tab.sellerWallet),
        },
        token: e.sellerToken,
        lineId: e.lineId,
        tabId: e.tabId,
        standingKeys: line === null ? [] : keysText(lineKeys(line)),
      };
    }
    case 'TabSettled':
    case 'DefaultReported':
    case 'DefaultCured':
    case 'TabClosed': {
      const { tab, line } = lineOfTab(enr, e.tabId);
      const data: EventData = {
        ...base,
        ...lineFields(line),
        lineId: tab?.lineId.toString() ?? null,
        sellerToken: tab?.sellerToken.toString() ?? null,
      };
      if (e.type === 'TabSettled') {
        data.amountMicroCcd = ctx.settlement?.amount.toString() ?? null;
        data.calls = ctx.settlement?.calls.toString() ?? null;
      }
      if (e.type === 'DefaultReported' && d.bureauCall?.entrypoint === BUREAU_ENTRYPOINTS.reportDefault) {
        const p = decodeReportDefaultParams(d.bureauCall.parameter);
        data.cycle = p.cycle.toString();
        data.vouchers = p.vouchers.length.toString();
      }
      return {
        data,
        token: tab?.sellerToken ?? null,
        lineId: tab?.lineId ?? null,
        tabId: e.tabId,
        standingKeys: line === null ? [] : keysText(lineKeys(line)),
      };
    }
    case 'FlagCleared': {
      const keys = enr.callKeys.get(d.tx.hash) ?? [];
      return { data: { ...base, standingKey: keys[0] === undefined ? null : formatStandingKey(keys[0]) }, standingKeys: keysText(keys) };
    }
    case 'ParamsChanged':
      return { data: base };
  }
}

function toNewEvent(fb: FetchedBlock, d: DecodedTx, ev: DecodedEvent, ctx: BureauContext): NewEvent {
  const common = {
    source: ev.source,
    blockHeight: fb.height,
    blockHash: fb.hash,
    txHash: d.tx.hash,
    txIndex: d.tx.index,
    eventIndex: ev.index,
    atMs: fb.at,
    kind: ev.event.type,
    rawHex: ev.rawHex,
    origin: 'chain' as const,
  };
  switch (ev.source) {
    case 'bureau':
      return { ...common, ...bureauExtras(ev, ctx) };
    case 'cis8004':
      return { ...common, data: cis8004Data(ev.event), token: cis8004Token(ev.event) };
    case 'cis8': {
      const k = cis8Key(ev.event);
      return {
        ...common,
        data: cis8Data(ev.event),
        key: k === null ? null : { namespace: k.namespace, keyType: k.keyType, keyHex: toHex(k.publicKey) },
      };
    }
  }
}

/** The bureau entrypoint a transaction called, also when the call was rejected. */
function entrypointOf(d: DecodedTx): string | null {
  if (d.bureauCall !== null) return d.bureauCall.entrypoint;
  const name = d.tx.rejected?.receiveName ?? null;
  const prefix = `${BUREAU_CONTRACT_NAME}.`;
  return name !== null && d.touches.has('bureau') && name.startsWith(prefix) ? name.slice(prefix.length) : null;
}

async function insertTx(q: Queryable, fb: FetchedBlock, d: DecodedTx, watched: WatchedContracts, events: readonly NewEvent[]): Promise<void> {
  const tx = d.tx;
  const total = tx.costMicroCcd + tx.sponsorCostMicroCcd;
  const eur = fb.rates === null ? null : microCcdToMicroEur(total, fb.rates);
  const contractOf = { bureau: watched.bureau, cis8: watched.cis8, cis8004: watched.cis8004 };
  const transfers = [
    ...(tx.kind === 'transfer' && tx.transfer !== null ? [{ from: tx.sender, to: tx.transfer.to, amountMicroCcd: tx.transfer.amount.toString() }] : []),
    ...tx.traces.flatMap((t) => (t.tag === 'transferred' ? [{ from: formatContract(t.from), to: t.to, amountMicroCcd: t.amount.toString() }] : [])),
  ];
  const detail = {
    events: events.map((e) => ({ contract: formatContract(contractOf[e.source]), kind: e.kind, data: e.data })),
    transfers,
    data: tx.data,
    tokenTransfer: tx.kind === 'tokenTransfer' && tx.transfer !== null ? { to: tx.transfer.to, amount: tx.transfer.amount.toString(), asset: tx.transfer.asset } : null,
    rejected: tx.rejected === null ? null : { reason: tx.rejected.reason, code: tx.rejected.code, receiveName: tx.rejected.receiveName },
  };
  await q.query(
    `INSERT INTO txs (hash, block_height, block_hash, tx_index, at_ms, kind, sender, sponsor, cost_micro_ccd, sponsor_cost_micro_ccd,
                      cost_eur_micro, entrypoint, transfer_to, detail)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::numeric, $10::numeric, $11::numeric, $12, $13, $14::jsonb)
     ON CONFLICT (hash) DO NOTHING`,
    [
      tx.hash,
      fb.height.toString(),
      fb.hash,
      tx.index,
      fb.at,
      tx.kind,
      tx.sender,
      tx.sponsor,
      total.toString(),
      tx.sponsorCostMicroCcd.toString(),
      eur?.toString() ?? null,
      entrypointOf(d),
      tx.transfer?.to ?? null,
      JSON.stringify(detail),
    ],
  );
}

async function upsertViews(q: Queryable, fb: FetchedBlock, enr: BlockEnrichment, openTx: ReadonlyMap<string, string>): Promise<void> {
  const h = fb.height.toString();
  for (const [token, v] of enr.sellers) {
    await q.query(
      `INSERT INTO sellers (token, owner, view, as_of_height) VALUES ($1::numeric, $2, $3::jsonb, $4)
       ON CONFLICT (token) DO UPDATE SET owner = EXCLUDED.owner, view = EXCLUDED.view, as_of_height = EXCLUDED.as_of_height
       WHERE sellers.as_of_height <= EXCLUDED.as_of_height`,
      [token.toString(), account(v.owner), JSON.stringify(sellerViewJson(token, v)), h],
    );
  }
  for (const [lineId, v] of enr.lines) {
    await q.query(
      `INSERT INTO lines (line_id, owner, buyer_token, tier, standing_key, ci, open_tx, view, as_of_height)
       VALUES ($1::numeric, $2, $3::numeric, $4, $5, $6, $7, $8::jsonb, $9)
       ON CONFLICT (line_id) DO UPDATE SET view = EXCLUDED.view, as_of_height = EXCLUDED.as_of_height,
         open_tx = COALESCE(lines.open_tx, EXCLUDED.open_tx)
       WHERE lines.as_of_height <= EXCLUDED.as_of_height`,
      [
        lineId.toString(),
        account(v.owner),
        v.buyerToken.toString(),
        v.tier,
        formatStandingKey(v.standingKey),
        v.ci,
        openTx.get(`line:${lineId}`) ?? null,
        JSON.stringify(lineViewJson(lineId, v)),
        h,
      ],
    );
  }
  for (const [tabId, v] of enr.tabs) {
    await q.query(
      `INSERT INTO tabs (tab_id, line_id, seller_token, open_tx, view, as_of_height)
       VALUES ($1::numeric, $2::numeric, $3::numeric, $4, $5::jsonb, $6)
       ON CONFLICT (tab_id) DO UPDATE SET view = EXCLUDED.view, as_of_height = EXCLUDED.as_of_height,
         open_tx = COALESCE(tabs.open_tx, EXCLUDED.open_tx)
       WHERE tabs.as_of_height <= EXCLUDED.as_of_height`,
      [tabId.toString(), v.lineId.toString(), v.sellerToken.toString(), openTx.get(`tab:${tabId}`) ?? null, JSON.stringify(tabViewJson(tabId, v)), h],
    );
  }
  for (const [text, s] of enr.standing) {
    await q.query(
      `INSERT INTO standing (key, kind, tier, k, open_limits, open_defaults, flag_until_ms, defaults_total, on_time_cycles, cap, as_of_height, updated_at_ms)
       VALUES ($1, $2, $3, $4, $5::numeric, $6, $7::numeric, $8, $9, $10::numeric, $11, $12)
       ON CONFLICT (key) DO UPDATE SET tier = COALESCE(EXCLUDED.tier, standing.tier), k = EXCLUDED.k, open_limits = EXCLUDED.open_limits,
         open_defaults = EXCLUDED.open_defaults, flag_until_ms = EXCLUDED.flag_until_ms, defaults_total = EXCLUDED.defaults_total,
         on_time_cycles = EXCLUDED.on_time_cycles, cap = COALESCE(EXCLUDED.cap, standing.cap), as_of_height = EXCLUDED.as_of_height,
         updated_at_ms = EXCLUDED.updated_at_ms
       WHERE standing.as_of_height <= EXCLUDED.as_of_height`,
      [
        text,
        s.key.kind,
        s.tier,
        s.standing.k,
        s.standing.openLimits.toString(),
        s.standing.openDefaults,
        s.standing.flagUntil.toString(),
        s.standing.defaultsTotal,
        s.standing.onTimeCycles,
        s.cap?.toString() ?? null,
        h,
        fb.at,
      ],
    );
  }
}

export interface ApplyDeps {
  readonly sql: Sql;
  readonly watched: WatchedContracts;
  /** The modules the registries must run; without them every registry upgrade halts following. */
  readonly pinned?: PinnedModules;
}

/** Applies a block atomically; returns the SSE messages of its newly inserted events. */
export async function applyBlock(deps: ApplyDeps, fb: FetchedBlock, enr: BlockEnrichment, opts: ApplyOptions): Promise<StreamItem[]> {
  const upgraded = haltingRegistryUpgrade(fb, deps.pinned);
  if (upgraded !== undefined) {
    throw new RegistryUpgradedError(`${upgraded.source} was upgraded from ${upgraded.from} to ${upgraded.to} at height ${fb.height}`);
  }
  return deps.sql.transaction(async (q) => {
    const inserted: EventRow[] = [];
    const openTx = new Map<string, string>();
    for (const d of fb.txs) {
      const settlement = await settlementFor(q, d);
      const ctx: BureauContext = { enr, d, settlement };
      const events = d.events.map((ev) => toNewEvent(fb, d, ev, ctx));
      await insertTx(q, fb, d, deps.watched, events);
      await recordBureauModules(q, fb, d);
      for (const [i, ne] of events.entries()) {
        const ev = d.events[i] as DecodedEvent;
        if (ev.source === 'bureau' && ev.event.type === 'LineOpened') openTx.set(`line:${ev.event.lineId}`, d.tx.hash);
        if (ev.source === 'bureau' && ev.event.type === 'TabOpened') openTx.set(`tab:${ev.event.tabId}`, d.tx.hash);
        const row = await insertEvent(q, ne);
        if (row === null) continue;
        inserted.push(row);
        if (ev.source === 'bureau' && ev.event.type === 'TabSettled' && settlement !== null) {
          await recordSettlement(q, fb, d.tx.hash, settlement, ev.event.cycle, ev.event.onTime, ev.event.acked);
        }
      }
    }
    await upsertViews(q, fb, enr, openTx);
    await refreshProjections(q, inserted);
    await recordUndecodable(q, fb.undecodable);
    if (opts.cursorKey !== null) await setKv(q, opts.cursorKey, fb.height.toString());
    return inserted.map(streamItemFromRow).filter(nonNull);
  });
}
