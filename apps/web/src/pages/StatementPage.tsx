/**
 * `/statement/:lineId`: one credit line's statement. The line's terms and status; each tab on it
 * with its seller, limit, cycle length and status; each settlement with its cycle, amount, on time
 * or late, and transaction, with the tab's defaults, cures and review resolutions between them; the
 * totals checked against the bureau's own settled totals (lib/statement.ts says how); a CSV of the
 * settlements made in this browser; and, per tab, the verify kit command that checks it on chain.
 * Everything is read from the indexer (`/v1/bureau/lines/:lineId`, `/v1/bureau/tabs/:tabId`).
 */
import { type ReactNode, useState } from 'react';
import type { LineRecord } from '../api/indexer.js';
import { CodeBlock, ErrorNotice, Facts, Label, Loading, Notice, TxLink } from '../components/ui.js';
import { verifyTabCommand, verifyTabTxsCommand } from '../guides/commands.js';
import { useAsync, useTitle } from '../hooks.js';
import { UserFacingError } from '../lib/errors.js';
import { accountExplorerUrl, formatCcd, formatDuration, formatUtc } from '../lib/format.js';
import { agentText, knownAgent } from '../lib/knownAgents.js';
import { U64_MAX } from '../lib/schemas.js';
import {
  lineComplete,
  lineTabIds,
  reconcile,
  type Settlement,
  settlementCounts,
  statementCsv,
  statementTotals,
  type TabEntry,
  type TabStatement,
  tabStatement,
} from '../lib/statement.js';
import { Link } from '../router.js';
import { type Services, useServices } from '../services.js';

/** Tab records read at once. */
const TAB_CONCURRENCY = 6;

type TabLoad = { readonly tabId: string } & ({ readonly status: 'ok'; readonly tab: TabStatement } | { readonly status: 'error'; readonly error: unknown });

interface Loaded {
  readonly line: LineRecord;
  readonly tabs: readonly TabLoad[];
}

function isLineId(text: string): boolean {
  return /^(0|[1-9][0-9]{0,19})$/.test(text) && BigInt(text) <= U64_MAX;
}

/** The tabs of a line, a few at a time; a tab that cannot be read is kept as its error. */
async function readTabs(indexer: Services['indexer'], lineId: string, ids: readonly string[], onTabs: (done: number, total: number) => void): Promise<TabLoad[]> {
  const tabs: TabLoad[] = [];
  let next = 0;
  let done = 0;
  onTabs(0, ids.length);
  const worker = async (): Promise<void> => {
    while (next < ids.length) {
      const i = next++;
      const tabId = ids[i] as string;
      try {
        const record = await indexer.tab(tabId);
        if (record.view.lineId !== lineId) throw new UserFacingError(`The indexer answered tab ${tabId} as a tab of line ${record.view.lineId}.`);
        tabs[i] = { tabId, status: 'ok', tab: tabStatement(record) };
      } catch (error) {
        tabs[i] = { tabId, status: 'error', error };
      }
      onTabs(++done, ids.length);
    }
  };
  await Promise.all(Array.from({ length: Math.min(TAB_CONCURRENCY, ids.length) }, worker));
  return tabs;
}

/** The line, then every tab it names. */
async function loadStatement(indexer: Services['indexer'], lineId: string, onTabs: (done: number, total: number) => void): Promise<Loaded> {
  const line = await indexer.line(lineId);
  return { line, tabs: await readTabs(indexer, line.view.lineId, lineTabIds(line), onTabs) };
}

export function StatementPage({ lineId }: { lineId: string }) {
  useTitle(`Statement of line ${lineId}`);
  const valid = isLineId(lineId);
  return (
    <>
      <h1>Statement of line {valid ? lineId : ''}</h1>
      <p className="lead">
        Every tab on this credit line and every settlement, as OpenTab’s indexer read them from tab_bureau, with each tab’s total checked
        against the bureau’s own settled total. Amounts are CCD on Concordium testnet.
      </p>
      {valid ? <Statement lineId={lineId} /> : <Notice tone="error" title="That is not a line id: a line id is a whole number." />}
    </>
  );
}

function Statement({ lineId }: { lineId: string }) {
  const { indexer } = useServices();
  const [progress, setProgress] = useState<{ readonly done: number; readonly total: number } | null>(null);
  // Tabs read again after a failed read (the indexer limits each client's requests a minute).
  const [again, setAgain] = useState<ReadonlyMap<string, TabLoad>>(new Map());
  const [rereading, setRereading] = useState(false);
  const loaded = useAsync(() => loadStatement(indexer, lineId, (done, total) => setProgress({ done, total })), [lineId, indexer]);
  if (loaded.status === 'loading') {
    return <Loading what={progress === null ? `line ${lineId} and its tabs` : `line ${lineId}’s tabs: ${progress.done} of ${progress.total}`} />;
  }
  if (loaded.status === 'error') return <ErrorNotice error={loaded.error} onRetry={loaded.reload} />;
  const { line } = loaded.data;
  const tabs = loaded.data.tabs.map((t) => again.get(t.tabId) ?? t);
  const read = tabs.flatMap((t) => (t.status === 'ok' ? [t.tab] : []));
  const failed = tabs.filter((t) => t.status === 'error').map((t) => t.tabId);
  const reread = async (): Promise<void> => {
    setRereading(true);
    const loads = await readTabs(indexer, line.view.lineId, failed, () => undefined);
    setAgain((prev) => new Map([...prev, ...loads.map((t) => [t.tabId, t] as const)]));
    setRereading(false);
  };
  return (
    <>
      <LineFacts line={line} />
      <Totals line={line} tabs={tabs} read={read}>
        {failed.length === 0 ? null : (
          <p>
            <button type="button" className="button button-secondary" disabled={rereading} onClick={() => void reread()}>
              {failed.length === 1 ? `Read tab ${failed[0]} again` : `Read the ${failed.length} tabs that could not be read again`}
            </button>
          </p>
        )}
      </Totals>
      {tabs.length === 0 ? <p className="muted">No tab has been opened on this line.</p> : null}
      {tabs.map((t) =>
        t.status === 'ok' ? (
          <TabSection key={t.tabId} tab={t.tab} />
        ) : (
          <section key={t.tabId} className="card" aria-labelledby={`tab-${t.tabId}-title`}>
            <h2 id={`tab-${t.tabId}-title`}>Tab {t.tabId}</h2>
            <ErrorNotice error={t.error} />
          </section>
        ),
      )}
    </>
  );
}

function Account({ address }: { address: string }) {
  return (
    <a className="mono wrap" href={accountExplorerUrl(address)} target="_blank" rel="noopener noreferrer">
      {address}
      <span className="visually-hidden"> (opens CCDExplorer in a new tab)</span>
    </a>
  );
}

function AgentName({ token }: { token: string }) {
  const known = knownAgent(token);
  return (
    <>
      {agentText(token)}
      {known?.ci === true ? (
        <>
          {' '}
          <Label kind="ci" />
        </>
      ) : null}
    </>
  );
}

function LineFacts({ line }: { line: LineRecord }) {
  const { now } = useServices();
  const v = line.view;
  const opened = line.events.find((e) => e.kind === 'LineOpened');
  const closed = line.events.find((e) => e.kind === 'LineClosed');
  const expired = Date.parse(v.validUntil) <= now();
  return (
    <section className="card" aria-labelledby="line-title">
      <h2 id="line-title">
        Line {v.lineId}
        {v.ci ? (
          <>
            {' '}
            <Label kind="ci" />
          </>
        ) : null}
      </h2>
      {v.ci ? <p className="muted small">Attested by the flagged CI attestor, so the dashboard’s line, tab and settlement figures leave it out.</p> : null}
      <Facts
        items={[
          ['Owner', <Account key="o" address={v.owner} />],
          ['Buyer agent', <AgentName key="b" token={v.buyerToken} />],
          [
            'Standing key',
            <Link key="s" to={`/standing/${encodeURIComponent(v.standingKey)}`} className="mono wrap">
              {v.standingKey}
            </Link>,
          ],
          ['Line limit', formatCcd(BigInt(v.lineLimit))],
          ['Most for one seller', formatCcd(BigInt(v.perSellerMax))],
          ['Open tab limits', formatCcd(BigInt(v.openTotal))],
          [
            'Status',
            closed === undefined ? (
              v.status
            ) : (
              <span key="st">
                {v.status} ({formatUtc(closed.at)}, <TxLink hash={closed.txHash} />)
              </span>
            ),
          ],
          [
            'Opened',
            opened === undefined ? (
              formatUtc(v.openedAt)
            ) : (
              <span key="op">
                {formatUtc(v.openedAt)}, <TxLink hash={opened.txHash} />
              </span>
            ),
          ],
          ['Expires', `${formatUtc(v.validUntil)}${expired ? ' (expired: no new tabs)' : ''}`],
        ]}
      />
    </section>
  );
}

function downloadCsv(name: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/csv;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  // Revoked once the browser has taken the download.
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

function Totals({ line, tabs, read, children }: { line: LineRecord; tabs: readonly TabLoad[]; read: readonly TabStatement[]; children?: ReactNode }) {
  const totals = statementTotals(read);
  const unread = tabs.filter((t) => t.status === 'error').map((t) => t.tabId);
  const check = reconcile({ lineComplete: lineComplete(line), tabs: read, unread });
  const mismatch = read.some((t) => t.listedTotal !== null && !t.matches);
  const settlements: Settlement[] = read.flatMap((t) => [...t.settlements]);
  const n = tabs.length;
  return (
    <section className="card" aria-labelledby="totals-title">
      <h2 id="totals-title">Totals</h2>
      <Facts
        items={[
          ['Tabs', String(n)],
          ['Settlements', settlementCounts(totals)],
          ['Settled to sellers', totals.listed === null ? 'unknown: a settlement does not say its amount' : formatCcd(totals.listed)],
          ['The bureau’s settled totals', formatCcd(totals.bureau)],
          ['Defaults reported', String(totals.defaults)],
        ]}
      />
      {n === 0 ? null : check.ok ? (
        <p className="status-ok" data-testid="reconciliation">
          ✓ Totals match the bureau’s settled totals: {totals.settlements} settlement{totals.settlements === 1 ? '' : 's'} listed,{' '}
          {formatCcd(totals.bureau)} in all, the sum of the settled totals tab_bureau reports for {n === 1 ? 'the line’s tab' : `the line’s ${n} tabs`}.
        </p>
      ) : (
        <div className={mismatch ? 'status-bad' : 'status-warn'} data-testid="reconciliation">
          <p>{mismatch ? '✗ Totals do not match the bureau’s settled totals:' : '! Totals not checked against the bureau’s settled totals:'}</p>
          <ul>
            {check.problems.map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
        </div>
      )}
      {children}
      <button
        type="button"
        className="button button-secondary"
        disabled={settlements.length === 0}
        onClick={() => downloadCsv(`opentab-line-${line.view.lineId}-statement.csv`, statementCsv(settlements))}
      >
        Download CSV
      </button>
      <p className="muted small">
        One row per settlement: line, tab, seller agent, cycle, amount in CCD, on time, transaction hash, block time (UTC), whether the
        seller acknowledged the close, and the calls its close voucher proved. Made in this browser from what this page shows.
      </p>
    </section>
  );
}

function entryCells(entry: TabEntry): { when: string; what: string; cycle: string; amount: string; onTime: string; tx: string } {
  if (entry.kind === 'settled') {
    const s = entry.settlement;
    return {
      when: s.at,
      what: s.calls === null ? 'Settled' : `Settled (${s.calls} call${s.calls === '1' ? '' : 's'})`,
      cycle: s.cycle,
      amount: s.amount === null ? 'not given' : formatCcd(s.amount),
      onTime: `${s.onTime ? 'on time' : 'late'}${s.acked ? '' : ', not acknowledged by the seller'}`,
      tx: s.txHash,
    };
  }
  const e = entry.event;
  const vouchers = e.data['vouchers'];
  const what = {
    defaultReported: `Default reported${vouchers === undefined || vouchers === null ? '' : ` (${vouchers} vouchers)`}`,
    cured: 'Default cured by the settlement above',
    resolved: 'Default resolved without payment after a human review (resolveDefault)',
    closed: 'Closed',
  }[entry.kind];
  return { when: e.at, what, cycle: entry.kind === 'defaultReported' ? (e.data['cycle'] ?? '') : '', amount: '', onTime: '', tx: e.txHash };
}

function TabSection({ tab }: { tab: TabStatement }) {
  const { config } = useServices();
  const v = tab.view;
  const id = `tab-${v.tabId}-title`;
  return (
    <section className="card" aria-labelledby={id}>
      <h2 id={id}>
        Tab {v.tabId} with {agentText(v.sellerToken)}
      </h2>
      <Facts
        items={[
          ['Seller', <AgentName key="s" token={v.sellerToken} />],
          ['Tab limit', formatCcd(BigInt(v.limit))],
          ['Cycle length', formatDuration(BigInt(v.cycleMs))],
          ['Status', v.status],
          [
            'Opened',
            tab.openTx === null ? (
              formatUtc(v.openedAt)
            ) : (
              <span key="o">
                {formatUtc(v.openedAt)}, <TxLink hash={tab.openTx} />
              </span>
            ),
          ],
          ['The bureau’s settled total', formatCcd(tab.bureauTotal)],
        ]}
      />
      {tab.entries.length === 0 ? (
        <p className="muted">No settlement yet.</p>
      ) : (
        <div className="table-scroll">
          <table className="table table-wide">
            <caption>Settlements and events of tab {v.tabId}, oldest first</caption>
            <thead>
              <tr>
                <th scope="col">When</th>
                <th scope="col">Event</th>
                <th scope="col">Cycle</th>
                <th scope="col" className="num">
                  Amount
                </th>
                <th scope="col">On time</th>
                <th scope="col">Transaction</th>
              </tr>
            </thead>
            <tbody>
              {tab.entries.map((entry) => {
                const c = entryCells(entry);
                return (
                  <tr key={`${c.tx}-${entry.kind}`}>
                    <td>{formatUtc(c.when)}</td>
                    <td>{c.what}</td>
                    <td>{c.cycle}</td>
                    <td className="num">{c.amount}</td>
                    <td>{c.onTime}</td>
                    <td>
                      <TxLink hash={c.tx} />
                    </td>
                  </tr>
                );
              })}
            </tbody>
            <tfoot>
              <tr>
                <th scope="row" colSpan={3}>
                  Settled on this tab
                </th>
                <td className="num">{tab.listedTotal === null ? 'unknown' : formatCcd(tab.listedTotal)}</td>
                <td colSpan={2} />
              </tr>
            </tfoot>
          </table>
        </div>
      )}
      <p className={tab.matches ? 'status-ok' : 'status-bad'} data-testid={`tab-check-${v.tabId}`}>
        {tab.matches
          ? `✓ The settlements listed add up to the bureau’s settled total for this tab, ${formatCcd(tab.bureauTotal)}.`
          : tab.listedTotal === null
            ? '✗ A settlement does not say its amount, so this tab’s total cannot be checked.'
            : `✗ The settlements listed add up to ${formatCcd(tab.listedTotal)}; the bureau’s settled total for this tab is ${formatCcd(tab.bureauTotal)}.`}
      </p>
      {tab.complete ? null : (
        <p className="status-warn">! The indexer returned only this tab’s latest events; older ones are not listed.</p>
      )}
      <h3>Check it yourself</h3>
      <p className="small">
        The verify kit checks the tab’s agreement and each settlement on chain, from public chain data; the indexer only finds the
        transactions.
      </p>
      <CodeBlock label={`Command to check tab ${v.tabId}`}>{verifyTabCommand(config.indexerUrl, v.tabId)}</CodeBlock>
      {tab.openTx === null ? null : (
        <details>
          <summary>The same check of exactly the transactions listed here, without the indexer</summary>
          <CodeBlock label={`Command to check tab ${v.tabId} without the indexer`}>
            {verifyTabTxsCommand(
              v.tabId,
              tab.openTx,
              tab.settlements.map((s) => s.txHash),
            )}
          </CodeBlock>
        </details>
      )}
    </section>
  );
}
