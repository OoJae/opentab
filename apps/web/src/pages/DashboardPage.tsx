/**
 * `/dashboard`: measured figures from the indexer, split between team-controlled accounts (ours)
 * and everyone else, each saying what it counts.
 *
 * The nightly CI run uses team accounts, so it is "ours". The line, tab, settlement and default
 * figures leave lines opened with the flagged CI attestor out; the seller, sponsored-transaction and
 * Notary-repair figures count by account, so CI is inside ours there, and the page shows its part
 * (`ci`, services/indexer/API.md) when the indexer reports it. The indexer's
 * `paidCallsPerSponsoredTx` is the facilitator's paid calls over every transaction it put on chain
 * (openTab, closeTab and the rest, not only settlements), so it is labelled that way; paid calls per
 * settlement is derived from the settlement figures. A null measurement reads "not measured yet";
 * nothing is estimated here.
 *
 * "Ours" also holds the STAGED defaulter (the agents docs/deployments/testnet.json marks `staged`
 * and their owner's accounts): the table has an "Of which STAGED" column, filled from the
 * indexer's `staged` share when it reports one and "included, not reported" until then, and the
 * page names the staged agents beside it.
 */
import { Fragment, type ReactNode } from 'react';
import deployment from '../../../../docs/deployments/testnet.json' with { type: 'json' };
import type { CiShare, LedgerLine, Metrics, MetricsSummary, PaidCallsSource, StagedShare } from '../api/indexer.js';
import { ErrorNotice, Label, Loading, NotMeasured, TxLink } from '../components/ui.js';
import { useAsync, useTitle } from '../hooks.js';
import { formatCcd, formatCount, formatEurMicro, formatUtc } from '../lib/format.js';
import { useServices } from '../services.js';

type MetricKey = Exclude<keyof Metrics, 'paidCallsPerSponsoredTx'>;

/** The STAGED agents, as docs/deployments/testnet.json marks them: a team-owned defaulter and its owner's other agents. */
export const STAGED_AGENTS: readonly { readonly tokenId: string; readonly name: string }[] = deployment.agents
  .filter((a) => 'staged' in a && a.staged === true)
  .map((a) => ({ tokenId: a.tokenId, name: a.name.replace(/\s*\(STAGED\)$/, '') }));

/**
 * How a figure treats the nightly CI run: it leaves CI lines out altogether, or it counts by
 * account and so includes CI's accounts inside ours (their part is `ci[share]`).
 */
type CiTreatment = { readonly ci: 'excluded' } | { readonly ci: 'included'; readonly share: keyof CiShare };

export interface MetricRow {
  readonly key: MetricKey;
  readonly label: string;
  /** What is counted and whom it is split by. */
  readonly counts: string;
  readonly kind: 'count' | 'ccd';
  readonly ci: CiTreatment;
}

const LEFT_OUT: CiTreatment = { ci: 'excluded' };
const inside = (share: keyof CiShare): CiTreatment => ({ ci: 'included', share });

/** The split table, with how each figure is counted (services/indexer/src/metrics/summary.ts). */
export const ROWS: readonly MetricRow[] = [
  { key: 'sellers', label: 'Sellers registered', counts: 'tab_bureau sellers, by the seller’s owner account', kind: 'count', ci: inside('sellers') },
  { key: 'buyers', label: 'Buyer agents with a line', counts: 'distinct buyer agents, by line owner', kind: 'count', ci: LEFT_OUT },
  { key: 'lines', label: 'Lines opened', counts: 'by line owner', kind: 'count', ci: LEFT_OUT },
  { key: 'tabs', label: 'Tabs opened', counts: 'by the owner of the tab’s line', kind: 'count', ci: LEFT_OUT },
  { key: 'settledCycles', label: 'Cycles settled', counts: 'settleTab transactions, by line owner', kind: 'count', ci: LEFT_OUT },
  { key: 'settledMicroCcd', label: 'CCD settled to sellers', counts: 'CCD the settlements forwarded, by line owner', kind: 'ccd', ci: LEFT_OUT },
  { key: 'settledCalls', label: 'Paid calls settled', counts: 'calls the settlements’ close vouchers proved, by line owner', kind: 'count', ci: LEFT_OUT },
  { key: 'defaults', label: 'Defaults reported', counts: 'by line owner', kind: 'count', ci: LEFT_OUT },
  { key: 'cures', label: 'Defaults cured', counts: 'by line owner', kind: 'count', ci: LEFT_OUT },
  { key: 'vouchersReported', label: 'Vouchers in default reports', counts: 'by line owner', kind: 'count', ci: LEFT_OUT },
  { key: 'notaryPaidRepairs', label: 'Badge repairs paid to Notary', counts: 'sponsored CCD transfers into Notary’s agentWallet, by payer', kind: 'count', ci: inside('notaryPaidRepairs') },
  {
    key: 'notaryRepairs',
    label: 'Badge repairs completed (re-pinned, badge valid)',
    counts: 'paid repairs whose payer’s agent was then re-pinned and checked valid, by payer',
    kind: 'count',
    ci: inside('notaryRepairs'),
  },
  { key: 'sponsoredTx', label: 'Sponsored transactions', counts: 'every finalized transaction a team sponsor paid the fee of, of any kind, by sender', kind: 'count', ci: inside('sponsoredTx') },
  { key: 'sponsorSpendMicroCcd', label: 'Fees paid by the sponsor', counts: 'the sponsor’s share of those fees, by sender', kind: 'ccd', ci: inside('sponsorSpendMicroCcd') },
];

function MetricValue({ value, kind }: { value: string | null | undefined; kind: 'count' | 'ccd' }) {
  if (value === null || value === undefined) return <NotMeasured />;
  if (kind === 'ccd') return <>{formatCcd(BigInt(value))}</>;
  return <>{formatCount(value)}</>;
}

/** The "of which CI" cell: CI's part of ours, "left out" where CI lines are not counted at all. */
function CiValue({ row, ci }: { row: MetricRow; ci: CiShare | undefined }) {
  if (row.ci.ci === 'excluded') return <span className="muted">left out</span>;
  if (ci === undefined) return <span className="muted">included, not reported</span>;
  return <MetricValue value={ci[row.ci.share]} kind={row.kind} />;
}

/** The "of which STAGED" cell: the STAGED accounts' part of ours, once the indexer reports it. */
function StagedValue({ row, staged }: { row: MetricRow; staged: StagedShare | undefined }) {
  const value = staged?.[row.key];
  if (value === undefined) return <span className="muted">included, not reported</span>;
  return <MetricValue value={value} kind={row.kind} />;
}

/** `a / b` for two measured decimal strings, to one decimal, or null when either is missing or b is 0. */
export function measuredRatio(a: string | null | undefined, b: string | null | undefined): string | null {
  if (a === null || a === undefined || b === null || b === undefined) return null;
  const x = Number(a);
  const y = Number(b);
  if (!Number.isFinite(x) || !Number.isFinite(y) || y === 0) return null;
  return (x / y).toFixed(1);
}

function StatTile({ label, value, testId, absent }: { label: string; value: string | null | undefined; testId: string; absent?: string }) {
  let shown: ReactNode;
  if (value === undefined && absent !== undefined) shown = <span className="not-measured">{absent}</span>;
  else if (value === null || value === undefined) shown = <NotMeasured />;
  else shown = formatCount(value);
  return (
    <div className="tile">
      <p className="tile-label">{label}</p>
      <p className="tile-value" data-testid={testId}>
        {shown}
      </p>
    </div>
  );
}

/**
 * The label of the indexer's paid-calls ratio, by where it came from. An indexer deployed before
 * `paidCallsSource` does not say, so its label names both possible sources.
 */
export function paidCallsLabel(source: PaidCallsSource | null | undefined): string {
  if (source === 'tabGates') return 'Tab-gate paid calls per sponsored transaction (all buyers)';
  if (source === 'facilitator') return 'Paid calls per transaction the facilitator put on chain (all buyers)';
  return 'Paid calls per facilitator or sponsored transaction (all buyers)';
}

/** What the paid-calls ratio counts, by source: never paid calls per settlement. */
export function paidCallsNote(source: PaidCallsSource | null | undefined): string {
  const facilitator =
    'the paid calls the hosted facilitator recorded (the calls each settlement’s close voucher proved, and one per exact payment) divided by every transaction it sponsored or relayed, rejected ones included: settlements, but also line and tab opens, tab closes, default reports and exact payments';
  const gates = 'the paid calls the tab-gates have served since they last started, divided by every sponsored transaction in the table below, CI’s included';
  const common =
    'It is not paid calls per settlement. Neither the facilitator nor the tab-gates can tell buyers apart, so the ratio is not split into ours and external, and it includes any CI call or transaction that went through them.';
  if (source === 'facilitator') return `The facilitator’s ratio is ${facilitator}. ${common}`;
  if (source === 'tabGates') return `The facilitator did not answer, so the ratio is ${gates}: a rough figure. ${common}`;
  return `The ratio is ${facilitator}; or, when the facilitator does not answer, ${gates}. This indexer does not say which. ${common}`;
}

/** The ratio in the sentence under the tiles, worded by source like its tile. */
function paidCallsSentence(n: string, source: PaidCallsSource | null | undefined): string {
  if (source === 'tabGates') return `${formatCount(n)} tab-gate paid calls per sponsored transaction of any kind.`;
  if (source === 'facilitator') {
    return `${formatCount(n)} paid calls per transaction the facilitator put on chain, which counts tab opens, closes and every other transaction it sponsored, not only settlements.`;
  }
  return `${formatCount(n)} paid calls per facilitator or sponsored transaction (see below), which counts every kind of transaction, not only settlements.`;
}

/**
 * The ledger rows: title, then what each counts. `firstCycleAllIn` sums only openLine, openTab and
 * the first settleTab (services/indexer/src/metrics/summary.ts): the identity proof's CCDVRA and
 * CCDVAA anchors, which the verifier's anchor account sends before each line, are not in it, so the
 * title does not name them and the scope says they are left out.
 */
export const LEDGER_ROWS: readonly (readonly ['exact' | 'steadyStateTab' | 'firstCycleAllIn', string, string])[] = [
  ['exact', 'Exact payment: one sponsored transfer per call', 'Every CCD transfer a team sponsor paid for, whoever sent it, so CI’s exact payments are included.'],
  ['steadyStateTab', 'Steady-state tab: one settlement per billing cycle', 'Settlements after each tab’s first cycle; CI lines left out.'],
  [
    'firstCycleAllIn',
    'First cycle: line, tab and the first settlement',
    'Each tab’s first settlement with its openTab, and its line’s openLine once. Not the identity proof’s CCDVRA and CCDVAA anchors the verifier sends before each line. CI lines left out.',
  ],
];

function LedgerRow({ title, scope, line }: { title: string; scope: string; line: LedgerLine }) {
  return (
    <tr>
      <th scope="row">
        {title}
        <br />
        <span className="small muted">{scope}</span>
      </th>
      <td className="num">{line.perCallEurMicro === null ? <NotMeasured /> : formatEurMicro(line.perCallEurMicro)}</td>
      <td>{line.basis === '' ? <NotMeasured /> : line.basis}</td>
      <td>
        {line.txHashes.length === 0 ? (
          <NotMeasured />
        ) : (
          <ul className="inline-list">
            {line.txHashes.map((h) => (
              <li key={h}>
                <TxLink hash={h} />
              </li>
            ))}
          </ul>
        )}
      </td>
    </tr>
  );
}

/** The sentence under the tiles: each part measured, or "not measured yet". */
function KpiSummary({ summary, down }: { summary: MetricsSummary; down: string | null }) {
  const perSettlement = measuredRatio(summary.ours.settledCalls, summary.ours.settledCycles);
  const n = summary.ours.paidCallsPerSponsoredTx;
  const parts: ReactNode[] = [
    perSettlement === null ? (
      <>
        Paid calls per settlement: <NotMeasured />.
      </>
    ) : (
      `One settlement per ${formatCount(perSettlement)} paid calls on our tabs (CI lines left out).`
    ),
    ...(n === null ? [] : [paidCallsSentence(n, summary.paidCallsSource)]),
    down === null ? (
      <>
        Fee per paid call against exact payments: <NotMeasured />.
      </>
    ) : (
      `Fee per paid call ${down}× lower on a steady-state tab than by exact payment (measured).`
    ),
  ];
  return (
    <p data-testid="kpi-summary">
      {parts.map((part, i) => (
        // The parts are fixed in number and order, so the index is a stable key.
        <Fragment key={i}>
          {i === 0 ? null : ' '}
          {part}
        </Fragment>
      ))}
    </p>
  );
}

export function DashboardPage() {
  useTitle('Dashboard');
  const { indexer } = useServices();
  const data = useAsync(() => Promise.all([indexer.metricsSummary(), indexer.metricsLedger()]), []);

  return (
    <>
      <h1>Measurements</h1>
      <p className="lead">
        The indexer counts these figures from finalized testnet transactions, except the paid calls per facilitator transaction, which
        come from the hosted facilitator’s own ledger (or the tab-gates’ counters when it does not answer). “Ours” is every account the
        team controls, listed in the project’s provenance notes: the hosted agents, the staged defaulter <Label kind="staged" /> and
        the nightly CI run’s accounts; “external” is everyone else. The CI run opens its lines with a flagged CI attestor: the line, tab, settlement and default
        figures leave those lines out, while the seller, sponsored-transaction and Notary-repair figures count by account and so include
        CI’s accounts, whose part is shown as “of which CI”. That part is what the accounts labelled CI_ in the provenance notes own, send
        or pay for; a transaction of a CI run sent by another team account counts as plain ours.
      </p>
      {data.status === 'loading' ? <Loading what="measurements" /> : null}
      {data.status === 'error' ? <ErrorNotice error={data.error} onRetry={data.reload} /> : null}
      {data.status === 'ready'
        ? (() => {
            const [summary, ledger] = data.data;
            const down = measuredRatio(ledger.exact.perCallEurMicro, ledger.steadyStateTab.perCallEurMicro);
            return (
              <>
                <section aria-labelledby="kpi-title">
                  <h2 id="kpi-title">Per call</h2>
                  <div className="tiles">
                    <StatTile
                      label="Paid calls per settlement (ours, CI lines left out)"
                      value={measuredRatio(summary.ours.settledCalls, summary.ours.settledCycles)}
                      testId="kpi-per-settlement-ours"
                    />
                    <StatTile
                      label="Paid calls per settlement (external)"
                      value={measuredRatio(summary.external.settledCalls, summary.external.settledCycles)}
                      testId="kpi-per-settlement-external"
                    />
                    <StatTile label={paidCallsLabel(summary.paidCallsSource)} value={summary.ours.paidCallsPerSponsoredTx} testId="kpi-calls-ours" />
                  </div>
                  <KpiSummary summary={summary} down={down} />
                  <p className="muted small" data-testid="kpi-note">
                    {paidCallsNote(summary.paidCallsSource)}
                  </p>
                </section>

                <section aria-labelledby="ledger-title">
                  <h2 id="ledger-title">Measured € ledger, per paid call</h2>
                  <div className="table-scroll">
                    <table className="table table-wide">
                      <caption>Fee per paid call: the whole fee of each measured transaction at its block’s CCD/EUR rate, over the calls it paid for</caption>
                      <thead>
                        <tr>
                          <th scope="col">Path</th>
                          <th scope="col" className="num">
                            € per call
                          </th>
                          <th scope="col">Basis</th>
                          <th scope="col">Newest transactions</th>
                        </tr>
                      </thead>
                      <tbody>
                        {LEDGER_ROWS.map(([key, title, scope]) => (
                          <LedgerRow key={key} title={title} scope={scope} line={ledger[key]} />
                        ))}
                      </tbody>
                    </table>
                  </div>
                </section>

                <section aria-labelledby="split-title">
                  <h2 id="split-title">Ours and external</h2>
                  <div className="table-scroll">
                    <table className="table">
                      <caption>
                        Activity split by who controls the accounts. “Of which CI” is the part of ours the nightly CI run’s accounts account for;
                        “left out” marks a figure that does not count CI lines at all. “Of which STAGED” is the part the staged defaulter’s
                        accounts account for.
                      </caption>
                      <thead>
                        <tr>
                          <th scope="col">Measure</th>
                          <th scope="col" className="num">
                            Ours
                          </th>
                          <th scope="col" className="num">
                            Of which CI
                          </th>
                          <th scope="col" className="num">
                            Of which <Label kind="staged" />
                          </th>
                          <th scope="col" className="num">
                            External
                          </th>
                        </tr>
                      </thead>
                      <tbody>
                        {ROWS.map((row) => (
                          <tr key={row.key}>
                            <th scope="row">
                              {row.label}
                              <br />
                              <span className="small muted" data-testid={`counts-${row.key}`}>
                                {row.counts}
                              </span>
                            </th>
                            <td className="num" data-testid={`ours-${row.key}`}>
                              <MetricValue value={summary.ours[row.key]} kind={row.kind} />
                            </td>
                            <td className="num" data-testid={`ci-${row.key}`}>
                              <CiValue row={row} ci={summary.ci} />
                            </td>
                            <td className="num" data-testid={`staged-${row.key}`}>
                              <StagedValue row={row} staged={summary.staged} />
                            </td>
                            <td className="num" data-testid={`external-${row.key}`}>
                              <MetricValue value={summary.external[row.key]} kind={row.kind} />
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  <p className="small" data-testid="staged-note">
                    <Label kind="staged" /> Ours includes the staged defaulter and its owner’s other agents:{' '}
                    {STAGED_AGENTS.map((a) => `${a.name} (agent ${a.tokenId})`).join(', ')}, owned by team accounts labelled STAGED in the provenance notes. Their lines, tabs, settlements, defaults and cures are staged for the
                    demo, not use by a customer.{' '}
                    {summary.staged === undefined
                      ? 'This indexer does not report their share yet, so “Of which STAGED” reads “included, not reported”: read every default and cure in ours as possibly staged.'
                      : '“Of which STAGED” is their share.'}
                  </p>
                  <p className="muted small" data-testid="repairs-note">
                    A badge repair counts as completed once, after the payment, an agent of the paying account was re-pinned with setAgentURI
                    and its badge then checked valid. The payment names no agent on chain, so a repair paid for another account’s agent is
                    counted as paid only.
                  </p>
                  <p className="muted small">Generated {formatUtc(summary.generatedAt)}.</p>
                </section>
              </>
            );
          })()
        : null}
    </>
  );
}
