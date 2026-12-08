/**
 * "Watch it live" on /verify: a visitor starts a live run of Scout's (agents/scout src/liveRun.ts)
 * and watches it call by call. Before the run, the page reads from the indexer the tab Scout names
 * (its seller key, pinned at openTab) and the tab's line (its buyer wallet, the account that sends
 * the tab's openTab and settleTab), and reads that wallet's next nonce from the node. Each call's
 * receipt is checked here as it arrives (lib/liveRun.ts: @opentab/codec, the seller's ed25519
 * signature under the tab's seller key). After the summary the nonce is read again: only when it is
 * unchanged does the page say "N paid calls, 0 chain transactions". It then links the tab's latest
 * settleTab, the one transaction per cycle that moves the money.
 *
 * Shown only when the deployment names Scout (`config.scoutUrl`).
 */
import { TESTNET_GENESIS_HEX } from '@opentab/codec';
import { useEffect, useRef, useState } from 'react';
import type { LineRecord, TabRecord } from '../api/indexer.js';
import { type LiveCall, LiveRunError, type LiveStart, type LiveSummary } from '../api/liveRun.js';
import { describeError } from '../lib/errors.js';
import { formatCcd, formatUtc, shortHex } from '../lib/format.js';
import { checkLiveReceipt, latestSettlement, nonceVerdict, type ReceiptCheck } from '../lib/liveRun.js';
import { useServices } from '../services.js';
import { Facts, Notice, Progress, TxLink } from './ui.js';

interface CallRow {
  readonly call: LiveCall;
  readonly check: ReceiptCheck | null;
}

interface RunView {
  readonly tab: TabRecord;
  readonly line: LineRecord;
  readonly start: LiveStart | null;
  readonly calls: readonly CallRow[];
  readonly summary: LiveSummary | null;
  readonly nonceBefore: bigint | null;
  readonly nonceAfter: bigint | null;
  /** Why a nonce could not be read, when it could not. */
  readonly nonceProblem: string | null;
  /** The tab's latest settleTab after the run; null: none yet; undefined: not read (yet). */
  readonly settlement?: { readonly txHash: string; readonly at: string } | null;
}

type Phase =
  | { readonly kind: 'idle' }
  | { readonly kind: 'preparing' }
  | { readonly kind: 'running' }
  | { readonly kind: 'done' }
  | { readonly kind: 'refused'; readonly error: LiveRunError }
  | { readonly kind: 'failed'; readonly title: string; readonly detail: string | null };

/** "about 3 minutes", "about 40 seconds", "about 5 hours". */
export function aboutWait(seconds: number): string {
  if (seconds < 90) return `about ${Math.max(1, Math.round(seconds))} seconds`;
  if (seconds < 90 * 60) return `about ${Math.round(seconds / 60)} minutes`;
  return `about ${Math.round(seconds / 3600)} hours`;
}

/** A refusal in plain words. */
export function refusalText(e: LiveRunError): string {
  const wait = e.retryAfterSeconds === null ? '' : ` Try again in ${aboutWait(e.retryAfterSeconds)}.`;
  switch (e.code) {
    case 'too_soon':
      return `A live run started a moment ago, and Scout makes at most one every few minutes.${wait}`;
    case 'daily_cap':
      return `Scout has made all of today’s live runs (the count starts again at midnight UTC).${wait}`;
    case 'busy':
      return `Scout is busy right now (${e.message}).${wait}`;
    case 'settling':
      return `Scout is settling a tab right now. A live run waits for it, so that the wallet nonce below shows the run alone.${wait}`;
    case 'low_headroom':
      return 'Scout’s tab with Meter has too little credit left this cycle to also keep room for its scheduled report, so live runs pause until the tab settles.';
    case 'no_tab':
    case 'tab_defaulted':
      return 'Scout holds no tab with Meter that takes calls right now, so there is nothing to watch.';
    case 'live_run_off':
      return 'Live runs are switched off on this deployment right now.';
    case 'not_ready':
      return `Scout is still starting up.${wait}`;
    case 'network_error':
    case 'timeout':
      return 'Scout could not be reached. Try again in a moment.';
    default:
      return `Scout did not start a run (${e.code}).${wait}`;
  }
}

/** The calls whose receipt verified and that charged something. */
function paidCalls(calls: readonly CallRow[]): number {
  return calls.filter((r) => r.call.ok && r.check?.status === 'valid' && BigInt(r.call.chargedMicroCcd) > 0n).length;
}

export function WatchLive() {
  const services = useServices();
  const live = services.liveRun;
  const [phase, setPhase] = useState<Phase>({ kind: 'idle' });
  const [view, setView] = useState<RunView | null>(null);
  const stop = useRef<AbortController | null>(null);

  useEffect(
    () => () => {
      stop.current?.abort();
    },
    [],
  );

  if (live === null) return null;
  const busy = phase.kind === 'preparing' || phase.kind === 'running';

  const watch = async (): Promise<void> => {
    stop.current?.abort();
    const controller = new AbortController();
    stop.current = controller;
    const alive = (): boolean => !controller.signal.aborted;
    setPhase({ kind: 'preparing' });
    setView(null);
    try {
      const latest = await live.latest();
      if (latest.tab === null) throw new LiveRunError(409, 'no_tab', 'no tab');
      const tab = await services.indexer.tab(latest.tab.tabId);
      const line = await services.indexer.line(tab.view.lineId);
      const wallet = line.view.buyerWallet;
      const readNonce = async (): Promise<{ readonly nonce: bigint | null; readonly problem: string | null }> => {
        if (wallet === null) return { nonce: null, problem: `line ${line.view.lineId} names no buyer wallet` };
        try {
          if ((await services.registry.genesis()) !== TESTNET_GENESIS_HEX) return { nonce: null, problem: `the node at ${services.config.nodeUrl} is not on Concordium testnet` };
          return { nonce: await services.registry.nextAccountNonce(wallet), problem: null };
        } catch {
          return { nonce: null, problem: `the node at ${services.config.nodeUrl} could not be read` };
        }
      };
      const before = await readNonce();
      if (!alive()) return;
      setView({ tab, line, start: null, calls: [], summary: null, nonceBefore: before.nonce, nonceAfter: null, nonceProblem: before.problem });
      setPhase({ kind: 'running' });

      const started = await live.start();
      if (started.tabId !== tab.view.tabId) throw new LiveRunError(409, 'tab_changed', `Scout started the run on tab ${started.tabId}, not tab ${tab.view.tabId}`);
      const expected = { tabId: tab.view.tabId, sellerKey: tab.view.sellerKey };
      await live.events(
        started.id,
        (event) => {
          if (!alive()) return;
          if (event.type === 'start') setView((v) => (v === null ? v : { ...v, start: event.data }));
          else if (event.type === 'call') {
            const check = event.data.ok ? checkLiveReceipt(event.data, expected) : null;
            setView((v) => (v === null ? v : { ...v, calls: [...v.calls, { call: event.data, check }] }));
          } else setView((v) => (v === null ? v : { ...v, summary: event.data }));
        },
        controller.signal,
      );
      const after = before.nonce === null ? before : await readNonce();
      let settlement: RunView['settlement'];
      try {
        settlement = latestSettlement(await services.indexer.tab(tab.view.tabId));
      } catch {
        settlement = undefined;
      }
      if (!alive()) return;
      setView((v) => (v === null ? v : { ...v, nonceAfter: after.nonce, nonceProblem: v.nonceProblem ?? after.problem, ...(settlement === undefined ? {} : { settlement }) }));
      setPhase({ kind: 'done' });
    } catch (e) {
      if (!alive()) return;
      if (e instanceof LiveRunError && (e.status === 409 || e.status === 429 || e.status === 503 || e.status === 0)) setPhase({ kind: 'refused', error: e });
      else if (e instanceof LiveRunError) setPhase({ kind: 'failed', title: 'The live run could not be followed to its end.', detail: `${e.code} · ${e.message}` });
      else {
        const d = describeError(e);
        setPhase({ kind: 'failed', title: d.title, detail: d.detail });
      }
    }
  };

  const verdict = view === null || view.summary === null || phase.kind !== 'done' ? null : nonceVerdict(view.nonceBefore, view.nonceAfter);
  const paid = view === null ? 0 : paidCalls(view.calls);
  const unverified = view === null ? [] : view.calls.filter((r) => r.call.ok && r.check?.status !== 'valid');

  return (
    <section className="card" aria-labelledby="watch-live-heading" data-testid="watch-live">
      <h2 id="watch-live-heading">Watch it live</h2>
      <p className="actions">
        <button type="button" className="button button-primary" disabled={busy} onClick={() => void watch()}>
          {busy ? 'Running…' : 'Watch it live'}
        </button>
      </p>
      <p>
        Press the button and Scout, OpenTab’s buyer agent, pays Meter for about 20 calls on the tab it already holds, while you watch. Scout
        pays each call with a voucher its session key signs off chain, and Meter answers each with a receipt it signs. This browser checks
        every receipt’s signature against the seller key the tab pinned on chain, and reads Scout’s wallet nonce from a Concordium node
        before and after the run: paid calls send no transaction, so it should not move. The money moves later, in one settleTab per cycle.
      </p>
      {phase.kind === 'preparing' ? <Progress>Reading Scout’s tab and its wallet nonce…</Progress> : null}
      {phase.kind === 'running' ? (
        <Progress>
          {view?.start === null || view?.start === undefined ? 'Starting the run…' : `Scout is paying: ${view.calls.length} of ${view.start.calls} calls answered…`}
        </Progress>
      ) : null}
      {phase.kind === 'refused' ? (
        <Notice tone="info" title="No live run this time.">
          <p data-testid="live-refusal">{refusalText(phase.error)}</p>
        </Notice>
      ) : null}
      {phase.kind === 'failed' ? (
        <Notice tone="error" title={phase.title}>
          {phase.detail === null ? null : <p className="muted small">{phase.detail}</p>}
        </Notice>
      ) : null}

      {view === null ? null : (
        <>
          <Facts
            items={[
              ['Tab', `${view.tab.view.tabId}: line ${view.line.view.lineId} (buyer agent #${view.line.view.buyerToken}) with seller agent #${view.tab.view.sellerToken}`],
              ['Seller key the receipts must verify under', <code className="mono wrap" key="k">{view.tab.view.sellerKey}</code>],
              ['Scout’s wallet (the line’s buyer wallet)', view.line.view.buyerWallet === null ? 'none' : <code className="mono wrap" key="w">{view.line.view.buyerWallet}</code>],
              ['Next nonce before the run', view.nonceBefore === null ? 'not read' : view.nonceBefore.toString()],
              ['Next nonce after the run', view.nonceAfter === null ? (phase.kind === 'done' ? 'not read' : 'after the run') : view.nonceAfter.toString()],
            ]}
          />
          {verdict === 'unchanged' && paid > 0 && unverified.length === 0 && phase.kind === 'done' ? (
            <p className="live-stamp" aria-hidden="true">
              <span className="settled-stamp stamp-in">0 transactions · {paid} calls</span>
            </p>
          ) : null}
          {verdict === 'unchanged' && paid > 0 ? (
            <p className="status-ok" data-testid="live-verdict">
              ✓ {paid} paid calls, 0 chain transactions. The wallet’s next nonce is {view.nonceBefore?.toString()} before and after the run.
            </p>
          ) : null}
          {verdict === 'moved' ? (
            <p className="status-warn" data-testid="live-verdict">
              ! The wallet’s next nonce moved from {view.nonceBefore?.toString()} to {view.nonceAfter?.toString()} during the run: a transaction
              was sent from it meanwhile (a settlement or a report anchor), so this run does not show zero transactions. Watch another run later.
            </p>
          ) : null}
          {verdict === 'unknown' ? (
            <p className="status-warn" data-testid="live-verdict">
              ! The wallet’s nonce could not be read ({view.nonceProblem ?? 'unknown'}), so this page makes no claim about chain transactions.
            </p>
          ) : null}
          {unverified.length > 0 ? (
            <p className="status-bad">
              ✗ {unverified.length} receipt{unverified.length === 1 ? '' : 's'} did not check out in this browser; see the rows marked ✗.
            </p>
          ) : null}
          {view.summary === null ? null : (
            <p className="small">
              Run {view.summary.runId}: {view.summary.receipted} receipted and {view.summary.failed} failed of {view.summary.calls} calls,{' '}
              {formatCcd(BigInt(view.summary.chargedMicroCcd))} charged in {(view.summary.durationMs / 1000).toFixed(1)} s
              {view.summary.outcome === 'stopped' ? '; Scout stopped after repeated failures' : ''}.
            </p>
          )}
          {view.calls.length === 0 ? null : (
            <div className="table-scroll">
              <table className="table table-wide" data-testid="live-calls">
                <caption>
                  Each paid call as it arrived{view.start === null ? '' : ` (${view.start.request}, at most ${formatCcd(BigInt(view.start.maxPricePerCallMicroCcd))} a call)`}
                </caption>
                <thead>
                  <tr>
                    <th scope="col">Call</th>
                    <th scope="col">Lane</th>
                    <th scope="col">Seq</th>
                    <th scope="col">Charged</th>
                    <th scope="col">Receipt hash</th>
                    <th scope="col">Seller signature</th>
                  </tr>
                </thead>
                <tbody>
                  {view.calls.map(({ call, check }) => (
                    <CallRowView key={call.n} call={call} check={check} />
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {view.settlement === undefined ? null : view.settlement === null ? (
            <p className="small" data-testid="live-settlement">
              Tab {view.tab.view.tabId} has no settleTab yet; its calls, these included, are settled once per cycle.
            </p>
          ) : (
            <p className="small" data-testid="live-settlement">
              The tab’s latest settleTab: <TxLink hash={view.settlement.txHash} /> ({formatUtc(view.settlement.at)}). These calls are settled with the
              rest of their cycle, in one settleTab after it ends.
            </p>
          )}
        </>
      )}
    </section>
  );
}

function CallRowView({ call, check }: CallRow) {
  if (!call.ok) {
    return (
      <tr className="print-in">
        <td>{call.n}</td>
        <td colSpan={4} className="muted">
          no receipt ({call.status === null ? call.error : `HTTP ${call.status}, ${call.error}`})
        </td>
        <td className="muted">–</td>
      </tr>
    );
  }
  const ok = check?.status === 'valid';
  return (
    <tr className="print-in">
      <td>{call.n}</td>
      <td>{call.lane}</td>
      <td>{call.seq}</td>
      <td>{formatCcd(BigInt(call.chargedMicroCcd))}</td>
      <td className="mono" title={call.receiptHash}>
        {shortHex(call.receiptHash)}
      </td>
      <td className={ok ? 'status-ok' : 'status-bad'} title={check?.reason}>
        {ok ? '✓ verifies' : `✗ ${check?.reason ?? 'not checked'}`}
      </td>
    </tr>
  );
}
