import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { commitmentId, contractAddress, encodeVoucherV1, receiptHash, toHex } from '@opentab/codec';
import { describe, expect, it } from 'vitest';
import { BundleError, checkExpectedEvents, checkTransaction, MAX_BROWSER_SIGNATURES, MAX_BUNDLE_CHARS, needsNode, parseBundle, verifySignature } from '../src/lib/bundle.js';
import { describeFields } from '../src/lib/fields.js';
import { bundleJson, bundleWithCalls, OPEN_TAB_TX, receipt, SETTLE_TX, voucher } from './bundles.js';
import { DRP_ANCHOR, DRP_ROOT, extendedBundle, FLAGGED, REJECTED_OPEN_LINE, SETTLE_ACKED } from './extended.js';
import { ANCHOR, OWNER, SPONSOR } from './fakes.js';

const flip = (hex: string, at = 10): string => `${hex.slice(0, at)}${hex[at] === '0' ? '1' : '0'}${hex.slice(at + 1)}`;

describe('parseBundle', () => {
  it('reads an opentab-evidence/v1 bundle into the page view', () => {
    const view = parseBundle(JSON.stringify(bundleJson()));
    expect(view.bureau).toEqual({ index: '13064', subindex: '0' });
    expect(view.labels).toEqual(['STAGED: Lapse is a team-owned defaulter']);
    expect(view.transactions).toEqual([
      { hash: OPEN_TAB_TX, kind: 'openTab', label: 'Scout opens a tab with Meter', expectEvents: [{ contract: '<13064,0>', kind: 'TabOpened' }], expect: null },
      { hash: SETTLE_TX, kind: 'settleTab', label: 'Scout settles cycle 0', expectEvents: [{ contract: '<13064,0>', kind: 'TabSettled' }], expect: null },
    ]);
    expect(view.signatures.map((x) => [x.label, x.kind])).toEqual([
      ['tab 3, call 1: voucher', 'VoucherV1'],
      ['tab 3, call 1: receipt', 'ReceiptV1'],
    ]);
    expect(view.omittedSignatures).toBe(0);
  });

  it('labels CI runs and expects no bureau event from registry transactions', () => {
    const b = { ...bundleJson(), run: { id: 'ci', ci: true }, transactions: [{ hash: OPEN_TAB_TX, kind: 'registerAgent' }] };
    const view = parseBundle(JSON.stringify(b));
    expect(view.labels).toEqual(['CI run: lines opened with the flagged CI attestor (excluded from metrics)']);
    expect(view.transactions).toEqual([{ hash: OPEN_TAB_TX, kind: 'registerAgent', label: 'registerAgent', expectEvents: [], expect: null }]);
  });

  it('labels a partial record first, with where its run stopped', () => {
    const b = { ...bundleJson(), run: { id: 'ops', label: 'CI contract operations', ci: true, partial: { stoppedIn: 'raise-limit', reason: 'raiseLimit dry run rejected' } } };
    const view = parseBundle(JSON.stringify(b));
    expect(view.labels).toEqual([
      'PARTIAL record: the run stopped in raise-limit (raiseLimit dry run rejected); it lists only what went out until then',
      'CI contract operations',
      'CI run: lines opened with the flagged CI attestor (excluded from metrics)',
    ]);
  });

  it('reads the committed hosted record: labelled hosted, not CI, every bureau transaction with its event', () => {
    const text = readFileSync(join(import.meta.dirname, '..', '..', '..', 'e2e', 'runs', '2026-11-25-hosted-203920Z.json'), 'utf8');
    const view = parseBundle(text);
    expect(view.runId).toBe('2026-11-25-hosted-203920Z');
    expect(view.labels).toHaveLength(1);
    expect(view.labels[0]).toMatch(/^HOSTED \(not CI\): /);
    expect(view.labels[0]).toContain('STAGED');
    expect(view.receiptLogs).toEqual([]);
    const events = (kind: string): string[] => view.transactions.filter((t) => t.kind === kind).flatMap((t) => t.expectEvents.map((e) => e.kind));
    expect(events('openLine')).toEqual(['LineOpened', 'LineOpened']);
    expect(events('openTab')).toEqual(['TabOpened', 'TabOpened', 'TabOpened']);
    expect(events('settleTab')).toEqual(Array(5).fill('TabSettled'));
    expect(events('reportDefault')).toEqual(['DefaultReported']);
    expect(events('closeTab')).toEqual(['TabClosed']);
    expect(view.transactions.filter((t) => t.kind === 'anchorVRA' || t.kind === 'anchorVAA')).toHaveLength(4);
    // Every transaction states who sent it; the browser checks it against the indexer.
    expect(view.transactions.every((t) => t.expect?.sender !== undefined)).toBe(true);
    expect(view.transactions.filter(needsNode)).toEqual([]);
  });

  it('checks at most MAX_BROWSER_SIGNATURES messages and counts the rest', () => {
    const b = bundleJson();
    const call = b.receipts[0]!.calls[0]!;
    const many = { ...b, receipts: [{ ...b.receipts[0]!, calls: Array.from({ length: MAX_BROWSER_SIGNATURES / 2 + 3 }, () => call) }] };
    const view = parseBundle(JSON.stringify(many));
    expect(view.signatures).toHaveLength(MAX_BROWSER_SIGNATURES);
    expect(view.omittedSignatures).toBe(6);
  });

  it.each([
    ['not JSON', '{'],
    ['another network', JSON.stringify({ ...bundleJson(), network: 'mainnet' })],
    ['another genesis', JSON.stringify({ ...bundleJson(), genesis: 'ab'.repeat(32) })],
    ['another format', JSON.stringify({ ...bundleJson(), format: 'opentab-evidence/v2' })],
    ['a short receipt signature', JSON.stringify({ ...bundleJson(), receipts: [{ ...bundleJson().receipts[0], calls: [{ ...bundleJson().receipts[0]!.calls[0], receiptSig: 'ab' }] }] })],
    ['a bad transaction hash', JSON.stringify({ ...bundleJson(), transactions: [{ hash: 'xyz', kind: 'openTab' }] })],
    ['an unknown transaction kind', JSON.stringify({ ...bundleJson(), transactions: [{ hash: OPEN_TAB_TX, kind: 'mint' }] })],
    ['an unknown field', JSON.stringify({ ...bundleJson(), signatures: [] })],
  ])('refuses %s', (_n, text) => {
    expect(() => parseBundle(text)).toThrow(BundleError);
  });

  it('refuses an oversized file before parsing it', () => {
    expect(() => parseBundle(' '.repeat(MAX_BUNDLE_CHARS + 1))).toThrow(/too large/);
  });
});

describe('verifySignature', () => {
  const bundle = parseBundle(JSON.stringify(bundleJson()));

  it('verifies vouchers and receipts and decodes their fields', () => {
    for (const s of bundle.signatures) {
      const c = verifySignature(s, bundle);
      expect(c.status).toBe('valid');
    }
    const fields = verifySignature(bundle.signatures[0]!, bundle).fields;
    expect(fields).toContainEqual(['tabId', '3']);
    expect(fields).toContainEqual(['bureau', `<${bundle.bureau.index},0>`]);
  });

  it('marks a tampered signature as failed', () => {
    const s = bundle.signatures[0]!;
    expect(verifySignature({ ...s, signature: flip(s.signature) }, bundle).status).toBe('invalid');
  });

  it('marks tampered bytes or another key as failed', () => {
    const s = bundle.signatures[0]!;
    const changed = toHex(encodeVoucherV1({ ...voucher, maxPrice: voucher.maxPrice + 1n }));
    expect(verifySignature({ ...s, message: changed }, bundle).status).toBe('invalid');
    expect(verifySignature({ ...s, publicKey: bundle.signatures[1]!.publicKey }, bundle).status).toBe('invalid');
  });

  it('marks bytes of another kind as malformed', () => {
    const s = bundle.signatures[0]!;
    expect(verifySignature({ ...s, kind: 'ReceiptV1' }, bundle).status).toBe('malformed');
    expect(verifySignature({ ...s, message: s.message.slice(0, -2) }, bundle).status).toBe('malformed');
  });

  it('marks a message for another bureau', () => {
    const other = toHex(encodeVoucherV1({ ...voucher, bureau: contractAddress(1n, 0n) }));
    expect(verifySignature({ ...bundle.signatures[0]!, message: other }, bundle).status).toBe('wrong_domain');
  });
});

describe('receipt log rules (the same rules as `opentab verify receipts --offline`)', () => {
  it('passes the honest log', () => {
    const view = parseBundle(JSON.stringify(bundleJson()));
    expect(view.receiptLogs).toEqual([{ tabId: '3', buyerKey: bundleJson().receipts[0]!.buyerKey, sellerKey: bundleJson().receipts[0]!.sellerKey, calls: 1, problems: [] }]);
  });

  it('fails a validly signed receipt that charges more than the voucher allows', () => {
    const over = { ...receipt, charged: voucher.maxPrice + 1n, chargedCumulative: voucher.maxPrice + 1n };
    const view = parseBundle(JSON.stringify(bundleWithCalls([[voucher, over]])));
    // Every signature is genuine, so a signature-only check passes this log.
    expect(view.signatures.map((s) => verifySignature(s, view).status)).toEqual(['valid', 'valid']);
    expect(view.receiptLogs[0]!.problems).toEqual([expect.stringMatching(/call 1: charged 50001 over max_price 50000/)]);
  });

  it('fails a receipt that answers another voucher, a voucher for another tab, and a broken lane chain', () => {
    const other = { ...voucher, requestHash: new Uint8Array(32).fill(9) };
    const wrongAnswer = parseBundle(JSON.stringify(bundleWithCalls([[voucher, { ...receipt, voucherHash: commitmentId(other) }]])));
    expect(wrongAnswer.receiptLogs[0]!.problems).toContainEqual(expect.stringMatching(/does not answer this voucher/));

    const otherTab = { ...voucher, tabId: 4n };
    const wrongTab = parseBundle(JSON.stringify(bundleWithCalls([[otherTab, { ...receipt, tabId: 4n, voucherHash: commitmentId(otherTab) }]])));
    expect(wrongTab.receiptLogs[0]!.problems).toContainEqual(expect.stringMatching(/names another network, bureau or tab/));

    const second = { ...voucher, seq: 3n, ackedCumulative: receipt.chargedCumulative, prevReceiptHash: receiptHash(receipt) };
    const gap = parseBundle(
      JSON.stringify(bundleWithCalls([[voucher, receipt], [second, { ...receipt, seq: 3n, voucherHash: commitmentId(second), chargedCumulative: receipt.chargedCumulative + 1n, charged: 1n }]])),
    );
    expect(gap.receiptLogs[0]!.problems).toContainEqual(expect.stringMatching(/lane 0 seq 3, expected 2/));
  });
});

describe('checkTransaction', () => {
  const tx = {
    hash: 'f6'.repeat(32),
    blockHeight: '1',
    at: '2026-11-19T11:00:00Z',
    sender: OWNER,
    sponsor: null,
    costMicroCcd: '1',
    costEurMicro: null,
    events: [{ contract: '<13064,0>', kind: 'TabSettled', data: { tabId: '3' } }],
    transfers: [{ from: '<13064,0>', to: OWNER, amountMicroCcd: '40000' }],
  };
  const item = { expectEvents: [{ contract: '<13064,0>', kind: 'TabSettled' }] };

  it('passes when the expected sender, amount and tab match', () => {
    expect(checkTransaction({ ...item, expect: { sender: OWNER, amountMicroCcd: '40000', tabId: '3' } }, tx)).toEqual({ matched: true, missing: [] });
  });

  it('fails a transaction that moved another amount, came from another sender or names another tab or line', () => {
    const r = checkTransaction({ ...item, expect: { sender: SPONSOR, amountMicroCcd: '27000000', tabId: '9', lineId: '2' } }, tx);
    expect(r.matched).toBe(false);
    expect(r.missing).toEqual([`sender ${SPONSOR}`, 'amount 27000000 microCCD (moved 40000)', 'tab 9', 'line 2']);
  });
});

describe('checkExpectedEvents', () => {
  const tx = {
    hash: 'f6'.repeat(32),
    blockHeight: '1',
    at: '2026-11-19T11:00:00Z',
    sender: OWNER,
    sponsor: null,
    costMicroCcd: '1',
    costEurMicro: null,
    events: [{ contract: '<13064,0>', kind: 'TabSettled', data: {} }],
    transfers: [],
  };

  it('matches expected events and lists missing ones', () => {
    expect(checkExpectedEvents([{ contract: '<13064,0>', kind: 'TabSettled' }], tx)).toEqual({ matched: true, missing: [] });
    expect(checkExpectedEvents([], tx).matched).toBe(true);
    expect(checkExpectedEvents([{ contract: '<13064,0>', kind: 'TabOpened' }], tx)).toEqual({ matched: false, missing: ['<13064,0> TabOpened'] });
    expect(checkExpectedEvents([{ contract: 'CIS-8004', kind: 'TabSettled' }], tx).matched).toBe(false);
  });
});

describe('describeFields', () => {
  it('flattens nested values and shows account fields as addresses', () => {
    const fields = describeFields({ owner: new Uint8Array(32).fill(1), lanes: [{ seq: 2n }], flag: true, bureau: contractAddress(5n, 0n) });
    expect(fields).toEqual([
      ['owner', OWNER],
      ['lanes[0].seq', '2'],
      ['flag', 'true'],
      ['bureau', '<5,0>'],
    ]);
  });
});

describe('expectations the node checks (expect.rejectCode, expect.capStepped, anchorDRP, expect.drpRoot)', () => {
  it('expects no event of a transaction the bundle expects rejected, and keeps every expectation', () => {
    const view = parseBundle(JSON.stringify(extendedBundle()));
    const byHash = new Map(view.transactions.map((t) => [t.hash, t]));
    expect(byHash.get(REJECTED_OPEN_LINE)?.expectEvents).toEqual([]);
    expect(byHash.get(REJECTED_OPEN_LINE)?.expect).toEqual({ sender: OWNER, rejectCode: FLAGGED });
    expect(byHash.get(SETTLE_ACKED)?.expectEvents).toEqual([{ contract: '<13064,0>', kind: 'TabSettled' }]);
    expect(byHash.get(SETTLE_ACKED)?.expect?.capStepped).toBe(true);
    expect(byHash.get(DRP_ANCHOR)?.expect).toEqual({ sender: ANCHOR, drpRoot: DRP_ROOT });
    expect(view.transactions.map(needsNode)).toEqual([true, true, true, true]);
  });

  it('needs no node for transactions without such expectations', () => {
    expect(parseBundle(JSON.stringify(bundleJson())).transactions.map(needsNode)).toEqual([false, false]);
  });

  it('reads the real extended run record and picks the four entries the CLI checks against a node', () => {
    const text = readFileSync(join(import.meta.dirname, '..', '..', '..', 'e2e', 'runs', '2026-11-20-golden-path-extended-082242Z.json'), 'utf8');
    const view = parseBundle(text);
    expect(view.transactions).toHaveLength(42);
    const node = view.transactions.filter(needsNode);
    expect(node.map((t) => [t.kind, t.hash.slice(0, 8), t.expectEvents.map((e) => e.kind)])).toEqual([
      ['settleTab', '9bd2d856', ['TabSettled']],
      ['settleTab', '386fafbb', ['TabSettled']],
      ['openLine', 'fe4a699d', []],
      ['anchorDRP', '487719b4', []],
    ]);
    expect(node.map((t) => t.expect?.capStepped ?? t.expect?.rejectCode ?? t.expect?.drpRoot)).toEqual([
      false,
      true,
      -7316,
      '18331bee068449bc702137766f59caa718a5ae9d58fa6c8657447209d6d1259a',
    ]);
  });
});
