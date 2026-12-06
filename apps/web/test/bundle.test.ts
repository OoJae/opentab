import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { commitmentId, contractAddress, ed25519PublicKey, ed25519Sign, encodeExternalKeyId, encodeVoucherV1, receiptHash, toHex } from '@opentab/codec';
import { describe, expect, it } from 'vitest';
import type { TxKind } from '@useopentab/cli/bundle';
import {
  BundleError,
  type BundleTransaction,
  BUREAU_EVENTS_OF,
  checkExpectedEvents,
  checkLogKeys,
  checkTransaction,
  leftToCli,
  MAX_BROWSER_SIGNATURES,
  MAX_BUNDLE_CHARS,
  needsNode,
  parseBundle,
  verifySignature,
} from '../src/lib/bundle.js';
import { describeFields } from '../src/lib/fields.js';
import { bundleJson, bundleWithCalls, EVM_KEY_ID, evmBundleJson, OPEN_TAB_TX, receipt, SELLER_SEED, SETTLE_TX, voucher } from './bundles.js';
import { tabAndLine } from './tabAndLine.js';
import { DRP_ANCHOR, DRP_ROOT, DRP_SENDER, extendedBundle, FLAGGED, REJECTED_OPEN_LINE, SETTLE_ACKED } from './extended.js';
import { OWNER, SPONSOR } from './fakes.js';

/** What a CI run's label says: which dashboard figures leave its lines out, not that the run is out of every metric. */
const CI_LABEL = 'CI run: its lines, opened with the flagged CI attestor, are left out of the dashboard’s line, tab, settlement and default figures; its sponsored transactions are counted there as CI’s part of ours';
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
    expect(view.labels).toEqual([CI_LABEL]);
    expect(view.transactions).toEqual([{ hash: OPEN_TAB_TX, kind: 'registerAgent', label: 'registerAgent', expectEvents: [], expect: null }]);
  });

  it('labels a partial record first, with where its run stopped', () => {
    const b = { ...bundleJson(), run: { id: 'ops', label: 'CI contract operations', ci: true, partial: { stoppedIn: 'raise-limit', reason: 'raiseLimit dry run rejected' } } };
    const view = parseBundle(JSON.stringify(b));
    expect(view.partial).toEqual({ stoppedIn: 'raise-limit', reason: 'raiseLimit dry run rejected' });
    expect(parseBundle(JSON.stringify(bundleJson())).partial).toBeNull();
    expect(view.labels).toEqual([
      'PARTIAL record: the run stopped in raise-limit (raiseLimit dry run rejected); it lists only what went out until then',
      'CI contract operations',
      CI_LABEL,
    ]);
  });

  it('reads the committed hosted record: labelled hosted, not CI, every bureau transaction with its event', () => {
    const text = readFileSync(join(import.meta.dirname, '..', '..', '..', 'e2e', 'runs', '2026-11-25-hosted-203920Z.json'), 'utf8');
    const view = parseBundle(text);
    expect(view.runId).toBe('2026-11-25-hosted-203920Z');
    expect(view.labels).toHaveLength(1);
    expect(view.labels[0]).toMatch(/^HOSTED \(not CI\): /);
    expect(view.labels[0]).toContain('STAGED');
    // No receipt log, so the page checks no voucher or receipt of this record; its two lines are checked on the node.
    expect(view.receiptLogs).toEqual([]);
    expect(view.signatures).toEqual([]);
    expect(view.lines.map((l) => l.lineId)).toEqual(['3', '4']);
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
    expect(view.receiptLogs).toEqual([{ tabId: '3', buyerKey: bundleJson().receipts[0]!.buyerKey, buyerKeyId: null, sellerKey: bundleJson().receipts[0]!.sellerKey, calls: 1, problems: [] }]);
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

  it('expects resolveDefault’s DefaultCured, then FlagCleared, in that order', () => {
    const expected = [
      { contract: '<13064,0>', kind: 'DefaultCured' },
      { contract: '<13064,0>', kind: 'FlagCleared' },
    ];
    const logged = (...kinds: string[]) => ({ ...tx, events: kinds.map((kind) => ({ contract: '<13064,0>', kind, data: {} })) });
    expect(checkExpectedEvents(expected, logged('DefaultCured', 'FlagCleared'))).toEqual({ matched: true, missing: [] });
    expect(checkExpectedEvents(expected, logged('FlagCleared', 'DefaultCured'))).toEqual({ matched: false, missing: ['<13064,0> FlagCleared (out of order)'] });
    expect(checkExpectedEvents(expected, logged('FlagCleared'))).toEqual({ matched: false, missing: ['<13064,0> DefaultCured'] });
    expect(checkExpectedEvents(expected, logged('DefaultCured'))).toEqual({ matched: false, missing: ['<13064,0> FlagCleared'] });
  });
});

describe('the bureau events of each kind', () => {
  // Every kind the CLI verify kit re-derives from the chain logs these, in this order (contracts/tab_bureau/src/contract.rs).
  it('expects FlagCleared of clearFlag and DefaultCured then FlagCleared of resolveDefault, as the CLI does', () => {
    const b = {
      ...bundleJson(),
      transactions: [
        { hash: 'c1'.repeat(32), kind: 'clearFlag', expect: { sender: OWNER } },
        { hash: 'c2'.repeat(32), kind: 'resolveDefault', expect: { sender: OWNER, tabId: '9' } },
        { hash: 'c3'.repeat(32), kind: 'raiseLimit' },
        { hash: 'c4'.repeat(32), kind: 'pruneExpired' },
      ],
    };
    const view = parseBundle(JSON.stringify(b));
    expect(view.transactions.map((t) => [t.kind, t.expectEvents.map((e) => `${e.contract} ${e.kind}`)])).toEqual([
      ['clearFlag', ['<13064,0> FlagCleared']],
      ['resolveDefault', ['<13064,0> DefaultCured', '<13064,0> FlagCleared']],
      ['raiseLimit', []],
      ['pruneExpired', []],
    ]);
    // An admin call rejected on chain logs nothing, so nothing is expected of it.
    const rejected = parseBundle(JSON.stringify({ ...bundleJson(), transactions: [{ hash: 'c5'.repeat(32), kind: 'resolveDefault', expect: { rejectCode: -7301 } }] }));
    expect(rejected.transactions[0]?.expectEvents).toEqual([]);
    expect(BUREAU_EVENTS_OF.clearFlag).toEqual(['FlagCleared']);
    expect(BUREAU_EVENTS_OF.resolveDefault).toEqual(['DefaultCured', 'FlagCleared']);
  });

  it('passes a resolveDefault whose events the indexer decoded in log order, with its tab', () => {
    const view = parseBundle(JSON.stringify({ ...bundleJson(), transactions: [{ hash: 'c2'.repeat(32), kind: 'resolveDefault', expect: { sender: OWNER, tabId: '9' } }] }));
    const item = view.transactions[0]!;
    const tx = {
      hash: 'c2'.repeat(32),
      blockHeight: '1',
      at: '2026-11-26T10:00:00Z',
      sender: OWNER,
      sponsor: null,
      costMicroCcd: '1',
      costEurMicro: null,
      events: [
        { contract: '<13064,0>', kind: 'DefaultCured', data: { tabId: '9' } },
        { contract: '<13064,0>', kind: 'FlagCleared', data: { evidenceHash: 'ab'.repeat(32) } },
      ],
      transfers: [],
    };
    expect(checkTransaction(item, tx)).toEqual({ matched: true, missing: [] });
    expect(checkTransaction(item, { ...tx, events: [tx.events[0]!] })).toEqual({ matched: false, missing: ['<13064,0> FlagCleared'] });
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
    expect(byHash.get(DRP_ANCHOR)?.expect).toEqual({ sender: DRP_SENDER, drpRoot: DRP_ROOT });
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

describe('leftToCli: what the page leaves to opentab verify demo', () => {
  const OPEN = 'a1'.repeat(32);
  const t = (kind: TxKind, expect: BundleTransaction['expect'] = null, hash = `${kind}-tx`): Pick<BundleTransaction, 'hash' | 'kind' | 'expect'> => ({ hash, kind, expect });
  const runsDir = join(import.meta.dirname, '..', '..', '..', 'e2e', 'runs');
  const record = (id: string) => parseBundle(readFileSync(join(runsDir, `${id}.json`), 'utf8'));
  const UNLISTED_LINE = 'each openLine the record does not list as a line, with its attestation and anchors';
  const ANCHORS = 'each CCDVRA and CCDVAA anchor: a RegisterData from the verifier’s anchor account that decodes';

  it('names the kind checks of the kinds the bundle has, in a fixed order', () => {
    expect(leftToCli([], [])).toEqual([]);
    // A listed line (and so its anchors), exact payments and the event-only kinds are checked here: nothing is left over.
    expect(leftToCli([t('openLine', null, OPEN), t('anchorVRA'), t('anchorVAA'), t('exactPayment'), t('registerSeller'), t('closeTab')], [{ openTx: OPEN }])).toEqual([]);
    expect(leftToCli([t('settleTab'), t('openTab'), t('reportDefault'), t('registerAgent'), t('setAgentWallet'), t('clearFlag')], [])).toEqual([
      'each tab’s agreement and both its signatures',
      'each settlement’s close voucher, its one transfer to the seller and the bureau’s balance after it',
      'each default report’s vouchers, which re-prove the default',
      'the registry event of each registerAgent, setAgentWallet',
      'the bureau views before and after each clearFlag',
    ]);
  });

  it('counts an openLine as checked only when the record lists its line, and anchors only alongside listed lines', () => {
    // The record lists another line: this openLine's line, attestation and anchors are not checked here.
    expect(leftToCli([t('openLine', null, OPEN), t('anchorVRA'), t('anchorVAA')], [{ openTx: 'b2'.repeat(32) }])).toEqual([UNLISTED_LINE, ANCHORS]);
    // No line listed at all: the openLine and the anchors are left to verify demo.
    expect(leftToCli([t('openLine', null, OPEN), t('anchorVRA')], [])).toEqual([UNLISTED_LINE, ANCHORS]);
    // Anchors without any line to name them, or more of a kind than the listed lines can name.
    expect(leftToCli([t('anchorVAA')], [])).toEqual([ANCHORS]);
    expect(leftToCli([t('openLine', null, OPEN), t('anchorVRA', null, 'c3'.repeat(32)), t('anchorVRA', null, 'd4'.repeat(32))], [{ openTx: OPEN }])).toEqual([ANCHORS]);
    // A rejected openLine has no line to list; its own anchors would be surplus too.
    expect(leftToCli([t('openLine', { rejectCode: -7316 }), t('anchorVRA'), t('anchorVAA')], [])).toEqual([ANCHORS]);
  });

  it('leaves out what the node checks here: an expected rejection, a setAgentURI pin', () => {
    expect(leftToCli([t('openLine', { rejectCode: -7316 }), t('settleTab', { rejectCode: -1 })], [])).toEqual([]);
    expect(leftToCli([t('setAgentURI', { agentToken: '1307', agentUri: 'https://x.example/c.json' })], [])).toEqual([]);
    expect(leftToCli([t('setAgentURI')], [])).toEqual(['the registry event of each setAgentURI']);
  });

  it('names what the committed records leave to verify demo', () => {
    const hosted = record('2026-11-25-hosted-203920Z');
    expect(leftToCli(hosted.transactions, hosted.lines)).toEqual([
      'each tab’s agreement and both its signatures',
      'each settlement’s close voucher, its one transfer to the seller and the bureau’s balance after it',
      'each default report’s vouchers, which re-prove the default',
    ]);
    // The repair record's two transactions (the exact payment, the setAgentURI pin) are both checked on the node.
    const repair = record('2026-11-26-notary-repair-071734Z');
    expect(leftToCli(repair.transactions, repair.lines)).toEqual([]);
    const golden = record('2026-11-26-golden-path-125152Z');
    expect(leftToCli(golden.transactions, golden.lines)).toContain('the registry event of each registerAgent, setAgentWallet, registerExternalKey');
  });

  it('says truly which committed records carry receipt logs (the text on / and /verify)', () => {
    const ids = readdirSync(runsDir)
      .filter((f) => f.endsWith('.json') && !/-euro-reconcile-\d{6}Z\.json$/.test(f))
      .map((f) => f.slice(0, -'.json'.length));
    const calls = (id: string): number => record(id).receiptLogs.reduce((n, l) => n + l.calls, 0);
    // Every golden-path record carries them, and so do the hosted records from 28 Nov 2026 on.
    for (const id of ids.filter((i) => /-golden-path-/.test(i))) expect(calls(id), id).toBeGreaterThan(0);
    const hosted = ids.filter((i) => /-hosted-/.test(i));
    for (const id of hosted.filter((i) => i >= '2026-11-28')) expect(calls(id), id).toBeGreaterThan(0);
    for (const id of hosted.filter((i) => i < '2026-11-28')) expect(record(id).receiptLogs, id).toEqual([]);
    // The repair and contract-operation records carry none.
    for (const id of ids.filter((i) => /-(notary-repair|contract-ops)-/.test(i))) expect(record(id).receiptLogs, id).toEqual([]);
  });

  it('finds every successful openLine of every committed record among its lines', () => {
    // The € reconcile records (scripts/ops/reconcile-euro.ts, opentab-euro-reconcile/v1) sit beside the run records and are not bundles.
    const ids = readdirSync(runsDir)
      .filter((f) => f.endsWith('.json') && f !== 'index.json' && !/-euro-reconcile-\d{6}Z\.json$/.test(f))
      .map((f) => f.slice(0, -'.json'.length));
    expect(ids.length).toBeGreaterThan(5);
    for (const id of ids) {
      const r = record(id);
      const left = leftToCli(r.transactions, r.lines);
      expect(left, id).not.toContain(UNLISTED_LINE);
      expect(left, id).not.toContain(ANCHORS);
    }
  });
});

describe('an EVM line’s receipt log (spec §1.2, §2.0)', () => {
  it('verifies its vouchers EIP-191 under the key id the log names, and its receipts ed25519', () => {
    const view = parseBundle(JSON.stringify(evmBundleJson()));
    expect(view.receiptLogs).toEqual([
      { tabId: '3', buyerKey: toHex(EVM_KEY_ID.publicKey), buyerKeyId: toHex(encodeExternalKeyId(EVM_KEY_ID)), sellerKey: toHex(ed25519PublicKey(SELLER_SEED)), calls: 1, problems: [] },
    ]);
    expect(view.signatures.map((s) => [s.kind, s.keyId !== null])).toEqual([
      ['VoucherV1', true],
      ['ReceiptV1', false],
    ]);
    expect(view.signatures.map((s) => verifySignature(s, view).status)).toEqual(['valid', 'valid']);
  });

  it('fails a voucher signed in the other scheme or changed, and an ed25519 log’s voucher under an EVM key id', () => {
    const view = parseBundle(JSON.stringify(evmBundleJson()));
    const v = view.signatures[0]!;
    const edSig = toHex(ed25519Sign(Buffer.from(v.message, 'hex'), new Uint8Array(32).fill(0x45)));
    expect(verifySignature({ ...v, signature: edSig }, view).status).toBe('invalid');
    expect(verifySignature({ ...v, signature: flip(v.signature) }, view).status).toBe('invalid');
    expect(verifySignature({ ...v, keyId: 'zz' }, view).status).toBe('invalid');
    const ed = parseBundle(JSON.stringify(bundleJson()));
    expect(verifySignature({ ...ed.signatures[0]!, keyId: v.keyId }, ed).status).toBe('invalid');
  });

  it('refuses a log that names an EVM key without its key id', () => {
    const b = evmBundleJson();
    const { buyerKeyId: _, ...bare } = b.receipts[0]!;
    expect(() => parseBundle(JSON.stringify({ ...b, receipts: [bare] }))).toThrow();
  });

  it('matches the key id against the line the indexer reports: the key, then its namespace and type', () => {
    const view = parseBundle(JSON.stringify(evmBundleJson())).receiptLogs[0]!;
    const sellerKey = toHex(ed25519PublicKey(SELLER_SEED));
    const { tab, line } = tabAndLine(toHex(EVM_KEY_ID.publicKey), sellerKey);
    const pinned = { ...line, view: { ...line.view, sessionKey: { namespace: EVM_KEY_ID.namespace, keyType: EVM_KEY_ID.keyType, publicKey: toHex(EVM_KEY_ID.publicKey) } } };
    expect(checkLogKeys(view, tab, pinned)).toEqual([]);
    const otherChain = { ...pinned, view: { ...pinned.view, sessionKey: { ...pinned.view.sessionKey, namespace: 'eip155:1' } } };
    expect(checkLogKeys(view, tab, otherChain)).toEqual(['the buyer key id names eip155:84532 / secp256k1-compressed; line 1 pins eip155:1 / secp256k1-compressed']);
    const otherKey = tabAndLine('02'.padEnd(66, '1'), sellerKey);
    expect(checkLogKeys(view, otherKey.tab, otherKey.line)).toEqual(['the buyer key is not line 1’s session key']);
  });
});
