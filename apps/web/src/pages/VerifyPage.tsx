/**
 * `/verify`: "verify this demo". Every transaction of the published evidence bundle with its
 * CCDExplorer link, matched against the events and values the indexer decoded; every receipt log
 * checked under the CLI's receipt rules, with its keys matched against the tab and line the indexer
 * reports; and every signed message re-verified in this browser with @opentab/codec. A bundle file
 * can also be loaded from disk. Above the bundle: the module tab_bureau runs, compared with the
 * verifiable build, and every module change the indexer has seen.
 */
import { type ChangeEvent, type ReactNode, useEffect, useMemo, useState } from 'react';
import type { BureauModule, LineRecord, TabRecord, TxDetail } from '../api/indexer.js';
import { ErrorNotice, Facts, Hex, Loading, Notice, TxLink } from '../components/ui.js';
import { useAsync, useTitle } from '../hooks.js';
import {
  BundleError,
  type BundleTransaction,
  checkLogKeys,
  checkTransaction,
  type EvidenceBundle,
  MAX_BUNDLE_CHARS,
  parseBundle,
  type ReceiptLogView,
  verifySignature,
} from '../lib/bundle.js';
import { formatCcd, formatUtc, shortHex } from '../lib/format.js';
import { ApiError } from '../lib/http.js';
import { VERIFIABLE_BUILD } from '../lib/verifiableBuild.js';
import { useServices } from '../services.js';

/** Indexer lookups run at most this many at a time. */
const LOOKUP_CONCURRENCY = 4;

type Lookup = { readonly status: 'loading' } | { readonly status: 'found'; readonly tx: TxDetail } | { readonly status: 'missing' } | { readonly status: 'error'; readonly error: unknown };

function useTxLookups(hashes: readonly string[]): ReadonlyMap<string, Lookup> {
  const { indexer } = useServices();
  const [results, setResults] = useState<ReadonlyMap<string, Lookup>>(new Map());
  const key = hashes.join(',');
  useEffect(() => {
    let alive = true;
    const unique = [...new Set(hashes)];
    setResults(new Map(unique.map((h) => [h, { status: 'loading' } as const])));
    let next = 0;
    const worker = async (): Promise<void> => {
      while (alive && next < unique.length) {
        const hash = unique[next++] as string;
        let result: Lookup;
        try {
          result = { status: 'found', tx: await indexer.tx(hash) };
        } catch (error) {
          result = error instanceof ApiError && error.status === 404 ? { status: 'missing' } : { status: 'error', error };
        }
        if (alive) setResults((prev) => new Map(prev).set(hash, result));
      }
    };
    void Promise.all(Array.from({ length: Math.min(LOOKUP_CONCURRENCY, unique.length) }, worker));
    return () => {
      alive = false;
    };
    // The joined hashes identify the list.
  }, [key, indexer]);
  return results;
}

type KeyLookup =
  | { readonly status: 'loading' }
  | { readonly status: 'found'; readonly tab: TabRecord; readonly line: LineRecord }
  | { readonly status: 'missing' }
  | { readonly status: 'error' };

/** The indexer's tab and line records of each receipt log's tab, to match the log's keys. */
function useKeyLookups(tabIds: readonly string[]): ReadonlyMap<string, KeyLookup> {
  const { indexer } = useServices();
  const [results, setResults] = useState<ReadonlyMap<string, KeyLookup>>(new Map());
  const key = tabIds.join(',');
  useEffect(() => {
    let alive = true;
    const unique = [...new Set(tabIds)];
    setResults(new Map(unique.map((t) => [t, { status: 'loading' } as const])));
    let next = 0;
    const worker = async (): Promise<void> => {
      while (alive && next < unique.length) {
        const tabId = unique[next++] as string;
        let result: KeyLookup;
        try {
          const tab = await indexer.tab(tabId);
          result = { status: 'found', tab, line: await indexer.line(tab.view.lineId) };
        } catch (error) {
          result = error instanceof ApiError && error.status === 404 ? { status: 'missing' } : { status: 'error' };
        }
        if (alive) setResults((prev) => new Map(prev).set(tabId, result));
      }
    };
    void Promise.all(Array.from({ length: Math.min(LOOKUP_CONCURRENCY, unique.length) }, worker));
    return () => {
      alive = false;
    };
    // The joined tab ids identify the list.
  }, [key, indexer]);
  return results;
}

type LogVerdict = { readonly kind: 'ok' | 'bad' | 'pending' | 'unchecked'; readonly text: string };

/** What the page says about one receipt log: its rule problems, then its keys against the indexer. */
function logVerdict(log: ReceiptLogView, keys: KeyLookup | undefined): LogVerdict {
  const keyProblems = keys?.status === 'found' ? checkLogKeys(log, keys.tab, keys.line) : [];
  const problems = [...log.problems, ...keyProblems];
  if (problems.length > 0) {
    const shown = problems.slice(0, 5);
    return { kind: 'bad', text: `✗ ${shown.join('; ')}${problems.length > shown.length ? `; and ${problems.length - shown.length} more` : ''}` };
  }
  if (keys === undefined || keys.status === 'loading') return { kind: 'pending', text: 'checking the keys…' };
  if (keys.status !== 'found') {
    return {
      kind: 'unchecked',
      text: `! ${log.calls} calls follow the voucher and receipt rules; the keys are not checked (${keys.status === 'missing' ? `the indexer does not know tab ${log.tabId}` : 'indexer unavailable'})`,
    };
  }
  return { kind: 'ok', text: `✓ ${log.calls} calls follow the voucher and receipt rules; both keys match tab ${log.tabId} and line ${keys.tab.view.lineId}` };
}

const VERDICT_CLASS: Readonly<Record<LogVerdict['kind'], string>> = { ok: 'status-ok', bad: 'status-bad', pending: 'muted', unchecked: 'status-warn' };

function TxRow({ item, lookup }: { item: BundleTransaction; lookup: Lookup | undefined }) {
  let status: ReactNode;
  if (lookup === undefined || lookup.status === 'loading') status = <span className="muted">checking…</span>;
  else if (lookup.status === 'missing') status = <span className="status-bad">✗ not found by the indexer</span>;
  else if (lookup.status === 'error') status = <span className="status-warn">! indexer unavailable</span>;
  else {
    const check = checkTransaction(item, lookup.tx);
    status = check.matched ? (
      <span className="status-ok">
        ✓ on chain{item.expectEvents.length > 0 ? ', expected events present' : ''}
        {item.expect !== null ? ', expected values match' : ''}
      </span>
    ) : (
      <span className="status-bad">✗ missing {check.missing.join(', ')}</span>
    );
  }
  return (
    <tr>
      <th scope="row">{item.label}</th>
      <td>
        <TxLink hash={item.hash} />
      </td>
      <td data-testid={`tx-status-${item.hash}`}>{status}</td>
      <td>
        {lookup?.status === 'found' ? (
          <details>
            <summary>
              {lookup.tx.events.length} events, fee {formatCcd(BigInt(lookup.tx.costMicroCcd))}
            </summary>
            <Facts
              items={[
                ['Block', lookup.tx.blockHeight],
                ['Time', formatUtc(lookup.tx.at)],
                ['Sender', <span key="s" className="mono wrap">{lookup.tx.sender}</span>],
                ['Sponsor', lookup.tx.sponsor === null ? 'none' : <span key="p" className="mono wrap">{lookup.tx.sponsor}</span>],
              ]}
            />
            <ul className="events">
              {lookup.tx.events.map((e, i) => (
                <li key={`${i}-${e.kind}`}>
                  <strong>
                    {e.contract} {e.kind}
                  </strong>{' '}
                  <span className="mono small wrap">
                    {Object.entries(e.data)
                      .map(([k, v]) => `${k}=${v ?? 'null'}`)
                      .join(' ')}
                  </span>
                </li>
              ))}
              {lookup.tx.transfers.map((t, i) => (
                <li key={`t-${i}`}>
                  Transfer {formatCcd(BigInt(t.amountMicroCcd))} from <span className="mono">{t.from}</span> to <span className="mono">{t.to}</span>
                </li>
              ))}
            </ul>
          </details>
        ) : null}
      </td>
    </tr>
  );
}

function BundleReport({ bundle }: { bundle: EvidenceBundle }) {
  const checks = useMemo(() => bundle.signatures.map((s) => verifySignature(s, bundle)), [bundle]);
  const lookups = useTxLookups(useMemo(() => bundle.transactions.map((t) => t.hash), [bundle]));
  const keyLookups = useKeyLookups(useMemo(() => bundle.receiptLogs.map((l) => l.tabId), [bundle]));
  const valid = checks.filter((c) => c.status === 'valid').length;
  const failed = checks.length - valid;
  const verdicts = bundle.receiptLogs.map((l) => logVerdict(l, keyLookups.get(l.tabId)));
  const badLogs = verdicts.filter((v) => v.kind === 'bad').length;
  const receiptsSummary: LogVerdict =
    badLogs > 0
      ? { kind: 'bad', text: `✗ ${badLogs} of ${verdicts.length} receipt logs break the rules.` }
      : verdicts.some((v) => v.kind === 'pending')
        ? { kind: 'pending', text: 'Checking the receipt logs…' }
        : verdicts.some((v) => v.kind === 'unchecked')
          ? { kind: 'unchecked', text: '! The receipt logs follow the rules, but some keys could not be matched to the chain.' }
          : { kind: 'ok', text: '✓ Every receipt log follows the rules.' };

  return (
    <>
      <section className="card" aria-labelledby="bundle-title">
        <h2 id="bundle-title">The evidence bundle</h2>
        <Facts
          items={[
            ['Generated', formatUtc(bundle.generatedAt)],
            ['Bureau', `<${bundle.bureau.index},${bundle.bureau.subindex}> on testnet`],
            ['Transactions', String(bundle.transactions.length)],
            ['Signed messages', String(bundle.signatures.length)],
          ]}
        />
        {bundle.labels.length === 0 ? null : (
          <ul className="labels">
            {bundle.labels.map((l) => (
              <li key={l}>{l}</li>
            ))}
          </ul>
        )}
        <p data-testid="signature-summary" className={failed === 0 ? 'status-ok' : 'status-bad'}>
          {failed === 0 ? `✓ All ${valid} signatures verify in this browser.` : `✗ ${failed} of ${checks.length} signed messages fail verification.`}
        </p>
        {verdicts.length === 0 ? null : (
          <p data-testid="receipts-summary" className={VERDICT_CLASS[receiptsSummary.kind]}>
            {receiptsSummary.text}
          </p>
        )}
        {bundle.omittedSignatures === 0 ? null : (
          <p className="small" data-testid="signature-omitted">
            {bundle.omittedSignatures} more signed messages are in the bundle; check all of them with <code>opentab verify demo</code>.
          </p>
        )}
      </section>

      <section aria-labelledby="tx-title">
        <h2 id="tx-title">Transactions</h2>
        <div className="table-scroll">
          <table className="table table-wide">
            <caption>Each transaction, its CCDExplorer link and what the indexer decoded from it</caption>
            <thead>
              <tr>
                <th scope="col">Step</th>
                <th scope="col">Transaction</th>
                <th scope="col">Check</th>
                <th scope="col">Details</th>
              </tr>
            </thead>
            <tbody>
              {bundle.transactions.map((t) => (
                <TxRow key={`${t.hash}-${t.label}`} item={t} lookup={lookups.get(t.hash)} />
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {bundle.receiptLogs.length === 0 ? null : (
        <section aria-labelledby="logs-title">
          <h2 id="logs-title">Receipt logs</h2>
          <p className="small">
            Each log follows the rules of <code>opentab verify receipts</code>: every receipt answers its voucher, charges at most the
            voucher’s <code>max_price</code> and adds up, and each lane’s calls chain without gaps. Its buyer key must be the line’s
            session key and its seller key the tab’s seller key, as the indexer decodes them.
          </p>
          <div className="table-scroll">
            <table className="table table-wide">
              <caption>Every receipt log of the bundle</caption>
              <thead>
                <tr>
                  <th scope="col">Tab</th>
                  <th scope="col">Calls</th>
                  <th scope="col">Check</th>
                </tr>
              </thead>
              <tbody>
                {bundle.receiptLogs.map((l, i) => {
                  const v = verdicts[i] ?? { kind: 'pending', text: 'checking…' };
                  return (
                    <tr key={`${i}-${l.tabId}`}>
                      <th scope="row">Tab {l.tabId}</th>
                      <td>{l.calls}</td>
                      <td className={VERDICT_CLASS[v.kind]} data-testid={`receipts-tab-${l.tabId}`}>
                        {v.text}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
      )}

      <section aria-labelledby="sig-title">
        <h2 id="sig-title">Signatures</h2>
        <div className="table-scroll">
          <table className="table table-wide">
            <caption>Every voucher and receipt of the run's tabs, re-verified with the codec</caption>
            <thead>
              <tr>
                <th scope="col">Message</th>
                <th scope="col">Kind</th>
                <th scope="col">Result</th>
              </tr>
            </thead>
            <tbody>
              {bundle.signatures.map((s, i) => {
                const c = checks[i];
                if (c === undefined) return null;
                return (
                  <tr key={`${i}-${s.label}`} data-testid={`sig-row-${i}`}>
                    <th scope="row">{s.label}</th>
                    <td>{s.kind}</td>
                    <td>
                      <span className={c.status === 'valid' ? 'status-ok' : 'status-bad'} data-testid={`sig-status-${i}`}>
                        {c.status === 'valid' ? '✓ valid' : '✗ failed'}
                      </span>{' '}
                      <span className="small">{c.reason}</span>
                      {c.fields.length === 0 ? null : (
                        <details>
                          <summary>Decoded fields</summary>
                          <table className="table fields">
                            <tbody>
                              {c.fields.map(([k, v]) => (
                                <tr key={k}>
                                  <th scope="row" className="mono">
                                    {k}
                                  </th>
                                  <td className="mono wrap">{v}</td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </details>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>
    </>
  );
}

type ModuleVerdict = { readonly kind: 'ok' | 'bad' | 'unchecked'; readonly text: string };

/** Whether the module the bureau runs now is the verifiable build of docs/deployments/verifiable-build.json. */
function moduleVerdict(m: BureauModule): ModuleVerdict {
  if (m.live === null) {
    return { kind: 'unchecked', text: `! The indexer has not read the live module yet${m.error === null ? '' : ` (${m.error})`}.` };
  }
  if (m.live.moduleRef === VERIFIABLE_BUILD.moduleRef) return { kind: 'ok', text: `✓ tab_bureau ${m.contract} runs the verifiable build.` };
  return { kind: 'bad', text: `✗ tab_bureau ${m.contract} runs module ${m.live.moduleRef}, not the verifiable build ${VERIFIABLE_BUILD.moduleRef}.` };
}

const MODULE_CLASS: Readonly<Record<ModuleVerdict['kind'], string>> = { ok: 'status-ok', bad: 'status-bad', unchecked: 'status-warn' };

/** A module reference, shortened, marked when it is the verifiable build. */
function ModuleRef({ value }: { value: string }) {
  return (
    <>
      <span className="mono" title={value}>
        {shortHex(value)}
      </span>
      {value === VERIFIABLE_BUILD.moduleRef ? ' (the verifiable build)' : ''}
    </>
  );
}

/**
 * The module tab_bureau runs, as the indexer reads it at the last finalized block, against the
 * verifiable build; and every module change the indexer has seen. The admin's `upgrade` takes
 * effect at once, so the code a demo ran on is only known from this history.
 */
function BureauModuleSection() {
  const { indexer } = useServices();
  const state = useAsync(() => indexer.bureauModule(), [indexer]);
  let body: ReactNode;
  if (state.status === 'loading') body = <Loading what="the bureau module" />;
  else if (state.status === 'error') {
    body =
      state.error instanceof ApiError && state.error.status === 404 ? (
        <Notice tone="info" title="The indexer does not report the bureau module." />
      ) : (
        <ErrorNotice error={state.error} onRetry={state.reload} />
      );
  } else {
    const m = state.data;
    const verdict = moduleVerdict(m);
    body = (
      <>
        <p data-testid="module-verdict" className={MODULE_CLASS[verdict.kind]}>
          {verdict.text}
        </p>
        <Facts
          items={[
            ['Live module', m.live === null ? 'not read yet' : <Hex key="l" value={m.live.moduleRef} testId="module-live" />],
            ['Read at', m.live === null ? 'not read yet' : `block ${m.live.height}, ${formatUtc(m.live.checkedAt)}`],
            ['Verifiable build', <Hex key="v" value={VERIFIABLE_BUILD.moduleRef} />],
            [
              'Indexer check',
              <span key="e" data-testid="module-expected">
                {m.expected === null
                  ? 'not set (EXPECTED_BUREAU_MODULE)'
                  : m.live !== null && m.live.moduleRef === m.expected
                    ? '✓ the indexer expects this module'
                    : `${m.live === null ? '!' : '✗'} the indexer expects ${m.expected}`}
              </span>,
            ],
          ]}
        />
        <p className="small">
          The verifiable build is rebuilt from its published source archive with <code>cargo concordium verify-build</code> (image{' '}
          <code className="wrap">{VERIFIABLE_BUILD.image}</code>, see <code>docs/verify-kit.md</code>). The admin’s <code>upgrade</code> takes
          effect at once, without a timelock on testnet.
        </p>
        <div className="table-scroll">
          <table className="table table-wide">
            <caption>Every module change of the bureau the indexer has seen, oldest first</caption>
            <thead>
              <tr>
                <th scope="col">Block</th>
                <th scope="col">Change</th>
                <th scope="col">Transaction</th>
              </tr>
            </thead>
            <tbody>
              {m.history.map((e, i) => (
                <tr key={`${e.txHash}-${i}`} data-testid={`module-history-${i}`}>
                  <th scope="row">{e.blockHeight}</th>
                  <td>
                    {e.kind === 'init' || e.previous === null ? (
                      <>
                        Created from <ModuleRef value={e.moduleRef} />
                      </>
                    ) : (
                      <>
                        Upgraded from <ModuleRef value={e.previous} /> to <ModuleRef value={e.moduleRef} />
                      </>
                    )}
                    , {formatUtc(e.at)}
                  </td>
                  <td>
                    <TxLink hash={e.txHash} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="small muted" data-testid="module-history-note">
          {m.historyThrough === null ? 'The indexer is still reading older blocks, so earlier changes may be missing.' : `Complete through block ${m.historyThrough}.`}
        </p>
      </>
    );
  }
  return (
    <section className="card" aria-labelledby="module-title">
      <h2 id="module-title">The bureau module</h2>
      {body}
    </section>
  );
}

export function VerifyPage() {
  useTitle('Verify the demo');
  const services = useServices();
  const evidenceUrl = services.config.evidenceUrl;
  const published = useAsync(async () => (evidenceUrl === null ? null : parseBundle(await services.fetchEvidence(evidenceUrl))), [evidenceUrl]);
  const [local, setLocal] = useState<{ readonly name: string; readonly bundle: EvidenceBundle } | null>(null);
  const [fileError, setFileError] = useState<unknown>(null);

  const onFile = async (e: ChangeEvent<HTMLInputElement>): Promise<void> => {
    const file = e.currentTarget.files?.[0];
    if (file === undefined) return;
    setFileError(null);
    try {
      if (file.size > MAX_BUNDLE_CHARS) throw new BundleError('The evidence bundle is too large.');
      setLocal({ name: file.name, bundle: parseBundle(await file.text()) });
    } catch (error) {
      setLocal(null);
      setFileError(error instanceof BundleError ? error : new BundleError('The file could not be read.'));
    }
  };

  const bundle = local?.bundle ?? (published.status === 'ready' ? published.data : null);

  return (
    <>
      <h1>Verify this demo</h1>
      <p className="lead">
        Every transaction of the recorded run links to CCDExplorer and is matched against the events and values the indexer decoded.
        Every voucher and receipt is re-verified in this browser with @opentab/codec, which matches the contract byte for byte on its
        golden vectors, under the same receipt rules as <code>opentab verify receipts</code>, and each receipt log’s keys are matched
        against the tab and line the indexer reports. This page relies on the indexer for chain data; <code>opentab verify demo</code>{' '}
        re-checks the whole bundle, including closes, attestations, anchors and settled totals, against a Concordium node.
      </p>
      <div className="card">
        <label htmlFor="bundle-file">Check another evidence bundle (JSON file)</label>
        <input id="bundle-file" type="file" accept="application/json,.json" onChange={(e) => void onFile(e)} />
        {local === null ? null : <p className="muted small">Showing {local.name}.</p>}
        {fileError === null ? null : <ErrorNotice error={fileError} />}
      </div>
      {local === null && evidenceUrl === null ? <Notice tone="info" title="No evidence bundle is published for this deployment yet." /> : null}
      {local === null && published.status === 'loading' && evidenceUrl !== null ? <Loading what="the evidence bundle" /> : null}
      {local === null && published.status === 'error' ? <ErrorNotice error={published.error} onRetry={published.reload} /> : null}
      <BureauModuleSection />
      {bundle === null ? null : <BundleReport bundle={bundle} />}
    </>
  );
}
