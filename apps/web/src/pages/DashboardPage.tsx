/**
 * `/dashboard`: measured figures from the indexer, split between team-controlled accounts (ours)
 * and everyone else. A null measurement reads "not measured yet"; nothing is estimated here.
 */
import type { LedgerLine, Metrics } from '../api/indexer.js';
import { ErrorNotice, Loading, NotMeasured, TxLink } from '../components/ui.js';
import { useAsync, useTitle } from '../hooks.js';
import { formatCcd, formatCount, formatEurMicro, formatUtc } from '../lib/format.js';
import { useServices } from '../services.js';

type MetricKey = Exclude<keyof Metrics, 'registryChecksPerCall'>;

const ROWS: readonly (readonly [MetricKey, string, 'count' | 'ccd' | 'ratio'])[] = [
  ['sellers', 'Sellers registered', 'count'],
  ['buyers', 'Buyer agents with a line', 'count'],
  ['lines', 'Lines opened', 'count'],
  ['tabs', 'Tabs opened', 'count'],
  ['settledCycles', 'Cycles settled', 'count'],
  ['settledMicroCcd', 'CCD settled to sellers', 'ccd'],
  ['settledCalls', 'Paid calls settled (proven by close vouchers)', 'count'],
  ['defaults', 'Defaults reported', 'count'],
  ['cures', 'Defaults cured', 'count'],
  ['vouchersReported', 'Vouchers in default reports', 'count'],
  ['notaryPaidRepairs', 'Badge repairs paid to Notary', 'count'],
  ['notaryRepairs', 'Badge repairs completed (re-pinned, badge valid)', 'count'],
  ['sponsoredTx', 'Sponsored transactions', 'count'],
  ['sponsorSpendMicroCcd', 'Fees paid by the sponsor', 'ccd'],
  ['paidCallsPerSponsoredTx', 'Paid calls per sponsored transaction', 'ratio'],
];

function MetricValue({ value, kind }: { value: string | null | undefined; kind: 'count' | 'ccd' | 'ratio' }) {
  if (value === null || value === undefined) return <NotMeasured />;
  if (kind === 'ccd') return <>{formatCcd(BigInt(value))}</>;
  return <>{formatCount(value)}</>;
}

/** `a / b` for two measured decimal strings, to one decimal, or null when either is missing or b is 0. */
export function measuredRatio(a: string | null, b: string | null): string | null {
  if (a === null || b === null) return null;
  const x = Number(a);
  const y = Number(b);
  if (!Number.isFinite(x) || !Number.isFinite(y) || y === 0) return null;
  return (x / y).toFixed(1);
}

function StatTile({ label, value, testId }: { label: string; value: string | null | undefined; testId: string }) {
  return (
    <div className="tile">
      <p className="tile-label">{label}</p>
      <p className="tile-value" data-testid={testId}>
        {value === null || value === undefined ? <NotMeasured /> : formatCount(value)}
      </p>
    </div>
  );
}

const LEDGER_ROWS: readonly (readonly ['exact' | 'steadyStateTab' | 'firstCycleAllIn', string])[] = [
  ['exact', 'Exact payment: one sponsored transfer per call'],
  ['steadyStateTab', 'Steady-state tab: one settlement per billing cycle'],
  ['firstCycleAllIn', 'First cycle all-in: line, tab, proof anchors and the first settlement'],
];

function LedgerRow({ title, line }: { title: string; line: LedgerLine }) {
  return (
    <tr>
      <th scope="row">{title}</th>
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

export function DashboardPage() {
  useTitle('Dashboard');
  const { indexer } = useServices();
  const data = useAsync(() => Promise.all([indexer.metricsSummary(), indexer.metricsLedger()]), []);

  return (
    <>
      <h1>Measurements</h1>
      <p className="lead">
        Every figure comes from finalized testnet transactions. “Ours” counts the accounts the team controls (listed in the project’s
        provenance notes, including the staged defaulter); “external” is everyone else.
      </p>
      {data.status === 'loading' ? <Loading what="measurements" /> : null}
      {data.status === 'error' ? <ErrorNotice error={data.error} onRetry={data.reload} /> : null}
      {data.status === 'ready'
        ? (() => {
            const [summary, ledger] = data.data;
            const n = summary.ours.paidCallsPerSponsoredTx;
            const down = measuredRatio(ledger.exact.perCallEurMicro, ledger.steadyStateTab.perCallEurMicro);
            return (
              <>
                <section aria-labelledby="kpi-title">
                  <h2 id="kpi-title">Per call</h2>
                  <div className="tiles">
                    <StatTile label="Paid calls per sponsored transaction (ours)" value={summary.ours.paidCallsPerSponsoredTx} testId="kpi-calls-ours" />
                    <StatTile label="Paid calls per sponsored transaction (external)" value={summary.external.paidCallsPerSponsoredTx} testId="kpi-calls-external" />
                    <StatTile label="Registry checks per call (ours)" value={summary.ours.registryChecksPerCall} testId="kpi-registry-ours" />
                    <StatTile label="Registry checks per call (external)" value={summary.external.registryChecksPerCall} testId="kpi-registry-external" />
                  </div>
                  <p data-testid="kpi-summary">
                    {n === null || down === null ? (
                      <>
                        Settlements per call and the sponsor cost reduction: <NotMeasured />.
                      </>
                    ) : (
                      <>
                        One settlement per {formatCount(n)} paid calls; sponsor € per call down {down}× against exact payments (measured).
                      </>
                    )}
                  </p>
                </section>

                <section aria-labelledby="ledger-title">
                  <h2 id="ledger-title">Measured € ledger, per paid call</h2>
                  <div className="table-scroll">
                    <table className="table table-wide">
                      <caption>Sponsor cost per paid call, from the fees of the listed transactions</caption>
                      <thead>
                        <tr>
                          <th scope="col">Path</th>
                          <th scope="col" className="num">
                            € per call
                          </th>
                          <th scope="col">Basis</th>
                          <th scope="col">Transactions</th>
                        </tr>
                      </thead>
                      <tbody>
                        {LEDGER_ROWS.map(([key, title]) => (
                          <LedgerRow key={key} title={title} line={ledger[key]} />
                        ))}
                      </tbody>
                    </table>
                  </div>
                </section>

                <section aria-labelledby="split-title">
                  <h2 id="split-title">Ours and external</h2>
                  <div className="table-scroll">
                    <table className="table">
                      <caption>Activity on the bureau, split by who controls the accounts</caption>
                      <thead>
                        <tr>
                          <th scope="col">Measure</th>
                          <th scope="col" className="num">
                            Ours
                          </th>
                          <th scope="col" className="num">
                            External
                          </th>
                        </tr>
                      </thead>
                      <tbody>
                        {ROWS.map(([key, label, kind]) => (
                          <tr key={key}>
                            <th scope="row">{label}</th>
                            <td className="num" data-testid={`ours-${key}`}>
                              <MetricValue value={summary.ours[key]} kind={kind} />
                            </td>
                            <td className="num" data-testid={`external-${key}`}>
                              <MetricValue value={summary.external[key]} kind={kind} />
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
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
