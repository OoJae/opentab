/**
 * Usage metrics, split ours vs external by docs/provenance.md, and the three-line EUR ledger.
 *
 * Split rules (CI lines, opened with a flagged CI attestor, are excluded from usage metrics):
 * - sellers by the seller owner; buyers, lines, tabs, settlements (settleTab transactions, CCD and
 *   the calls their close vouchers proved), defaults, cures, resolutions and reported vouchers by
 *   the line owner. A cure is a default cured by a settlement; a resolution is the admin's
 *   `resolveDefault` after a human review (a `DefaultCured` that a `FlagCleared` follows in the same
 *   transaction), which is not counted as a cure;
 * - sponsored transactions, sponsor spend and Notary repairs by the transaction sender, over the
 *   finalized transactions a team sponsor paid for. A paid Notary repair is a sponsored exact
 *   payment (CCD transfer) into Notary's agentWallet. It counts as a completed repair only when,
 *   after it, an agent the payer controls (owner or agentWallet) was re-pinned with setAgentURI and
 *   that agent's badge verdict (local first, as the agent routes show it), checked after its latest
 *   URI change, is valid. The payment names no agent on chain, so a repair paid for someone else's
 *   agent is never counted as completed: the figure errs low.
 * - paid calls per sponsored transaction come from the team's facilitator and tab-gates (their
 *   counters cannot tell buyers apart), so they are reported under `ours` and are null under
 *   `external`, and null when no metrics source is configured; `paidCallsSource` says which.
 *
 * CI accounts (docs/provenance.md labels `CI_…`) are team accounts. The metrics that count by account
 * rather than by line (sellers, sponsored transactions, sponsor spend, Notary repairs) therefore
 * include the nightly CI run and CI's badge repairs under `ours`; `ci` reports that part, so a
 * reader can tell how much of `ours` it is.
 *
 * The ledger uses measured fees only (cost at the chain's CCD/EUR rate in each transaction's block)
 * and the calls each settlement's close voucher proved; a line with no measured transaction is null.
 * Its settlement lines exclude CI lines exactly as the usage metrics do (`NOT l.ci` on the tab's
 * line), so nightly CI settlements never enter the per-call figures. Exact payments are not tied to
 * a line and are counted by sponsor, as in the usage metrics, whoever sent them; the line's basis
 * says how many CI accounts sent.
 *
 * Each line lists the transactions its figure is computed from, newest first, up to
 * {@link LEDGER_HASHES} (the cap of `ledgerLineSchema`), and says how many there are in `txCount`: the
 * list is complete exactly when its length equals `txCount`, so a reader can recompute the figure
 * from the chain (scripts/ops/reconcile-euro.ts).
 */
import { LEDGER_LINE_MAX_HASHES, type Ledger, type LedgerLine, type Metrics, type MetricsSummary, type PaidCallsSource } from '@opentab/indexer-client';
import type { Queryable, Sql } from '../db/sql.js';
import { roundDiv } from './eur.js';
import type { PaidCallReading } from './prometheus.js';

export interface MetricsConfig {
  /** Team-controlled accounts. */
  readonly team: readonly string[];
  /** Team sponsor accounts. */
  readonly sponsors: readonly string[];
  /** Notary's agentWallet, or null. */
  readonly notaryWallet: string | null;
  /** CI accounts (team accounts labelled `CI_…`): their part of the by-account metrics is reported as `ci`. */
  readonly ci: readonly string[];
}

/** a / b with two decimals ("400.00"), or null when b is 0. */
export function ratio(a: bigint, b: bigint): string | null {
  if (b === 0n) return null;
  const v = roundDiv(a * 100n, b);
  return `${v / 100n}.${(v % 100n).toString().padStart(2, '0')}`;
}

/** One metric's values: ours, external, and the part of ours CI accounts account for (by-account metrics only). */
type Split = { ours: string; ext: string; ci: string };
const SLOT = { o: 'ours', e: 'ext', c: 'ci' } as const;

/** Reads one row whose columns are `<name>_o`, `<name>_e` and, where CI is counted, `<name>_c`. */
async function pair(q: Queryable, sql: string, params: readonly unknown[]): Promise<Record<string, Split>> {
  const row = (await q.query<Record<string, string | null>>(sql, params))[0] ?? {};
  const out: Record<string, Split> = {};
  for (const [k, v] of Object.entries(row)) {
    const m = /^(.*)_(o|e|c)$/.exec(k);
    if (m === null) continue;
    const slot = (out[m[1] as string] ??= { ours: '0', ext: '0', ci: '0' });
    slot[SLOT[m[2] as keyof typeof SLOT]] = v ?? '0';
  }
  return out;
}

/**
 * Paid Notary repairs ($3 is Notary's agentWallet; none without it) and the completed ones, split by
 * the payer ($1, team accounts; $4, CI accounts), over transfers a team sponsor ($2) paid for. "After
 * the payment" is by (block, transaction index); a URI change in the payment's own block without a
 * known index does not count. Only paid repairs run the agent lookup.
 */
const REPAIRS_SQL = `
  SELECT COUNT(*) FILTER (WHERE o)::text AS paid_o, COUNT(*) FILTER (WHERE NOT o)::text AS paid_e,
         COUNT(*) FILTER (WHERE o AND done)::text AS done_o, COUNT(*) FILTER (WHERE NOT o AND done)::text AS done_e,
         COUNT(*) FILTER (WHERE c)::text AS paid_c, COUNT(*) FILTER (WHERE c AND done)::text AS done_c
  FROM (
    SELECT r.sender = ANY($1::text[]) AS o, r.sender = ANY($4::text[]) AS c,
           EXISTS (
             SELECT 1
             FROM agents a
             JOIN LATERAL (SELECT valid, checked_at_ms FROM badges WHERE token = a.token ORDER BY (source = 'local') DESC LIMIT 1) b ON true
             CROSS JOIN LATERAL (SELECT MAX(at_ms) AS last_uri_ms FROM events
                                 WHERE source = 'cis8004' AND kind = 'URIUpdated' AND token = a.token) u
             WHERE (a.owner = r.sender OR a.agent_wallet = r.sender) AND a.status = 'Active'
               AND b.valid AND b.checked_at_ms >= u.last_uri_ms
               AND EXISTS (SELECT 1 FROM events e
                           WHERE e.source = 'cis8004' AND e.kind = 'URIUpdated' AND e.token = a.token
                             AND (e.block_height, COALESCE(e.tx_index, -1)) > (r.block_height, r.tx_index))
           ) AS done
    FROM txs r
    WHERE r.sponsor = ANY($2::text[]) AND r.kind = 'transfer' AND $3::text IS NOT NULL AND r.transfer_to = $3::text
  ) x`;

export async function metricsSummary(q: Queryable, cfg: MetricsConfig, reading: PaidCallReading | null, nowMs: number): Promise<MetricsSummary> {
  const team = [...cfg.team];
  const ci = [...cfg.ci];
  const sellers = await pair(
    q,
    `SELECT COUNT(*) FILTER (WHERE owner = ANY($1::text[]))::text AS sellers_o,
            COUNT(*) FILTER (WHERE NOT owner = ANY($1::text[]))::text AS sellers_e,
            COUNT(*) FILTER (WHERE owner = ANY($2::text[]))::text AS sellers_c FROM sellers`,
    [team, ci],
  );
  const lines = await pair(
    q,
    `SELECT COUNT(*) FILTER (WHERE o)::text AS lines_o, COUNT(*) FILTER (WHERE NOT o)::text AS lines_e,
            COUNT(DISTINCT buyer_token) FILTER (WHERE o)::text AS buyers_o, COUNT(DISTINCT buyer_token) FILTER (WHERE NOT o)::text AS buyers_e
     FROM (SELECT buyer_token, owner = ANY($1::text[]) AS o FROM lines WHERE NOT ci) l`,
    [team],
  );
  const tabs = await pair(
    q,
    `SELECT COUNT(*) FILTER (WHERE l.owner = ANY($1::text[]))::text AS tabs_o, COUNT(*) FILTER (WHERE NOT l.owner = ANY($1::text[]))::text AS tabs_e
     FROM tabs t JOIN lines l ON l.line_id = t.line_id WHERE NOT l.ci`,
    [team],
  );
  const settled = await pair(
    q,
    `SELECT COUNT(*) FILTER (WHERE o)::text AS cycles_o, COUNT(*) FILTER (WHERE NOT o)::text AS cycles_e,
            COALESCE(SUM(amount_micro_ccd) FILTER (WHERE o), 0)::text AS amount_o, COALESCE(SUM(amount_micro_ccd) FILTER (WHERE NOT o), 0)::text AS amount_e,
            COALESCE(SUM(calls) FILTER (WHERE o), 0)::text AS calls_o, COALESCE(SUM(calls) FILTER (WHERE NOT o), 0)::text AS calls_e
     FROM (SELECT s.amount_micro_ccd, s.calls, l.owner = ANY($1::text[]) AS o
           FROM settlements s JOIN tabs t ON t.tab_id = s.tab_id JOIN lines l ON l.line_id = t.line_id WHERE NOT l.ci) x`,
    [team],
  );
  const defaults = await pair(
    q,
    `SELECT COUNT(*) FILTER (WHERE kind = 'DefaultReported' AND o)::text AS defaults_o,
            COUNT(*) FILTER (WHERE kind = 'DefaultReported' AND NOT o)::text AS defaults_e,
            COUNT(*) FILTER (WHERE kind = 'DefaultCured' AND NOT resolved AND o)::text AS cures_o,
            COUNT(*) FILTER (WHERE kind = 'DefaultCured' AND NOT resolved AND NOT o)::text AS cures_e,
            COUNT(*) FILTER (WHERE kind = 'DefaultCured' AND resolved AND o)::text AS resolutions_o,
            COUNT(*) FILTER (WHERE kind = 'DefaultCured' AND resolved AND NOT o)::text AS resolutions_e,
            COALESCE(SUM((data->>'vouchers')::numeric) FILTER (WHERE kind = 'DefaultReported' AND o), 0)::text AS vouchers_o,
            COALESCE(SUM((data->>'vouchers')::numeric) FILTER (WHERE kind = 'DefaultReported' AND NOT o), 0)::text AS vouchers_e
     FROM (SELECT e.kind, e.data, l.owner = ANY($1::text[]) AS o,
                  EXISTS (SELECT 1 FROM events f WHERE f.source = 'bureau' AND f.kind = 'FlagCleared' AND f.tx_hash = e.tx_hash) AS resolved
           FROM events e JOIN tabs t ON t.tab_id = e.tab_id JOIN lines l ON l.line_id = t.line_id
           WHERE e.source = 'bureau' AND e.kind IN ('DefaultReported', 'DefaultCured') AND NOT l.ci) x`,
    [team],
  );
  const sponsored = await pair(
    q,
    `SELECT COUNT(*) FILTER (WHERE o)::text AS tx_o, COUNT(*) FILTER (WHERE NOT o)::text AS tx_e, COUNT(*) FILTER (WHERE c)::text AS tx_c,
            COALESCE(SUM(sponsor_cost_micro_ccd) FILTER (WHERE o), 0)::text AS spend_o,
            COALESCE(SUM(sponsor_cost_micro_ccd) FILTER (WHERE NOT o), 0)::text AS spend_e,
            COALESCE(SUM(sponsor_cost_micro_ccd) FILTER (WHERE c), 0)::text AS spend_c
     FROM (SELECT sponsor_cost_micro_ccd, sender = ANY($1::text[]) AS o, sender = ANY($3::text[]) AS c FROM txs WHERE sponsor = ANY($2::text[])) x`,
    [team, [...cfg.sponsors], ci],
  );
  const repairs = await pair(q, REPAIRS_SQL, [team, [...cfg.sponsors], cfg.notaryWallet, ci]);
  const pick = (s: Record<string, Split>, name: string, side: keyof Split): string => s[name]?.[side] ?? '0';
  const build = (side: 'ours' | 'ext', paidCallsPerSponsoredTx: string | null): Metrics => ({
    sellers: pick(sellers, 'sellers', side),
    buyers: pick(lines, 'buyers', side),
    lines: pick(lines, 'lines', side),
    tabs: pick(tabs, 'tabs', side),
    settledCycles: pick(settled, 'cycles', side),
    settledMicroCcd: pick(settled, 'amount', side),
    settledCalls: pick(settled, 'calls', side),
    defaults: pick(defaults, 'defaults', side),
    cures: pick(defaults, 'cures', side),
    resolutions: pick(defaults, 'resolutions', side),
    vouchersReported: pick(defaults, 'vouchers', side),
    notaryPaidRepairs: pick(repairs, 'paid', side),
    notaryRepairs: pick(repairs, 'done', side),
    sponsoredTx: pick(sponsored, 'tx', side),
    sponsorSpendMicroCcd: pick(sponsored, 'spend', side),
    paidCallsPerSponsoredTx,
  });
  let oursRatio: string | null = null;
  let source: PaidCallsSource | null = null;
  if (reading !== null) {
    // Only the facilitator's own counters: the tab-gates' paid-call counters reset on every gate
    // restart, so over the chain's all-time sponsored count they gave no meaningful ratio (DOC-19).
    if (reading.facilitatorPaidCalls !== null && reading.facilitatorTransactions !== null) {
      oursRatio = ratio(reading.facilitatorPaidCalls, reading.facilitatorTransactions);
      source = 'facilitator';
    }
  }
  return {
    ours: build('ours', oursRatio),
    external: build('ext', null),
    ci: {
      sellers: pick(sellers, 'sellers', 'ci'),
      sponsoredTx: pick(sponsored, 'tx', 'ci'),
      sponsorSpendMicroCcd: pick(sponsored, 'spend', 'ci'),
      notaryPaidRepairs: pick(repairs, 'paid', 'ci'),
      notaryRepairs: pick(repairs, 'done', 'ci'),
    },
    paidCallsSource: oursRatio === null ? null : source,
    generatedAt: new Date(nowMs).toISOString(),
  };
}

/** The most hashes one ledger line lists (`ledgerLineSchema`'s cap); past it, the newest are listed and `txCount` says how many there are. */
export const LEDGER_HASHES = LEDGER_LINE_MAX_HASHES;

export async function ledger(q: Queryable, cfg: MetricsConfig): Promise<Ledger> {
  const sponsors = [...cfg.sponsors];
  const exactAgg = (await q.query<{ n: string; ci: string; eur: string }>(
    `SELECT COUNT(*)::text AS n, COUNT(*) FILTER (WHERE sender = ANY($2::text[]))::text AS ci, COALESCE(SUM(cost_eur_micro), 0)::text AS eur FROM txs
     WHERE sponsor = ANY($1::text[]) AND kind IN ('transfer', 'tokenTransfer') AND cost_eur_micro IS NOT NULL`,
    [sponsors, [...cfg.ci]],
  ))[0] ?? { n: '0', ci: '0', eur: '0' };
  const exactHashes = await q.query<{ hash: string }>(
    `SELECT hash FROM txs WHERE sponsor = ANY($1::text[]) AND kind IN ('transfer', 'tokenTransfer') AND cost_eur_micro IS NOT NULL
     ORDER BY block_height DESC, tx_index DESC LIMIT ${LEDGER_HASHES}`,
    [sponsors],
  );
  const n = BigInt(exactAgg.n);
  const exact: LedgerLine =
    n === 0n
      ? { perCallEurMicro: null, basis: 'No sponsored exact payment has been measured yet.', txHashes: [], txCount: '0' }
      : {
          perCallEurMicro: roundDiv(BigInt(exactAgg.eur), n).toString(),
          basis: `Mean fee of ${n} sponsored exact-payment transfers (${exactAgg.ci} of them sent by CI accounts); each paid call is one transaction.`,
          txHashes: exactHashes.map((r) => r.hash),
          txCount: n.toString(),
        };

  const steadyAgg = (await q.query<{ n: string; eur: string; calls: string }>(
    `SELECT COUNT(*)::text AS n, COALESCE(SUM(t.cost_eur_micro), 0)::text AS eur, COALESCE(SUM(s.calls), 0)::text AS calls
     FROM settlements s JOIN txs t ON t.hash = s.tx_hash JOIN tabs tb ON tb.tab_id = s.tab_id JOIN lines l ON l.line_id = tb.line_id
     WHERE NOT s.first_for_tab AND s.calls > 0 AND t.cost_eur_micro IS NOT NULL AND NOT l.ci`,
  ))[0] ?? { n: '0', eur: '0', calls: '0' };
  const steadyHashes = await q.query<{ hash: string }>(
    `SELECT s.tx_hash AS hash FROM settlements s JOIN txs t ON t.hash = s.tx_hash JOIN tabs tb ON tb.tab_id = s.tab_id JOIN lines l ON l.line_id = tb.line_id
     WHERE NOT s.first_for_tab AND s.calls > 0 AND t.cost_eur_micro IS NOT NULL AND NOT l.ci
     ORDER BY s.block_height DESC, t.tx_index DESC LIMIT ${LEDGER_HASHES}`,
  );
  const steadyCalls = BigInt(steadyAgg.calls);
  const steadyStateTab: LedgerLine =
    steadyCalls === 0n
      ? { perCallEurMicro: null, basis: 'No settlement after a tab’s first cycle has been measured yet.', txHashes: [], txCount: '0' }
      : {
          perCallEurMicro: roundDiv(BigInt(steadyAgg.eur), steadyCalls).toString(),
          basis: `Fees of ${steadyAgg.n} settleTab transactions after each tab's first cycle, divided by the ${steadyCalls} calls their close vouchers proved.`,
          txHashes: steadyHashes.map((r) => r.hash),
          txCount: steadyAgg.n,
        };

  const firsts = await q.query<{ settle: string; open_tab: string; open_line: string | null; eur: string; calls: string }>(
    `SELECT s.tx_hash AS settle, tb.open_tx AS open_tab, CASE WHEN line_first THEN l.open_tx END AS open_line,
            (st.cost_eur_micro + ot.cost_eur_micro + CASE WHEN line_first THEN lt.cost_eur_micro ELSE 0 END)::text AS eur,
            s.calls::text AS calls
     FROM settlements s
     JOIN tabs tb ON tb.tab_id = s.tab_id
     JOIN lines l ON l.line_id = tb.line_id
     JOIN txs st ON st.hash = s.tx_hash
     JOIN txs ot ON ot.hash = tb.open_tx
     LEFT JOIN txs lt ON lt.hash = l.open_tx
     CROSS JOIN LATERAL (SELECT tb.tab_id = (SELECT MIN(tab_id) FROM tabs WHERE line_id = l.line_id) AS line_first) f
     WHERE s.first_for_tab AND s.calls > 0 AND NOT l.ci
       AND st.cost_eur_micro IS NOT NULL AND ot.cost_eur_micro IS NOT NULL
       AND (NOT line_first OR lt.cost_eur_micro IS NOT NULL)
     ORDER BY s.block_height DESC, st.tx_index DESC`,
  );
  const firstCalls = firsts.reduce((a, r) => a + BigInt(r.calls), 0n);
  const firstEur = firsts.reduce((a, r) => a + BigInt(r.eur), 0n);
  const firstTxs = [...new Set(firsts.flatMap((r) => [r.settle, r.open_tab, ...(r.open_line === null ? [] : [r.open_line])]))];
  const firstCycleAllIn: LedgerLine =
    firstCalls === 0n
      ? { perCallEurMicro: null, basis: 'No first-cycle settlement has been measured yet.', txHashes: [], txCount: '0' }
      : {
          perCallEurMicro: roundDiv(firstEur, firstCalls).toString(),
          basis: `openLine, openTab and first settleTab fees of ${firsts.length} tabs (each line's fee counted once), divided by the ${firstCalls} calls their first settlements proved.`,
          txHashes: firstTxs.slice(0, LEDGER_HASHES),
          txCount: firstTxs.length.toString(),
        };
  return { exact, steadyStateTab, firstCycleAllIn };
}

/**
 * {@link ledger} over one snapshot of the database (a read-only REPEATABLE READ transaction): the
 * follower applies blocks meanwhile, and each line's figure, `txCount` and hashes come from separate
 * statements, which must see the same transactions.
 */
export function ledgerSnapshot(sql: Sql, cfg: MetricsConfig): Promise<Ledger> {
  return sql.transaction(async (q) => {
    await q.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
    return ledger(q, cfg);
  });
}
