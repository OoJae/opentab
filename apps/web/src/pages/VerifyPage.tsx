/**
 * `/verify`: "verify this demo". Every transaction of the published evidence bundle with its
 * CCDExplorer link, matched against the events and values the indexer decoded; what only a node
 * reports (an expected rejection and its code, a ladder step or none, a DRP-1 anchor and its root)
 * checked against the node with the CLI verify kit's own rules; each line the bundle lists
 * re-derived on the node with the CLI's `verifyLine` (its attestation's signature and attestor, its
 * anchors); and, when the record carries receipt logs, each log checked under the CLI's receipt
 * rules with its keys matched against the tab and line the indexer reports, and every voucher and
 * receipt signature re-verified in this browser with @opentab/codec (up to MAX_BROWSER_SIGNATURES,
 * a chunk at a time so the page stays responsive). A record without receipt logs (the repair and
 * contract-operation records, and the hosted records of 25 and 26 Nov 2026) has no voucher or
 * receipt to check, and the page says so rather than "all 0 verify". The record's card sums the
 * transaction rows up and gives one verdict for everything the page checked, so a green summary
 * cannot sit above a failing row. `/verify/<id>` opens one run record by id, and a bundle file can
 * also be loaded from disk.
 *
 * The bureau is the one docs/deployments/testnet.json records (lib/moduleRefs.ts DEPLOYED_BUREAU),
 * not the site's `config.json`, and the record must name it, as `verify demo` requires. Above the
 * bundle: the module tab_bureau runs, read from the node in this browser and as the indexer reads
 * it, compared with the verifiable build, and every module change the indexer has seen.
 */
import { formatContractAddress, TESTNET_GENESIS_HEX } from '@opentab/codec';
import { type ChangeEvent, type ReactNode, useEffect, useMemo, useState } from 'react';
import type { BureauModule, LineRecord, TabRecord, TxDetail } from '../api/indexer.js';
import { AgentCheckList, AgentSources, agentsSummary, STATUS_CLASS, STATUS_ICON, useOpenTabAgents, VERDICT_TEXT } from '../components/agents.js';
import { TryToBreakItSection } from '../components/tryToBreakIt.js';
import { ErrorNotice, Facts, Hex, Loading, Notice, TxLink } from '../components/ui.js';
import { VerifySummary } from '../components/VerifySummary.js';
import { WatchLive } from '../components/WatchLive.js';
import { useAsync, useTitle } from '../hooks.js';
import {
  BundleError,
  type BundleLine,
  type BundleTransaction,
  checkLogKeys,
  checkSignaturesInChunks,
  checkTransaction,
  type EvidenceBundle,
  leftToCli,
  MAX_BROWSER_SIGNATURES,
  MAX_BUNDLE_CHARS,
  needsNode,
  parseBundle,
  type ReceiptLogView,
  type SignatureCheck,
} from '../lib/bundle.js';
import { type EvidenceIndex, evidenceIndexSchema, evidenceIndexUrl, evidenceRecordUrl, isEvidenceId } from '../lib/evidence.js';
import { formatCcd, formatCount, formatUtc, shortHex } from '../lib/format.js';
import { ApiError } from '../lib/http.js';
import { bureauModuleVerdict, DEPLOYED_BUREAU } from '../lib/moduleRefs.js';
import type { DrpView, LineCheck, NodeCheck } from '../lib/nodeChecks.js';
import { VERIFIABLE_BUILD } from '../lib/verifiableBuild.js';
import { Link } from '../router.js';
import { useServices } from '../services.js';

/** Indexer lookups run at most this many at a time. */
const LOOKUP_CONCURRENCY = 4;
/** Node checks run at most this many at a time (the public node rate-limits). */
const NODE_CONCURRENCY = 2;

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

type NodeState = { readonly status: 'loading' } | NodeCheck;

/**
 * The node checks of every transaction that needs them (lib/bundle.ts `needsNode`): the node must be
 * on testnet; a DRP-1 anchor is checked against the pinned DRP-1 anchor accounts only, as
 * `verify demo` checks it (the verifier service is not asked). Nothing is read from the node for a
 * bundle without such transactions.
 */
function useNodeChecks(bundle: EvidenceBundle): ReadonlyMap<BundleTransaction, NodeState> {
  const services = useServices();
  const items = useMemo(() => bundle.transactions.filter(needsNode), [bundle]);
  const [results, setResults] = useState<ReadonlyMap<BundleTransaction, NodeState>>(new Map());
  useEffect(() => {
    setResults(new Map(items.map((t) => [t, { status: 'loading' } as const])));
    if (items.length === 0) return;
    let alive = true;
    const settle = (t: BundleTransaction, r: NodeCheck): void => {
      if (alive) setResults((prev) => new Map(prev).set(t, r));
    };
    const run = async (): Promise<void> => {
      const lib = await import('../lib/nodeChecks.js');
      const chain = lib.memoChain(services.node);
      const problem = await lib.checkGenesis(chain, services.config.nodeUrl);
      if (problem !== null) {
        for (const t of items) settle(t, { status: 'unchecked', reason: problem });
        return;
      }
      // A pinned badge is the indexer's verdict, taken only when it is about that very pin.
      const badges = lib.indexerPinnedBadge((token) => services.indexer.agent(token));
      const ctx = { chain, bureau: DEPLOYED_BUREAU, badges };
      let next = 0;
      const worker = async (): Promise<void> => {
        while (alive && next < items.length) {
          const t = items[next++] as BundleTransaction;
          settle(t, await lib.checkOnNode(ctx, t));
        }
      };
      await Promise.all(Array.from({ length: Math.min(NODE_CONCURRENCY, items.length) }, worker));
    };
    run().catch(() => {
      for (const t of items) settle(t, { status: 'unchecked', reason: 'the node checks could not be loaded' });
    });
    return () => {
      alive = false;
    };
  }, [items, services]);
  return results;
}

type LineState = { readonly status: 'loading' } | LineCheck;

/**
 * Each line the bundle lists, re-derived from its openLine on the node with the CLI's `verifyLine`
 * (lib/nodeChecks.ts `checkLineOnNode`): the node must be on testnet first. Nothing is read for a
 * bundle that lists no line.
 */
function useLineChecks(bundle: EvidenceBundle): ReadonlyMap<BundleLine, LineState> {
  const services = useServices();
  const [results, setResults] = useState<ReadonlyMap<BundleLine, LineState>>(new Map());
  useEffect(() => {
    const lines = bundle.lines;
    setResults(new Map(lines.map((l) => [l, { status: 'loading' } as const])));
    if (lines.length === 0) return;
    let alive = true;
    const settle = (l: BundleLine, r: LineCheck): void => {
      if (alive) setResults((prev) => new Map(prev).set(l, r));
    };
    const run = async (): Promise<void> => {
      const lib = await import('../lib/nodeChecks.js');
      const chain = lib.memoChain(services.node);
      const problem = await lib.checkGenesis(chain, services.config.nodeUrl);
      if (problem !== null) {
        for (const l of lines) settle(l, { status: 'unchecked', reason: problem });
        return;
      }
      const ctx = { chain, bureau: DEPLOYED_BUREAU };
      let next = 0;
      const worker = async (): Promise<void> => {
        while (alive && next < lines.length) {
          const l = lines[next++] as BundleLine;
          settle(l, await lib.checkLineOnNode(ctx, l));
        }
      };
      await Promise.all(Array.from({ length: Math.min(NODE_CONCURRENCY, lines.length) }, worker));
    };
    run().catch(() => {
      for (const l of lines) settle(l, { status: 'unchecked', reason: 'the node checks could not be loaded' });
    });
    return () => {
      alive = false;
    };
  }, [bundle, services]);
  return results;
}

/** What the page says of the lines as a whole. */
function linesSummary(states: readonly (LineState | undefined)[]): NodeSummary {
  const n = states.length;
  const lines = n === 1 ? 'line' : 'lines';
  const bad = states.filter((s) => s?.status === 'checked' && s.verdict.kind === 'bad').length;
  if (bad > 0) return { kind: 'bad', text: `✗ ${bad} of ${n} ${lines} ${bad === 1 ? 'fails its' : 'fail their'} checks on the node.` };
  if (states.some((s) => s === undefined || s.status === 'loading')) return { kind: 'pending', text: `Checking ${n} ${lines} and their attestations on the node…` };
  const unchecked = states.filter((s) => s?.status === 'unchecked').length;
  if (unchecked > 0) return { kind: 'unchecked', text: `! ${unchecked} of ${n} ${lines} could not be checked on the node.` };
  return {
    kind: 'ok',
    text: n === 1 ? '✓ The line passes on the node: its attestation’s signature verifies and its attestor is allow-listed.' : `✓ All ${n} lines pass on the node: each attestation’s signature verifies and its attestor is allow-listed.`,
  };
}

/** One line's verdict and, once checked, every check `verifyLine` ran and the facts it decoded. */
function LineRow({ line, state }: { line: BundleLine; state: LineState | undefined }) {
  const id = `line-node-${line.lineId}`;
  let verdict: ReactNode;
  if (state === undefined || state.status === 'loading') {
    verdict = (
      <p className="muted" data-testid={id}>
        checking on the node…
      </p>
    );
  } else if (state.status === 'unchecked') {
    verdict = (
      <p className="status-warn" data-testid={id}>
        ! not checked on the node: {state.reason}
      </p>
    );
  } else {
    verdict = (
      <p className={state.verdict.kind === 'ok' ? 'status-ok' : 'status-bad'} data-testid={id}>
        {state.verdict.text}
      </p>
    );
  }
  return (
    <tr>
      <th scope="row">
        <Link to={`/statement/${line.lineId}`}>Line {line.lineId}</Link>
      </th>
      <td>
        <TxLink hash={line.openTx} />
      </td>
      <td>
        {verdict}
        {state?.status === 'checked' ? (
          <details data-testid={`line-node-checks-${line.lineId}`}>
            <summary>
              Node checks: {state.report.checks.length}
              {state.report.ok ? '' : `, ${state.report.checks.filter((c) => !c.ok).length} failed`}
            </summary>
            <ul className="events">
              {state.report.checks.map((c, i) => (
                <li key={`${i}-${c.name}`} className={c.ok ? undefined : 'status-bad'}>
                  {c.ok ? '✓' : '✗'} {c.name}
                  {c.detail === '' ? '' : `: ${c.detail}`}
                </li>
              ))}
            </ul>
            <Facts items={Object.entries(state.report.facts)} />
          </details>
        ) : null}
      </td>
    </tr>
  );
}

export type LogVerdict = { readonly kind: 'ok' | 'bad' | 'pending' | 'unchecked'; readonly text: string };

/**
 * What the page says of a record's voucher and receipt signatures. A record without receipt logs
 * (repair, contract operations, the hosted records of 25 and 26 Nov 2026) has none to check, and
 * says so rather than "all 0 verify"; the notice follows the receipt logs, not the signature count,
 * so logs that hold no call say that instead. While the checks run (a chunk at a time) it counts
 * them; past the browser limit it says how many of how many were checked.
 */
export function signatureVerdict(
  bundle: Pick<EvidenceBundle, 'receiptLogs' | 'omittedSignatures'>,
  checks: readonly Pick<SignatureCheck, 'status'>[],
  progress: { readonly done: boolean; readonly total: number } = { done: true, total: checks.length },
): LogVerdict {
  if (bundle.receiptLogs.length === 0) return { kind: 'unchecked', text: '! This record carries no receipt log, so no voucher or receipt signature is checked here.' };
  if (progress.total === 0) return { kind: 'unchecked', text: '! This record’s receipt logs hold no call, so no voucher or receipt signature is checked here.' };
  if (!progress.done) return { kind: 'pending', text: `Checking the voucher and receipt signatures in this browser: ${checks.length} of ${progress.total}…` };
  const valid = checks.filter((c) => c.status === 'valid').length;
  const failed = checks.length - valid;
  if (failed > 0) return { kind: 'bad', text: `✗ ${failed} of ${checks.length} signed messages fail verification.` };
  if (bundle.omittedSignatures === 0) return { kind: 'ok', text: `✓ All ${valid} voucher and receipt signatures verify in this browser.` };
  return { kind: 'ok', text: `✓ The first ${valid} of ${valid + bundle.omittedSignatures} voucher and receipt signatures verify in this browser.` };
}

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

/**
 * A DRP-1 anchor as the node returned it: its RegisterData payload, the root in it and the root the
 * bundle names. The root itself cannot be recomputed in a browser.
 */
function DrpAnchor({ hash, drp }: { hash: string; drp: DrpView }) {
  return (
    <div className="drp">
      <p className="small">
        RegisterData payload{drp.payload === null ? '' : ` (${drp.payload.length / 2} bytes)`}:{' '}
        <code className="hex" data-testid={`drp-payload-${hash}`}>
          {drp.payload ?? 'none'}
        </code>
      </p>
      <p className="small">
        Root in it (<code>"OTDRP1" ‖ root</code>):{' '}
        <code className="hex" data-testid={`drp-root-${hash}`}>
          {drp.root ?? 'not a DRP-1 payload'}
        </code>
      </p>
      {drp.expected === null ? null : (
        <p className={drp.root === drp.expected ? 'status-ok' : 'status-bad'} data-testid={`drp-expected-${hash}`}>
          {drp.root === drp.expected ? `✓ equals the bundle’s expected root ${drp.expected}` : `✗ differs from the bundle’s expected root ${drp.expected}`}
        </p>
      )}
      <p className="small muted" data-testid={`drp-note-${hash}`}>
        This page cannot recompute the root: that needs the DRP-1 pack and its key, which only the claimant holds (<code>drp verify</code> in
        services/drp recomputes it). It checks that the anchor is a RegisterData of exactly <code>"OTDRP1" ‖ root</code> from the anchor
        account and that the root is the one the bundle names.
      </p>
    </div>
  );
}

/** The node's answer for one transaction: the verdict of the verify kit's rules, and what it showed. */
function NodeResult({ item, state }: { item: BundleTransaction; state: NodeState }) {
  const id = `tx-node-${item.hash}`;
  if (state.status === 'loading') {
    return (
      <p className="muted" data-testid={id}>
        checking on the node…
      </p>
    );
  }
  if (state.status === 'unchecked') {
    return (
      <p className="status-warn" data-testid={id}>
        ! not checked on the node: {state.reason}
      </p>
    );
  }
  return (
    <>
      <p className={state.verdict.kind === 'ok' ? 'status-ok' : 'status-bad'} data-testid={id}>
        {state.verdict.text}
      </p>
      {state.badgeUnchecked === null ? null : (
        <p className="status-warn" data-testid={`tx-badge-${item.hash}`}>
          ! the pinned badge is not checked on this page: {state.badgeUnchecked}
        </p>
      )}
      {state.acked === null ? null : (
        <p className="small" data-testid={`tx-acked-${item.hash}`}>
          {state.acked ? 'settled with a CloseAck' : 'settled without a CloseAck'}
        </p>
      )}
      {state.drp === null ? null : <DrpAnchor hash={item.hash} drp={state.drp} />}
    </>
  );
}

/** Every check the node answers went through, and the facts the verify kit decoded. */
function NodeDetails({ item, state }: { item: BundleTransaction; state: NodeState }) {
  if (state.status !== 'checked') return null;
  const { report } = state;
  const failed = report.checks.filter((c) => !c.ok).length;
  return (
    <details data-testid={`tx-node-checks-${item.hash}`}>
      <summary>
        Node checks: {report.checks.length}
        {failed === 0 ? '' : `, ${failed} failed`}
      </summary>
      <ul className="events">
        {report.checks.map((c, i) => (
          <li key={`${i}-${c.name}`} className={c.ok ? undefined : 'status-bad'}>
            {c.ok ? '✓' : '✗'} {c.name}
            {c.detail === '' ? '' : `: ${c.detail}`}
          </li>
        ))}
      </ul>
      <Facts items={Object.entries(report.facts)} />
      {item.kind === 'settleTab' && item.expect?.rejectCode === undefined ? (
        <p className="small muted">
          The settlement’s own checks (the close, the transfer to the seller’s wallet, the bureau’s balance after it) run in{' '}
          <code>opentab verify demo</code>.
        </p>
      ) : null}
    </details>
  );
}

function TxRow({ item, lookup, node }: { item: BundleTransaction; lookup: Lookup | undefined; node: NodeState | undefined }) {
  let status: ReactNode;
  if (item.expect?.rejectCode !== undefined) status = <span className="muted">rejected on chain: no events to match; checked on the node</span>;
  else if (lookup === undefined || lookup.status === 'loading') status = <span className="muted">checking…</span>;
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
      <td>
        <div data-testid={`tx-status-${item.hash}`}>{status}</div>
        {node === undefined ? null : <NodeResult item={item} state={node} />}
      </td>
      <td>
        {node === undefined ? null : <NodeDetails item={item} state={node} />}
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

type NodeSummary = { readonly kind: 'ok' | 'bad' | 'pending' | 'unchecked'; readonly text: string };
type VerdictKind = NodeSummary['kind'];

/** The worst of some verdicts: a failure, then a check still running, then one that could not run. */
function worstOf(kinds: readonly VerdictKind[]): VerdictKind {
  for (const k of ['bad', 'pending', 'unchecked'] as const) if (kinds.includes(k)) return k;
  return 'ok';
}

/**
 * One transaction row's verdict: its indexer match (none for a transaction the record expects
 * rejected) and, when it needs one, its node check; a pinned badge left unchecked counts as not
 * fully checked.
 */
export function txRowKind(item: Pick<BundleTransaction, 'expectEvents' | 'expect'>, lookup: Lookup | undefined, node: NodeState | undefined): VerdictKind {
  const kinds: VerdictKind[] = [];
  if (item.expect?.rejectCode === undefined) {
    if (lookup === undefined || lookup.status === 'loading') kinds.push('pending');
    else if (lookup.status === 'missing') kinds.push('bad');
    else if (lookup.status === 'error') kinds.push('unchecked');
    else kinds.push(checkTransaction(item, lookup.tx).matched ? 'ok' : 'bad');
  }
  if (node !== undefined) {
    if (node.status === 'loading') kinds.push('pending');
    else if (node.status === 'unchecked') kinds.push('unchecked');
    else kinds.push(node.verdict.kind === 'bad' ? 'bad' : node.badgeUnchecked === null ? 'ok' : 'unchecked');
  }
  return worstOf(kinds);
}

/** What the page says of the transaction rows as a whole. */
export function txSummary(kinds: readonly VerdictKind[]): NodeSummary {
  const n = kinds.length;
  const count = (k: VerdictKind): number => kinds.filter((x) => x === k).length;
  const txs = n === 1 ? 'transaction' : 'transactions';
  if (n === 0) return { kind: 'unchecked', text: '! This record lists no transaction to check.' };
  if (count('bad') > 0) return { kind: 'bad', text: `✗ ${count('bad')} of ${n} ${txs} ${count('bad') === 1 ? 'fails' : 'fail'} a check.` };
  if (count('pending') > 0) return { kind: 'pending', text: `Checking ${n} ${txs}…` };
  if (count('unchecked') > 0) return { kind: 'unchecked', text: `! ${count('unchecked')} of ${n} ${txs} could not be checked in full; none fails a check.` };
  return { kind: 'ok', text: n === 1 ? '✓ The transaction is on chain as the record expects.' : `✓ All ${n} transactions are on chain as the record expects.` };
}

/**
 * One verdict for everything the page checked of the record: the worst of its parts. A record that
 * carries no receipt log, or logs without a call, has no signature to check: that part counts as
 * neither a pass nor a gap here (its own line says so). A pass names what the page did not check:
 * the signed messages past its limit (`omittedSignatures`) and the checks it leaves to the CLI.
 */
export function recordVerdict(parts: readonly VerdictKind[], leftToCliCount: number, omittedSignatures = 0): NodeSummary {
  const kind = worstOf(parts);
  if (kind === 'bad') return { kind, text: '✗ This record does not pass on this page: see the checks marked ✗ below.' };
  if (kind === 'pending') return { kind, text: 'Checking this record…' };
  if (kind === 'unchecked') return { kind, text: '! Nothing this page checked fails, but some checks could not run: see the items marked ! below.' };
  const omitted =
    omittedSignatures === 0 ? '' : ` It did not re-verify ${omittedSignatures} more signed ${omittedSignatures === 1 ? 'message' : 'messages'} past its limit: opentab verify demo checks ${omittedSignatures === 1 ? 'it' : 'them'}.`;
  return {
    kind,
    text: `✓ Every check this page runs on this record passes.${omitted}${leftToCliCount === 0 ? '' : ' What it leaves to opentab verify demo is listed below.'}`,
  };
}

/** The record's signatures, re-verified a chunk at a time (lib/bundle.ts `checkSignaturesInChunks`). */
function useSignatureChecks(bundle: EvidenceBundle): { readonly checks: readonly SignatureCheck[]; readonly done: boolean } {
  const [state, setState] = useState<{ readonly bundle: EvidenceBundle; readonly checks: readonly SignatureCheck[]; readonly done: boolean } | null>(null);
  useEffect(() => checkSignaturesInChunks(bundle, (checks, done) => setState({ bundle, checks, done })), [bundle]);
  return state !== null && state.bundle === bundle ? state : { checks: [], done: bundle.signatures.length === 0 };
}

function nodeSummary(states: readonly (NodeState | undefined)[]): NodeSummary {
  const n = states.length;
  const bad = states.filter((s) => s?.status === 'checked' && s.verdict.kind === 'bad').length;
  if (bad > 0) return { kind: 'bad', text: `✗ ${bad} of ${n} expectations checked on the node fail.` };
  if (states.some((s) => s === undefined || s.status === 'loading')) return { kind: 'pending', text: `Checking ${n} expectations on the node…` };
  // A transaction whose pinned badge alone was left unchecked counts as not fully checked.
  const unchecked = states.filter((s) => s?.status === 'unchecked' || (s?.status === 'checked' && s.badgeUnchecked !== null)).length;
  if (unchecked > 0) return { kind: 'unchecked', text: `! ${unchecked} expectations could not be checked on the node.` };
  return { kind: 'ok', text: `✓ All ${n} expectations checked on the node pass.` };
}

function BundleReport({ bundle }: { bundle: EvidenceBundle }) {
  const { config } = useServices();
  const { checks, done: signaturesDone } = useSignatureChecks(bundle);
  // A transaction the bundle expects rejected logs no event: only the node can check it.
  const lookups = useTxLookups(useMemo(() => bundle.transactions.filter((t) => t.expect?.rejectCode === undefined).map((t) => t.hash), [bundle]));
  const nodeChecks = useNodeChecks(bundle);
  const nodeItems = bundle.transactions.filter(needsNode);
  const nodeVerdict = nodeSummary(nodeItems.map((t) => nodeChecks.get(t)));
  const nodeStateOf = (t: BundleTransaction): NodeState | undefined => (needsNode(t) ? (nodeChecks.get(t) ?? { status: 'loading' }) : undefined);
  const txVerdict = txSummary(bundle.transactions.map((t) => txRowKind(t, lookups.get(t.hash), nodeStateOf(t))));
  const lineChecks = useLineChecks(bundle);
  const linesVerdict = linesSummary(bundle.lines.map((l) => lineChecks.get(l)));
  const notHere = leftToCli(bundle.transactions, bundle.lines);
  const keyLookups = useKeyLookups(useMemo(() => bundle.receiptLogs.map((l) => l.tabId), [bundle]));
  const signatureSummary = signatureVerdict(bundle, checks, { done: signaturesDone, total: bundle.signatures.length });
  // The record must name the deployed bureau, as `verify demo` requires ("bundle names this bureau").
  const otherBureau = bundle.bureau.index !== DEPLOYED_BUREAU.index.toString() || bundle.bureau.subindex !== DEPLOYED_BUREAU.subindex.toString();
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
  const overall = recordVerdict(
    [
      bundle.partial === null ? 'ok' : 'bad',
      otherBureau ? 'bad' : 'ok',
      txVerdict.kind,
      bundle.receiptLogs.length === 0 || bundle.signatures.length === 0 ? 'ok' : signatureSummary.kind,
      ...(verdicts.length === 0 ? [] : [receiptsSummary.kind]),
      ...(bundle.lines.length === 0 ? [] : [linesVerdict.kind]),
      ...(nodeItems.length === 0 ? [] : [nodeVerdict.kind]),
    ],
    notHere.length,
    bundle.omittedSignatures,
  );

  return (
    <>
      <section className="card" aria-labelledby="bundle-title">
        <h2 id="bundle-title">The evidence bundle</h2>
        <Facts
          items={[
            ['Run', <span key="r" className="mono wrap">{bundle.runId}</span>],
            ['Generated', formatUtc(bundle.generatedAt)],
            ['Bureau', `<${bundle.bureau.index},${bundle.bureau.subindex}> on testnet`],
            ['Transactions', String(bundle.transactions.length)],
            ['Lines', String(bundle.lines.length)],
            ['Receipt logs', String(bundle.receiptLogs.length)],
            ['Signed messages', String(bundle.signatures.length + bundle.omittedSignatures)],
            ...(nodeItems.length === 0 && bundle.lines.length === 0 ? [] : [['Node', <span key="n" className="mono wrap">{config.nodeUrl}</span>] as const]),
          ]}
        />
        {bundle.labels.length === 0 ? null : (
          <ul className="labels">
            {bundle.labels.map((l) => (
              <li key={l}>{l}</li>
            ))}
          </ul>
        )}
        <p data-testid="record-verdict" className={`record-verdict ${VERDICT_CLASS[overall.kind]}`}>
          <strong>{overall.text}</strong>
        </p>
        {otherBureau ? (
          <p data-testid="bureau-summary" className="status-bad">
            ✗ The record names bureau &lt;{bundle.bureau.index},{bundle.bureau.subindex}&gt;, not tab_bureau {formatContractAddress(DEPLOYED_BUREAU)} of
            docs/deployments/testnet.json, which this page checks.
          </p>
        ) : null}
        {bundle.partial === null ? null : (
          <p data-testid="partial-summary" className="status-bad">
            ✗ A partial record: its run stopped in {bundle.partial.stoppedIn} before it finished. Each item below is checked, but the record
            does not pass as a run.
          </p>
        )}
        <p data-testid="tx-summary" className={VERDICT_CLASS[txVerdict.kind]}>
          {txVerdict.text}
        </p>
        <p data-testid="signature-summary" className={VERDICT_CLASS[signatureSummary.kind]}>
          {signatureSummary.text}
        </p>
        {verdicts.length === 0 ? null : (
          <p data-testid="receipts-summary" className={VERDICT_CLASS[receiptsSummary.kind]}>
            {receiptsSummary.text}
          </p>
        )}
        {bundle.lines.length === 0 ? null : (
          <p data-testid="lines-summary" className={VERDICT_CLASS[linesVerdict.kind]}>
            {linesVerdict.text}
          </p>
        )}
        {nodeItems.length === 0 ? null : (
          <p data-testid="node-summary" className={VERDICT_CLASS[nodeVerdict.kind]}>
            {nodeVerdict.text}
          </p>
        )}
        {bundle.omittedSignatures === 0 ? null : (
          <p className="small" data-testid="signature-omitted">
            {bundle.omittedSignatures} more signed messages are in the bundle; check all of them with <code>opentab verify demo</code>.
          </p>
        )}
        {notHere.length === 0 ? null : (
          <p className="small" data-testid="left-to-cli">
            Not checked on this page: {notHere.join('; ')}. <code>opentab verify demo</code> checks them against a node.
          </p>
        )}
      </section>

      <section aria-labelledby="tx-title">
        <h2 id="tx-title">Transactions</h2>
        <div className="table-scroll">
          <table className="table table-wide">
            <caption>Each transaction, its CCDExplorer link, what the indexer decoded from it and, where the indexer cannot tell, what the node reports</caption>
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
                <TxRow key={`${t.hash}-${t.label}`} item={t} lookup={lookups.get(t.hash)} node={nodeStateOf(t)} />
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {bundle.lines.length === 0 ? null : (
        <section aria-labelledby="lines-title">
          <h2 id="lines-title">Lines and their attestations</h2>
          <p className="small">
            Each line is re-derived from its openLine transaction, read from the node in this browser and checked with the CLI’s own{' '}
            <code>verifyLine</code>, as <code>opentab verify demo</code> checks it: the LineOpened commitment, the terms (this network and
            bureau, sent by their owner, pinning the session key), the eligibility attestation (for this owner and terms, its ed25519
            signature, its attestor in the bureau’s allow-list at the block before), its CCDVRA and CCDVAA anchors (from the verifier’s anchor
            account, before the line) and the stored line.
          </p>
          <div className="table-scroll">
            <table className="table table-wide">
              <caption>Every line of the bundle, checked on the node</caption>
              <thead>
                <tr>
                  <th scope="col">Line</th>
                  <th scope="col">openLine</th>
                  <th scope="col">Check</th>
                </tr>
              </thead>
              <tbody>
                {bundle.lines.map((l) => (
                  <LineRow key={`${l.lineId}-${l.openTx}`} line={l} state={lineChecks.get(l)} />
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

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

      {bundle.signatures.length === 0 ? null : (
        <section aria-labelledby="sig-title">
          <h2 id="sig-title">Signatures</h2>
          <div className="table-scroll">
            <table className="table table-wide">
              <caption>Every voucher and receipt in the bundle’s receipt logs, re-verified with the codec</caption>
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
                  if (c === undefined) {
                    return (
                      <tr key={`${i}-${s.label}`} data-testid={`sig-row-${i}`}>
                        <th scope="row">{s.label}</th>
                        <td>{s.kind}</td>
                        <td>
                          <span className="muted" data-testid={`sig-status-${i}`}>
                            checking…
                          </span>
                        </td>
                      </tr>
                    );
                  }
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
      )}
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

/**
 * The indexer's pass stands as a pass only when this browser could also read the node: when it
 * could not, the pass is the indexer's word alone, and the headline says so with "!".
 */
function confirmedHere(v: ModuleVerdict, m: BureauModule, nodeFailed: boolean): ModuleVerdict {
  if (v.kind !== 'ok' || !nodeFailed) return v;
  return { kind: 'unchecked', text: `! Only this site’s indexer reports that tab_bureau ${m.contract} runs the verifiable build: this browser could not read the node to confirm it.` };
}

/** What a module reference is, when it is the verifiable build or the one before it. */
function moduleLabel(value: string): string {
  if (value === VERIFIABLE_BUILD.moduleRef) return ' (the verifiable build)';
  if (value === VERIFIABLE_BUILD.withoutSourceLink) return ' (the same verifiable build, before its source link)';
  if (value === VERIFIABLE_BUILD.earlier.moduleRef) return ' (the earlier verifiable build)';
  if (value === VERIFIABLE_BUILD.earlier.withoutSourceLink) return ' (the earlier verifiable build, before its source link)';
  return '';
}

/** A module reference, shortened, marked when it is the verifiable build or the one before it. */
function ModuleRef({ value }: { value: string }) {
  return (
    <>
      <span className="mono" title={value}>
        {shortHex(value)}
      </span>
      {moduleLabel(value)}
    </>
  );
}

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e)).slice(0, 300);

/**
 * The module tab_bureau runs, read from the node in this browser (gRPC GetInstanceInfo at the last
 * finalized block, after the node's genesis check), for the bureau docs/deployments/testnet.json
 * records; it must be a tab_bureau instance running the verifiable build. A node that cannot be
 * read leaves it "not read", never failed.
 */
function useBureauModuleOnNode() {
  const { registry, config } = useServices();
  return useAsync(async () => {
    if ((await registry.genesis()) !== TESTNET_GENESIS_HEX) throw new Error(`the node at ${config.nodeUrl} is not on Concordium testnet`);
    return registry.instanceModule(DEPLOYED_BUREAU);
  }, [registry]);
}

function BureauModuleOnNode({ state }: { state: ReturnType<typeof useBureauModuleOnNode> }) {
  const { config } = useServices();
  const configured = config.bureauIndex === DEPLOYED_BUREAU.index.toString();
  return (
    <>
      {state.status === 'loading' ? (
        <p className="muted" data-testid="module-node">
          Reading the bureau’s module from the node…
        </p>
      ) : state.status === 'error' ? (
        <p className="status-warn" data-testid="module-node">
          ! Not read from the node in this browser: {messageOf(state.error)}
        </p>
      ) : (
        (() => {
          const v = bureauModuleVerdict(state.data, VERIFIABLE_BUILD.moduleRef);
          return (
            <p className={MODULE_CLASS[v.kind]} data-testid="module-node">
              {v.text}
            </p>
          );
        })()
      )}
      {configured ? null : (
        <p className="status-warn" data-testid="bureau-config">
          ! This site’s configuration names tab_bureau &lt;{config.bureauIndex},0&gt;; the page checks {formatContractAddress(DEPLOYED_BUREAU)}, the
          bureau docs/deployments/testnet.json records.
        </p>
      )}
    </>
  );
}

/**
 * The module tab_bureau runs, read from the node in this browser ({@link BureauModuleOnNode}) and as
 * the indexer reads it at the last finalized block, against the verifiable build; and every module
 * change the indexer has seen. The admin's `upgrade` takes effect at once, so the code a demo ran on
 * is only known from this history.
 */
function BureauModuleSection() {
  const { indexer } = useServices();
  const state = useAsync(() => indexer.bureauModule(), [indexer]);
  const onNode = useBureauModuleOnNode();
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
    const verdict = confirmedHere(moduleVerdict(m), m, onNode.status === 'error');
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
      <BureauModuleOnNode state={onNode} />
      {body}
    </section>
  );
}

/**
 * OpenTab's agents with the six checks of `opentab verify agents` (lib/agentChecks.ts): the registry
 * read from the node here (its module refs checked first), the card hashed and its signature
 * verified here; the cards (at whatever origin each agent_uri names, which this page's CSP does not
 * let it fetch), the CIS-8 registrations and the hosted check-badge are read by this site's server,
 * with the CLI's reads, and labelled so. /agents
 * shows each agent's fields.
 */
function OpenTabAgentsSection() {
  const state = useOpenTabAgents();
  let body: ReactNode;
  if (state.status === 'loading') body = <Loading what="OpenTab’s agents" />;
  else if (state.status === 'error') body = <ErrorNotice error={state.error} onRetry={state.reload} />;
  else {
    const summary = agentsSummary(state.data);
    body = (
      <>
        <p data-testid="agents-summary" className={STATUS_CLASS[summary.status]}>
          {summary.text}
        </p>
        <AgentSources report={state.data} />
        <div className="table-scroll">
          <table className="table table-wide">
            <caption>Each of OpenTab’s agents in docs/deployments/testnet.json, with the checks of opentab verify agents and where each was read</caption>
            <thead>
              <tr>
                <th scope="col">Agent</th>
                <th scope="col">Checks</th>
              </tr>
            </thead>
            <tbody>
              {state.data.agents.map((a) => (
                <tr key={a.agent.tokenId.toString()}>
                  <th scope="row">
                    {a.agent.name}
                    <br />
                    <span className="small muted">agent {a.agent.tokenId.toString()}</span>
                    <br />
                    <span className={STATUS_CLASS[a.verdict]} data-testid={`agent-verdict-${a.agent.tokenId}`}>
                      {STATUS_ICON[a.verdict]} {VERDICT_TEXT[a.verdict]}
                    </span>
                  </th>
                  <td>
                    <AgentCheckList result={a} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </>
    );
  }
  return (
    <section className="card" aria-labelledby="agents-title">
      <h2 id="agents-title">OpenTab’s agents</h2>
      <p className="small">
        The checks of <code>opentab verify agents</code>, run in this browser with the CLI’s own code: each agent is in the registry (both
        registries’ module refs checked first), Active, with an agentWallet that is not its owner; its card hashes to the on-chain
        metadata_hash; the hosted check-badge finds its badge valid; and its card signature verifies with a key its owner bound in CIS-8 (strict for an agent listed with{' '}
        <code>cardSigned</code>: its card fails unsigned). Each check says where it was read. Each agent’s endpoints, signer and links are on <Link to="/agents">/agents</Link>.
      </p>
      {body}
    </section>
  );
}

const RUN_KIND_TEXT: Readonly<Record<EvidenceIndex['records'][number]['kind'], string>> = {
  hosted: 'hosted agents, not CI',
  default: 'CI golden path',
  extended: 'CI golden path with optional legs',
  repair: 'CI badge repair bought from Notary',
  ops: 'CI contract operations',
  evm: 'CI line on an EVM session key',
  kill: 'CI kill switch: closeLine, then the next call refused',
};

/** The run records the server publishes next to the configured bundle (`index.json`), newest first. */
function RunRecords({ index, current }: { index: EvidenceIndex; current: string | null }) {
  if (index.records.length === 0) return null;
  return (
    <section className="card" aria-labelledby="runs-title">
      <h2 id="runs-title">Run records</h2>
      <p className="small">
        Recorded runs on testnet, newest first. A hosted record is the deployed agents’ own activity on lines their owners opened, not
        CI; it is the one shown by default. A default-path record is a run of the CI golden path without optional legs, the path the
        nightly workflow runs; an extended record adds optional legs (a rejected openLine, a cap step, a DRP-1 anchor). A repair record is
        a CI agent’s badge repair paid to Notary and pinned with setAgentURI. A contract-operations record runs, on CI accounts and lines,
        the bureau entrypoints the golden path does not call (closeLine, pruneExpired, raiseLimit, closeTab). Each record’s own label says
        how it ran and what in it is CI-flagged or staged.
      </p>
      <ul className="runs" data-testid="run-records">
        {index.records.map((r) => (
          <li key={r.id} aria-current={r.id === current ? 'true' : undefined}>
            <Link to={`/verify/${r.id}`} className="mono">
              {r.id}
            </Link>{' '}
            ({RUN_KIND_TEXT[r.kind]}
            {r.id === index.latest ? ', the latest' : ''})
          </li>
        ))}
      </ul>
    </section>
  );
}

async function loadIndex(fetchEvidence: (url: string) => Promise<string>, evidenceUrl: string): Promise<EvidenceIndex | null> {
  try {
    return evidenceIndexSchema.parse(JSON.parse(await fetchEvidence(evidenceIndexUrl(evidenceUrl))));
  } catch {
    // No list next to this bundle (another host, or an older server): the page shows the bundle alone.
    return null;
  }
}

export function VerifyPage({ run = null }: { run?: string | null }) {
  useTitle('Verify the demo');
  const services = useServices();
  const evidenceUrl = services.config.evidenceUrl;
  const runValid = run === null || isEvidenceId(run);
  /** The bundle to load: the configured one, or the run record `/verify/<id>` names. */
  const source = run === null ? evidenceUrl : runValid && evidenceUrl !== null ? evidenceRecordUrl(evidenceUrl, run) : null;
  const published = useAsync(async () => (source === null ? null : parseBundle(await services.fetchEvidence(source))), [source]);
  const index = useAsync(async () => (evidenceUrl === null ? null : loadIndex(services.fetchEvidence, evidenceUrl)), [evidenceUrl]);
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
  const shownRun = local === null && published.status === 'ready' && published.data !== null ? published.data.runId : null;

  return (
    <>
      <h1>Verify this demo</h1>
      <WatchLive />
      <VerifySummary />
      <p className="lead">
        Every transaction of the recorded run links to CCDExplorer and is matched against the events and values the indexer decoded. What
        the indexer does not report (an expected rejection and its reject code, a ladder step or none, a DRP-1 anchor and its root, a
        payment to an agent’s registry wallet, a setAgentURI pin) is read from a Concordium node and checked with the same rules as{' '}
        <code>opentab verify demo</code>. Each line the record lists is re-derived from its openLine on the node with the CLI’s own{' '}
        <code>verifyLine</code>, which verifies the signature of its eligibility attestation and that its attestor is allow-listed. When the
        record carries receipt logs (the CI golden-path records and the hosted records from 28 Nov 2026 on do; the repair and
        contract-operation records, and the hosted records of 25 and 26 Nov 2026, do not), every
        voucher and receipt in them, up to {formatCount(String(MAX_BROWSER_SIGNATURES))} signed messages a record, is re-verified in this
        browser with @opentab/codec, which matches the contract byte for byte on its golden vectors, under the same receipt rules as{' '}
        <code>opentab verify receipts</code>, and each log’s keys are matched against the tab and line the indexer reports.{' '}
        <code>opentab verify demo</code> checks more: each tab’s agreement, each settlement’s close voucher and transfer, each default
        report’s vouchers and the registry events. Each record below gives one verdict for what this page checked, and says what it
        leaves to <code>opentab verify demo</code>.
      </p>
      <div className="card">
        <label htmlFor="bundle-file">Check another evidence bundle (JSON file)</label>
        <input id="bundle-file" type="file" accept="application/json,.json" onChange={(e) => void onFile(e)} />
        {local === null ? null : <p className="muted small">Showing {local.name}.</p>}
        {fileError === null ? null : <ErrorNotice error={fileError} />}
      </div>
      {local === null && run !== null && !runValid ? <ErrorNotice error={new BundleError('This link does not name a run record.')} /> : null}
      {local === null && run !== null && runValid && evidenceUrl !== null ? (
        <p className="muted small" data-testid="run-showing">
          Showing run record {run}.
        </p>
      ) : null}
      {local === null && runValid && evidenceUrl === null ? <Notice tone="info" title="No evidence bundle is published for this deployment yet." /> : null}
      {local === null && published.status === 'loading' && source !== null ? <Loading what="the evidence bundle" /> : null}
      {local === null && published.status === 'error' ? <ErrorNotice error={published.error} onRetry={published.reload} /> : null}
      {index.status === 'ready' && index.data !== null ? <RunRecords index={index.data} current={shownRun} /> : null}
      <BureauModuleSection />
      <OpenTabAgentsSection />
      <TryToBreakItSection />
      {bundle === null ? null : <BundleReport bundle={bundle} />}
    </>
  );
}
