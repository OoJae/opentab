// @vitest-environment jsdom
/**
 * `/verify` says only what it checks of each record: each line the record lists is re-derived on the
 * node with the CLI's `verifyLine` (the attestation's signature and attestor, its anchors, the stored
 * line); a record without receipt logs, like the hosted one, has no voucher or receipt to check and
 * says so; and the page names what it leaves to `opentab verify demo`.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { signatureVerdict } from '../src/pages/VerifyPage.js';
import { bundleJson } from './bundles.js';
import { fakeServices, type FakeServices } from './fakes.js';
import { LINE_OPEN, LINE_VAA, LINE_VRA, type LineWorldOptions, setLine } from './lineWorld.js';
import { renderAt } from './render.js';

const NO_RECEIPTS = '! This record carries no receipt log, so no voucher or receipt signature is checked here.';

/** A record that lists line 3, opened by its one transaction, and carries no receipt log (as a hosted record). */
function services(opts: LineWorldOptions = {}): FakeServices {
  const s = fakeServices();
  const line = setLine(s.node, 3n, opts);
  const record = { ...bundleJson(), transactions: [{ hash: LINE_OPEN, kind: 'openLine' as const, label: 'openLine 3' }], lines: [line], tabs: [], receipts: [] };
  s.evidence.set('/evidence/demo.json', JSON.stringify(record));
  return s;
}

const lineText = (): string => screen.getByTestId('line-node-3').textContent ?? '';
const settled = async (): Promise<void> => {
  await waitFor(() => expect(lineText()).toMatch(/^[✓✗!]/));
};

describe('/verify: the lines a record lists', () => {
  it('re-derives a production line on the node: its attestation’s signature and attestor, its anchors, the stored line', async () => {
    const s = services();
    renderAt('/verify', s);
    await settled();
    expect(lineText()).toBe(
      '✓ the attestation’s signature verifies, by a production attestor allow-listed at the block before; its CCDVRA and CCDVAA anchors come from the verifier’s anchor account, before the line; the stored line matches its terms',
    );
    expect(screen.getByTestId('line-node-3').className).toBe('status-ok');
    expect(screen.getByRole('link', { name: 'Line 3' }).getAttribute('href')).toBe('/statement/3');
    expect(screen.getByTestId('lines-summary').textContent).toBe('✓ The line passes on the node: its attestation’s signature verifies and its attestor is allow-listed.');
    const details = within(screen.getByTestId('line-node-checks-3'));
    for (const check of ['attestation signature verifies', 'attestor is allow-listed in the bureau config', 'commitment = H(terms_hash ‖ H(attestation))', 'CCDVRA sent by the verifier’s anchor account', 'stored line matches the terms']) {
      expect(details.getByText(new RegExp(`✓ ${check.replace(/[()‖]/g, '.')}`)), check).toBeTruthy();
    }
    // Everything came from the node: the openLine, both anchors, the config at the block before, the stored line.
    expect(s.node.reads).toEqual(expect.arrayContaining([`tx ${LINE_OPEN}`, `tx ${LINE_VRA}`, `tx ${LINE_VAA}`]));
    expect(s.node.reads.some((r) => r.startsWith('view config:'))).toBe(true);
    expect(s.node.reads.some((r) => r.startsWith('view lineOf:'))).toBe(true);
  });

  it('reports a CI line as attested by the flagged CI attestor, with no identity proof anchored', async () => {
    renderAt('/verify', services({ ci: true }));
    await settled();
    expect(lineText()).toBe(
      '✓ the attestation’s signature verifies, by the flagged CI attestor allow-listed at the block before; it anchors no identity proof (a CI line); the stored line matches its terms',
    );
    // verifyLine's own facts say which metrics leave a CI line out, not "excluded from metrics".
    const details = within(screen.getByTestId('line-node-checks-3'));
    expect(details.getByText('CI attestor (flagged; the line is left out of the usage metrics)')).toBeTruthy();
    expect(details.getByText(/^none anchored: a CI line, .* \(left out of the usage metrics\)$/)).toBeTruthy();
  });

  it('fails a line whose attestation is signed by a key the bureau does not allow-list', async () => {
    renderAt('/verify', services({ signer: new Uint8Array(32).fill(0x44) }));
    await settled();
    expect(lineText()).toMatch(/^✗ attestor is allow-listed in the bureau config: [0-9a-f]{64}$/);
    expect(screen.getByTestId('line-node-3').className).toBe('status-bad');
    expect(screen.getByTestId('lines-summary').textContent).toBe('✗ 1 of 1 line fails its checks on the node.');
  });

  it('leaves a line unchecked, never failed, when the node cannot be read', async () => {
    const s = services();
    s.node.fail = new Error('UNAVAILABLE: Received HTTP status code 429');
    renderAt('/verify', s);
    await settled();
    expect(lineText()).toBe('! not checked on the node: UNAVAILABLE: Received HTTP status code 429');
    expect(screen.getByTestId('lines-summary').textContent).toBe('! 1 of 1 line could not be checked on the node.');
  });

  it('reads nothing from the node for a record that lists no line', async () => {
    const s = fakeServices();
    s.evidence.set('/evidence/demo.json', JSON.stringify(bundleJson()));
    renderAt('/verify', s);
    await screen.findByText('✓ All 2 voucher and receipt signatures verify in this browser.');
    expect(screen.queryByTestId('lines-summary')).toBeNull();
    expect(s.node.reads).toEqual([]);
  });
});

describe('/verify: what the page says it checks', () => {
  it('says which records carry receipt logs, that lines are checked on the node, and what verify demo checks more', async () => {
    renderAt('/verify', services());
    await screen.findByText(NO_RECEIPTS);
    const lead = document.querySelector('.lead')?.textContent ?? '';
    expect(lead).toContain('Each line the record lists is re-derived from its openLine on the node with the CLI’s own verifyLine');
    // The hosted records from 28 Nov 2026 on publish their receipt logs (400 calls in each); the earlier hosted ones do not.
    expect(lead).toContain(
      'When the record carries receipt logs (the CI golden-path records and the hosted records from 28 Nov 2026 on do; the repair and contract-operation records, and the hosted records of 25 and 26 Nov 2026, do not)',
    );
    expect(lead).not.toContain('the hosted, repair and contract-operation records do not');
    // The browser checks at most MAX_BROWSER_SIGNATURES of them; the lead says so.
    expect(lead).toContain('every voucher and receipt in them, up to 2,000 signed messages a record, is re-verified in this browser');
    expect(lead).toContain('opentab verify demo checks more: each tab’s agreement, each settlement’s close voucher and transfer');
    // The old claim, true only of records with receipt logs, is gone.
    expect(lead).not.toMatch(/Every voucher and receipt is re-verified/);
    expect(lead).not.toMatch(/including closes, attestations/);
    // The bundle card counts what there is to check.
    const card = within(screen.getByRole('region', { name: 'The evidence bundle' }));
    expect(card.getByText('Lines').nextSibling?.textContent).toBe('1');
    expect(card.getByText('Receipt logs').nextSibling?.textContent).toBe('0');
    expect(card.getByText('Signed messages').nextSibling?.textContent).toBe('0');
  });
});

describe('/verify: a record without receipt logs', () => {
  it('says no voucher or receipt is checked, rather than "all 0 verify", and shows no signature table', async () => {
    renderAt('/verify', services());
    await screen.findByText(NO_RECEIPTS);
    expect(screen.getByTestId('signature-summary').className).toBe('status-warn');
    expect(screen.queryByText(/All 0/)).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Signatures' })).toBeNull();
    expect(screen.queryByTestId('receipts-summary')).toBeNull();
  });

  it('says a receipt log that holds no call has no signature to check, not that the record has no log', async () => {
    const s = fakeServices();
    const b = bundleJson();
    s.evidence.set('/evidence/demo.json', JSON.stringify({ ...b, receipts: [{ ...b.receipts[0], calls: [] }] }));
    renderAt('/verify', s);
    await screen.findByText('! This record’s receipt logs hold no call, so no voucher or receipt signature is checked here.');
    expect(screen.queryByText(NO_RECEIPTS)).toBeNull();
    const card = within(screen.getByRole('region', { name: 'The evidence bundle' }));
    expect(card.getByText('Receipt logs').nextSibling?.textContent).toBe('1');
  });

  it('reads the committed hosted record: two lines for the node, no receipt log, and what verify demo checks beyond it', async () => {
    const text = readFileSync(join(import.meta.dirname, '..', '..', '..', 'e2e', 'runs', '2026-11-25-hosted-203920Z.json'), 'utf8');
    const s = fakeServices();
    s.evidence.set('/evidence/demo.json', text);
    s.node.fail = new Error('offline');
    renderAt('/verify', s);
    await screen.findByText(NO_RECEIPTS);
    expect(screen.getByTestId('left-to-cli').textContent).toBe(
      'Not checked on this page: each tab’s agreement and both its signatures; each settlement’s close voucher, its one transfer to the seller and the bureau’s balance after it; each default report’s vouchers, which re-prove the default. opentab verify demo checks them against a node.',
    );
    await waitFor(() => expect(screen.getByTestId('lines-summary').textContent).toBe('! 2 of 2 lines could not be checked on the node.'));
    expect(screen.getByTestId('line-node-3').textContent).toBe('! not checked on the node: offline');
    expect(screen.getByTestId('line-node-4').textContent).toBe('! not checked on the node: offline');
  });
});

describe('signatureVerdict', () => {
  const valid = { status: 'valid' } as const;
  /** The two fields the verdict reads: how many receipt logs, and how many signed messages were left past the limit. */
  const view = (logs: number, omitted = 0) => ({ receiptLogs: Array.from({ length: logs }, () => ({ tabId: '3', buyerKey: '', buyerKeyId: null, sellerKey: '', calls: 1, problems: [] })), omittedSignatures: omitted });

  it('follows the receipt logs, not the signature count', () => {
    expect(signatureVerdict(view(0), [])).toEqual({ kind: 'unchecked', text: NO_RECEIPTS });
    expect(signatureVerdict(view(1), []).text).toBe('! This record’s receipt logs hold no call, so no voucher or receipt signature is checked here.');
  });

  it('says "all" only when every signed message was checked', () => {
    expect(signatureVerdict(view(1), [valid, valid])).toEqual({ kind: 'ok', text: '✓ All 2 voucher and receipt signatures verify in this browser.' });
    // Past MAX_BROWSER_SIGNATURES the rest are counted and left to verify demo.
    expect(signatureVerdict(view(1, 6), [valid, valid]).text).toBe('✓ The first 2 of 8 voucher and receipt signatures verify in this browser.');
    expect(signatureVerdict(view(1), [valid, { status: 'invalid' }])).toEqual({ kind: 'bad', text: '✗ 1 of 2 signed messages fail verification.' });
  });
});
