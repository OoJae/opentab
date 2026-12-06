/**
 * `/close/:lineId`: "Freeze this agent". The owner of a line closes it in Browser Wallet with one
 * sponsored `closeLine`, the page keyd's spend alerts and `opentab watch` link.
 *
 * The page reads the line and its open tabs from the indexer and says what closing does before any
 * prompt. The connected account must be the line's owner (the contract refuses anyone else, and so
 * does the facilitator's build). The transaction is built by the facilitator, checked byte for byte
 * (lib/sponsored.ts), signed in the wallet, then followed until the indexer records `LineClosed`.
 * A line that is not Active shows its status and no button.
 */
import { contractAddress } from '@opentab/codec';
import { useMemo, useState } from 'react';
import type { LineRecord, TabRecord } from '../api/indexer.js';
import { ConnectWallet } from '../components/ConnectWallet.js';
import { TxConfirmation } from '../components/TxConfirmation.js';
import { ErrorNotice, Facts, Loading, Notice, Progress, TxLink } from '../components/ui.js';
import { useAsync, useTitle } from '../hooks.js';
import { closeLine } from '../lib/closeLine.js';
import { UserFacingError } from '../lib/errors.js';
import { accountExplorerUrl, formatCcd, formatUtc, shortHex } from '../lib/format.js';
import { U64_MAX } from '../lib/schemas.js';
import type { SponsoredSummary } from '../lib/sponsored.js';
import { useServices } from '../services.js';
import { useOwnerWallet } from '../wallet/useOwnerWallet.js';

/** Open tabs read for the page at most (a line holds few; the contract caps them). */
const MAX_TABS_READ = 32;

function parseLineId(text: string): bigint | null {
  if (!/^(0|[1-9][0-9]{0,19})$/.test(text)) return null;
  const id = BigInt(text);
  return id <= U64_MAX ? id : null;
}

interface Loaded {
  readonly line: LineRecord;
  /** The open tabs the indexer could read, in the line's order; `null` for one it could not. */
  readonly tabs: readonly { readonly tabId: string; readonly record: TabRecord | null }[];
}

export function ClosePage({ lineId }: { lineId: string }) {
  const services = useServices();
  const id = parseLineId(lineId);
  // Text from the URL reaches the heading only as a parsed line id.
  useTitle(id === null ? 'Close a line' : `Close line #${id}`);
  const loaded = useAsync(async (): Promise<Loaded> => {
    if (id === null) throw new UserFacingError('This is not a line id.');
    const line = await services.indexer.line(id.toString());
    const tabs = await Promise.all(
      line.view.openTabs.slice(0, MAX_TABS_READ).map(async (tabId) => ({ tabId, record: await services.indexer.tab(tabId).catch(() => null) })),
    );
    return { line, tabs };
  }, [lineId]);

  return (
    <>
      <h1>{id === null ? 'Freeze this agent' : `Freeze this agent: close line #${id}`}</h1>
      <p className="lead">
        Closing the credit line stops the agent spending on it at once. Only the line’s owner can close it, with one transaction signed in
        Concordium Browser Wallet; the sponsor pays the fee.
      </p>
      {id === null ? (
        <ErrorNotice error={new UserFacingError('This link does not name a valid line id.')} />
      ) : loaded.status === 'loading' ? (
        <Loading what="the line and its open tabs" />
      ) : loaded.status === 'error' ? (
        <ErrorNotice error={loaded.error} onRetry={loaded.reload} />
      ) : (
        <CloseLine lineId={id} data={loaded.data} />
      )}
    </>
  );
}

function CloseLine({ lineId, data }: { lineId: bigint; data: Loaded }) {
  const services = useServices();
  const { wallet, facilitator } = services;
  const view = data.line.view;
  const owner = useOwnerWallet(wallet, view.owner, `owns line #${lineId}`);
  const [closing, setClosing] = useState<
    | { readonly status: 'idle' }
    | { readonly status: 'running'; readonly stage: 'build' | 'wallet' }
    | { readonly status: 'done'; readonly txHash: string; readonly summary: SponsoredSummary }
    | { readonly status: 'error'; readonly error: unknown }
  >({ status: 'idle' });
  const bureau = useMemo(() => contractAddress(BigInt(services.config.bureauIndex), 0n), [services.config.bureauIndex]);
  const active = view.status === 'Active';
  const unread = view.openTabs.length - data.tabs.length;

  const close = async (): Promise<void> => {
    if (owner.state.status !== 'done' || !active) return;
    setClosing({ status: 'running', stage: 'build' });
    try {
      const r = await closeLine(
        { facilitator, wallet },
        { lineId, bureau, sender: owner.state.account, nowMs: services.now(), onBuilt: () => setClosing({ status: 'running', stage: 'wallet' }) },
      );
      setClosing({ status: 'done', txHash: r.txHash, summary: r.summary });
    } catch (error) {
      setClosing({ status: 'error', error });
    }
  };

  return (
    <>
      <section aria-labelledby="line-title" className="card">
        <h2 id="line-title">The line</h2>
        <Facts
          items={[
            ['Line', <span key="l">#{view.lineId}</span>],
            ['Agent', <span key="a">#{view.buyerToken}</span>],
            [
              'Owner',
              <a key="o" className="mono" href={accountExplorerUrl(view.owner)} target="_blank" rel="noopener noreferrer">
                {view.owner}
              </a>,
            ],
            ['Status', <strong key="s" data-testid="line-status">{view.status}</strong>],
            ['Line limit', formatCcd(BigInt(view.lineLimit))],
            ['Reserved by open tabs', formatCcd(BigInt(view.openTotal))],
            ['Valid until', formatUtc(view.validUntil)],
          ]}
        />
        <h3>Open tabs</h3>
        {view.openTabs.length === 0 ? (
          <p className="muted">No open tabs.</p>
        ) : (
          <div className="table-scroll">
            <table className="table" data-testid="open-tabs">
              <thead>
                <tr>
                  <th scope="col">Tab</th>
                  <th scope="col">Seller</th>
                  <th scope="col">Status</th>
                  <th scope="col" className="num">
                    Settled so far
                  </th>
                  <th scope="col" className="num">
                    May still owe, at most
                  </th>
                </tr>
              </thead>
              <tbody>
                {data.tabs.map(({ tabId, record }) =>
                  record === null ? (
                    <tr key={tabId}>
                      <th scope="row">#{tabId}</th>
                      <td colSpan={4} className="muted">
                        The indexer could not read this tab.
                      </td>
                    </tr>
                  ) : (
                    <tr key={tabId}>
                      <th scope="row">#{tabId}</th>
                      <td>agent #{record.view.sellerToken}</td>
                      <td>
                        {record.view.status}
                        {record.view.status === 'Defaulted' ? `, ${formatCcd(BigInt(record.view.reportedTotal))} reported` : ''}
                        {record.view.closeRequestedAt === null ? '' : ', closing'}
                      </td>
                      <td className="num">{formatCcd(BigInt(record.view.settledTotal))}</td>
                      <td className="num">
                        {formatCcd(BigInt(record.view.limit))}
                      </td>
                    </tr>
                  ),
                )}
              </tbody>
            </table>
          </div>
        )}
        {unread > 0 ? <p className="muted">And {unread} more open tabs.</p> : null}
        <p className="muted small">
          What a tab owes beyond its last settlement is in the seller’s receipts, not on chain yet: the chain bounds it by the tab’s limit.
        </p>
      </section>

      <section aria-labelledby="what-title" className="card">
        <h2 id="what-title">What closing does</h2>
        <ul data-testid="close-effects">
          <li>
            Spending on this line stops at once: from the block that closes it, the bureau refuses every new call on the line’s open tabs (each
            now has a close request) and any new tab on the line.
          </li>
          <li>
            Sellers refuse new calls on this line within a block: a seller’s gate drops what it knew of the line when it sees LineClosed, and
            the bureau then refuses the call. On testnet the first call after a close was refused about a second after its block was final.
          </li>
          <li>Open tabs still settle what was already used; closing the line does not cancel that debt.</li>
          <li>The line cannot be reopened. To let the agent spend again, its owner approves a new line, with a new consent.</li>
          <li>The agent itself, its keys and its registry entry are not changed.</li>
        </ul>
      </section>

      <section aria-labelledby="close-title" className="card">
        <h2 id="close-title">Close the line</h2>
        {!active ? (
          <Notice tone="info" title={`This line is ${view.status}.`}>
            <p>Spending on it has already stopped; there is nothing to close.</p>
          </Notice>
        ) : (
          <>
            <ConnectWallet state={owner.state} onConnect={() => void owner.connect()} disabled={closing.status === 'running' || closing.status === 'done'} />
            <p className="muted" data-testid="owner-hint">
              Connect <span className="mono">{shortHex(view.owner, 6)}</span>, the line’s owner: the bureau accepts closeLine only from it.
            </p>
            <button
              type="button"
              className="button button-primary"
              disabled={owner.state.status !== 'done' || closing.status === 'running' || closing.status === 'done'}
              onClick={() => void close()}
            >
              Close line #{lineId.toString()} in Browser Wallet
            </button>
            <p className="muted">
              Browser Wallet shows the transaction before you approve it. The sponsor pays the fee; no CCD leaves your account.
            </p>
            {closing.status === 'running' ? (
              <Progress>{closing.stage === 'build' ? 'Preparing the sponsored transaction…' : 'Approve the transaction in Browser Wallet…'}</Progress>
            ) : null}
            {closing.status === 'error' ? <ErrorNotice error={closing.error} onRetry={() => void close()} /> : null}
            {closing.status === 'done' ? (
              <>
                <Notice tone="success" title="Transaction sent.">
                  <p>
                    Transaction <TxLink hash={closing.txHash} full />, sponsored by <span className="mono">{shortHex(closing.summary.sponsor)}</span>.
                  </p>
                </Notice>
                <TxConfirmation
                  hash={closing.txHash}
                  expectKind="LineClosed"
                  describe={(d) => `Line #${d['lineId'] ?? lineId.toString()} is closed. Spending on it has stopped; its open tabs still settle what was used.`}
                />
              </>
            ) : null}
          </>
        )}
      </section>
    </>
  );
}
