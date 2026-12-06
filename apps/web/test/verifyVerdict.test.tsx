// @vitest-environment jsdom
/**
 * /verify's verdicts: the transaction rows summed up, one verdict for the whole record (so a green
 * summary can never sit above a failing row), the record's bureau against the deployed one, and the
 * signatures checked a chunk at a time so the page is not held still while they run.
 */
import { screen, waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { TxDetail } from '../src/api/indexer.js';
import { type BundleSignature, checkSignaturesInChunks, parseBundle, type SignatureCheck } from '../src/lib/bundle.js';
import { ApiError } from '../src/lib/http.js';
import { recordVerdict, txSummary } from '../src/pages/VerifyPage.js';
import { bundleJson, bundleWithCalls, OPEN_TAB_TX, receipt, SETTLE_TX, voucher } from './bundles.js';
import { fakeServices, OWNER, SPONSOR } from './fakes.js';
import { renderAt } from './render.js';
import { tabAndLine } from './tabAndLine.js';

const tx = (hash: string, kind: string): TxDetail => ({
  hash,
  blockHeight: '99',
  at: '2026-11-19T11:00:00Z',
  sender: OWNER,
  sponsor: SPONSOR,
  costMicroCcd: '2500',
  costEurMicro: '50',
  events: [{ contract: '<13064,0>', kind, data: { tabId: '3' } }],
  transfers: [{ from: '<13064,0>', to: OWNER, amountMicroCcd: '40000' }],
});

function services(text = JSON.stringify(bundleJson())) {
  const s = fakeServices();
  s.evidence.set('/evidence/demo.json', text);
  s.indexer.txs.set(OPEN_TAB_TX, tx(OPEN_TAB_TX, 'TabOpened'));
  s.indexer.txs.set(SETTLE_TX, tx(SETTLE_TX, 'TabSettled'));
  const log = bundleJson().receipts[0]!;
  const { tab, line } = tabAndLine(log.buyerKey, log.sellerKey);
  s.indexer.tabs.set('3', tab);
  s.indexer.lines.set('1', line);
  return s;
}

const text = (id: string): string => screen.getByTestId(id).textContent ?? '';

describe('/verify: one verdict for the record', () => {
  it('passes a record whose every check passes, and says what it leaves to verify demo', async () => {
    renderAt('/verify', services());
    await waitFor(() => expect(text('record-verdict')).toBe('✓ Every check this page runs on this record passes. What it leaves to opentab verify demo is listed below.'));
    expect(text('tx-summary')).toBe('✓ All 2 transactions are on chain as the record expects.');
    expect(screen.getByTestId('record-verdict').className).toContain('status-ok');
  });

  it('fails the record when a transaction row fails, though the signatures and receipt logs pass', async () => {
    const s = services();
    s.indexer.txs.delete(OPEN_TAB_TX);
    renderAt('/verify', s);
    await waitFor(() => expect(text('tx-summary')).toBe('✗ 1 of 2 transactions fails a check.'));
    await waitFor(() => expect(text('signature-summary')).toBe('✓ All 2 voucher and receipt signatures verify in this browser.'));
    await waitFor(() => expect(text('receipts-summary')).toBe('✓ Every receipt log follows the rules.'));
    await waitFor(() => expect(text('record-verdict')).toBe('✗ This record does not pass on this page: see the checks marked ✗ below.'));
    expect(screen.getByTestId('record-verdict').className).toContain('status-bad');
  });

  it('says a record could not be checked in full when the indexer does not answer, without failing it', async () => {
    const s = services();
    s.indexer.tx = async () => {
      throw new ApiError(0, 'network_error', 'The service could not be reached.');
    };
    renderAt('/verify', s);
    await waitFor(() => expect(text('tx-summary')).toBe('! 2 of 2 transactions could not be checked in full; none fails a check.'));
    await waitFor(() => expect(text('record-verdict')).toBe('! Nothing this page checked fails, but some checks could not run: see the items marked ! below.'));
  });

  it('fails a record that names another bureau than the deployed one', async () => {
    const b = { ...bundleJson(), bureau: '<99,0>' };
    renderAt('/verify', services(JSON.stringify(b)));
    await screen.findByTestId('bureau-summary');
    expect(text('bureau-summary')).toMatch(/^✗ The record names bureau <99,0>, not tab_bureau <13064,0> of docs\/deployments\/testnet.json/);
    await waitFor(() => expect(text('record-verdict')).toMatch(/^✗ /));
  });

  it('counts a record without receipt logs as neither a pass nor a gap for its signatures', () => {
    expect(recordVerdict(['ok', 'ok'], 0).text).toBe('✓ Every check this page runs on this record passes.');
    expect(recordVerdict(['ok', 'pending', 'unchecked'], 0).kind).toBe('pending');
    expect(recordVerdict(['unchecked', 'bad', 'pending'], 1).kind).toBe('bad');
  });

  it('names the signed messages past the page’s limit in a pass, even when nothing else is left to the CLI', () => {
    expect(recordVerdict(['ok'], 0, 1200).text).toBe(
      '✓ Every check this page runs on this record passes. It did not re-verify 1200 more signed messages past its limit: opentab verify demo checks them.',
    );
    expect(recordVerdict(['ok'], 2, 1).text).toBe(
      '✓ Every check this page runs on this record passes. It did not re-verify 1 more signed message past its limit: opentab verify demo checks it. What it leaves to opentab verify demo is listed below.',
    );
    expect(recordVerdict(['bad'], 0, 1200).text).toMatch(/^✗ /);
  });

  it('sums the transaction rows', () => {
    expect(txSummary(['ok']).text).toBe('✓ The transaction is on chain as the record expects.');
    expect(txSummary(['ok', 'bad', 'bad']).text).toBe('✗ 2 of 3 transactions fail a check.');
    expect(txSummary(['ok', 'pending']).kind).toBe('pending');
    expect(txSummary([]).kind).toBe('unchecked');
  });
});

describe('/verify: signatures a chunk at a time', () => {
  const signatures = (n: number) => {
    const b = parseBundle(JSON.stringify(bundleWithCalls(Array.from({ length: Math.ceil(n / 2) }, () => [voucher, receipt] as const))));
    return { ...b, signatures: b.signatures.slice(0, n) as BundleSignature[] };
  };

  it('checks in chunks, each in its own task, and reports after each', () => {
    const tasks: (() => void)[] = [];
    const progress: [number, boolean][] = [];
    checkSignaturesInChunks(signatures(5), (checks: readonly SignatureCheck[], done) => progress.push([checks.length, done]), {
      chunk: 2,
      schedule: (task) => {
        tasks.push(task);
        return () => undefined;
      },
    });
    // Nothing is checked while the page renders: the first chunk waits for its own task.
    expect(progress).toEqual([]);
    while (tasks.length > 0) tasks.shift()!();
    expect(progress).toEqual([
      [2, false],
      [4, false],
      [5, true],
    ]);
  });

  it('stops when the page leaves the record', () => {
    const tasks: (() => void)[] = [];
    const progress: number[] = [];
    const stop = checkSignaturesInChunks(signatures(4), (checks) => progress.push(checks.length), {
      chunk: 1,
      schedule: (task) => {
        tasks.push(task);
        return () => undefined;
      },
    });
    tasks.shift()!();
    stop();
    while (tasks.length > 0) tasks.shift()!();
    expect(progress).toEqual([1]);
  });

  it('reports a record without signatures as done in its first task', () => {
    const tasks: (() => void)[] = [];
    const progress: [number, boolean][] = [];
    checkSignaturesInChunks({ ...signatures(2), signatures: [] }, (checks, done) => progress.push([checks.length, done]), {
      schedule: (task) => {
        tasks.push(task);
        return () => undefined;
      },
    });
    tasks.shift()!();
    expect(progress).toEqual([[0, true]]);
  });

  it('shows the signatures as being checked, then their verdict', async () => {
    renderAt('/verify', services());
    await screen.findByTestId('signature-summary');
    expect(text('signature-summary')).toMatch(/^(Checking the voucher and receipt signatures in this browser: \d of 2…|✓ All 2 voucher and receipt signatures verify in this browser\.)$/);
    await screen.findByText('✓ All 2 voucher and receipt signatures verify in this browser.');
  });
});

describe('/verify: the bureau module, read from the node in this browser', () => {
  it('passes the verifiable build of the bureau docs/deployments/testnet.json records', async () => {
    const s = services();
    s.registry.fail = null;
    renderAt('/verify', s);
    await waitFor(() => expect(text('module-node')).toBe('✓ Read from the node in this browser: tab_bureau <13064,0> runs the verifiable build.'));
    expect(s.registry.reads).toContain('instanceModule 13064,0@last');
    expect(screen.queryByTestId('bureau-config')).toBeNull();
  });

  it('fails another module, and says so beside the indexer’s view', async () => {
    const s = services();
    s.registry.fail = null;
    s.registry.modules.set('13064,0', { moduleRef: '99'.repeat(32), name: 'init_tab_bureau' });
    renderAt('/verify', s);
    await waitFor(() => expect(text('module-node')).toMatch(/^✗ Read from the node in this browser: tab_bureau <13064,0> runs module 9{64}, not the verifiable build/));
    expect(screen.getByTestId('module-node').className).toBe('status-bad');
  });

  it('leaves it not read, never failed, when the node cannot be read or is not testnet', async () => {
    const s = services();
    renderAt('/verify', s);
    await waitFor(() => expect(text('module-node')).toBe('! Not read from the node in this browser: no registry node in this test'));
    const other = services();
    other.registry.fail = null;
    other.registry.genesisHex = 'ab'.repeat(32);
    renderAt('/verify', other);
    await waitFor(() => expect(screen.getAllByTestId('module-node').at(-1)?.textContent).toMatch(/is not on Concordium testnet$/));
  });

  it('checks the deployed bureau even when the site is configured for another one, and says so', async () => {
    const s = services();
    s.registry.fail = null;
    renderAt('/verify', { ...s, config: { ...s.config, bureauIndex: '42' } });
    await screen.findByTestId('bureau-config');
    expect(text('bureau-config')).toBe(
      '! This site’s configuration names tab_bureau <42,0>; the page checks <13064,0>, the bureau docs/deployments/testnet.json records.',
    );
    await waitFor(() => expect(text('module-node')).toMatch(/^✓ /));
  });
});
