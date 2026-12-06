import {
  accountAddressFromBase58,
  ascii,
  type BureauEvent,
  concatBytes,
  encodeOpenLineParams,
  encodeReceiptV1,
  encodeReportDefaultParams,
  encodeSettleTabParams,
  type LineView,
  sha256,
  type TabView,
  testnetGenesis,
  toHex,
  utf8,
} from '@opentab/codec';
import { inferKind } from '@useopentab/cli';
import { evidenceBundleSchema, type ReceiptLog, type TxKind } from '@useopentab/cli/bundle';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { TxFacts } from '../src/chain.js';
import { BUREAU } from '../src/config.js';
import { explorerTx } from '../src/evidence.js';
import {
  ccdText,
  chainOrder,
  countText,
  durationText,
  HOSTED_SPEC_FORMAT,
  hostedEvidence,
  HostedEvidenceError,
  type HostedInput,
  hostedLabel,
  hostedMarkdown,
  hostedRunId,
  type HostedSpec,
  hostedSpecSchema,
  lineAnchors,
  receiptSplit,
  referencedIds,
  reportAnchorHash,
  settlementsByTab,
  stagedTokensOf,
  teamAccountNames,
} from '../src/hosted.js';

const hash = (s: string): string => toHex(sha256(utf8(s)));
const bytes = (s: string): Uint8Array => sha256(utf8(s));
const genesis = testnetGenesis();

// Team accounts (docs/provenance.md).
const O2 = '4s68H3GkZLJmAGUvjpc6oN7soAMqBTmkcxFcxPQDd5yNUXiS2X';
const W_SCOUT = '4Mv2yhiDpfZYvUvmUU8VPtXtXFuc1hPA8ErcLew8t34LFWTPgj';
const O1 = '3dEYKfpWvasEeGJyfeRPvu28exxzWgn6jiXh98QaEYPZ6CDNBG';
const W_METER = '3Wpy6RiSnkqdFnQxwNQKGa4gxwP7Yy5QsYnnChYzYN3ggHirsE';
const SPONSOR = '3DG5CPMm8SX6yFymJBs8C37ijkenDa3irdVF47pcUZ87KEkXrE';
const ANCHOR = '4HT2tWdvyiZ4TcZ6WnCWJhs8Vid8PTREVvTh597b9aTaYXMGeo';
const NAMES = new Map([
  [O2, 'O2'],
  [W_SCOUT, 'W_scout'],
  [O1, 'O1'],
  [W_METER, 'W_meter'],
  [SPONSOR, 'SPONSOR'],
  [ANCHOR, 'ANCHOR'],
]);

const T0 = 1_795_000_000_000n;

function fact(o: {
  label: string;
  height: number;
  /** Index in the block (default 0). */
  index?: number;
  sender: string;
  sponsor?: string;
  entrypoint?: string;
  amount?: bigint;
  parameter?: Uint8Array;
  events?: BureauEvent[];
  data?: Uint8Array;
  ok?: boolean;
}): TxFacts {
  const h = hash(o.label);
  return {
    hash: h,
    blockHash: hash(`block ${o.height}`),
    blockHeight: BigInt(o.height),
    txIndex: BigInt(o.index ?? 0),
    parentBlock: hash(`block ${o.height - 1}`),
    blockTime: T0 + BigInt(o.height) * 1_000n,
    type: o.ok === false ? 'failed' : o.data === undefined ? 'update' : 'registerData',
    sender: o.sender,
    sponsor: o.sponsor ?? null,
    costMicroCcd: 1_000_000n + BigInt(o.height),
    ok: o.ok ?? true,
    rejectReason: o.ok === false ? 'RejectedReceive' : null,
    rejectCode: null,
    calls:
      o.entrypoint === undefined
        ? []
        : [{ contract: BUREAU, receiveName: `tab_bureau.${o.entrypoint}`, amount: o.amount ?? 0n, parameter: o.parameter ?? new Uint8Array(), events: [] }],
    interruptedEvents: [],
    transfers: [],
    accountTransfer: null,
    registeredData: o.data ?? null,
    energy: 500n + BigInt(o.height),
    bureauEvents: o.events ?? [],
  };
}

function openLineParams(vra: Uint8Array, vaa: Uint8Array): Uint8Array {
  const owner = accountAddressFromBase58(O2);
  return encodeOpenLineParams({
    terms: {
      genesis,
      bureau: BUREAU,
      buyerToken: 1492n,
      owner,
      sessionKeyHash: bytes('session key hash'),
      lineLimit: 100_000_000n,
      perSellerMax: 25_000_000n,
      maxCycleMs: 86_400_000n,
      validUntil: T0 + 30n * 86_400_000n,
      nonce: 1n,
      expiry: T0 + 600_000n,
    },
    sessionKey: { namespace: 'ccdtab:session-v1', keyType: 'ed25519', publicKey: bytes('session key') },
    attestation: {
      genesis,
      bureau: BUREAU,
      owner,
      termsHash: bytes('terms'),
      vraTx: vra,
      vaaTx: vaa,
      statementsHash: bytes('statements'),
      tier: 0,
      subjectKey: new Uint8Array(32),
      validUntil: T0 + 30n * 86_400_000n,
    },
    attestorKey: bytes('attestor'),
    attestationSig: new Uint8Array(64).fill(3),
  });
}

function settleParams(tabId: bigint, cycle: number, lanes: readonly { lane: number; seq: bigint; charged: bigint }[]): Uint8Array {
  return encodeSettleTabParams({
    close: {
      genesis,
      bureau: BUREAU,
      tabId,
      cycle,
      lanes: lanes.map((l) => ({ lane: l.lane, seq: l.seq, chargedCumulative: l.charged, lastReceiptHash: bytes(`receipt ${tabId}/${l.lane}/${l.seq}`) })),
      total: lanes.reduce((a, l) => a + l.charged, 0n),
      issuedAt: T0,
    },
    buyerSig: new Uint8Array(64).fill(1),
    ackSig: null,
  });
}

function reportParams(tabId: bigint): Uint8Array {
  return encodeReportDefaultParams({
    tabId,
    cycle: 0,
    vouchers: [
      {
        voucher: {
          genesis,
          bureau: BUREAU,
          tabId,
          lane: 0,
          seq: 5n,
          ackedCumulative: 4_000_000n,
          maxPrice: 1_000_000n,
          requestHash: bytes('req'),
          prevReceiptHash: bytes('prev'),
          issuedAt: T0,
        },
        sig: new Uint8Array(64).fill(2),
      },
    ],
    reportSig: null,
  });
}

const VRA = fact({ label: 'vra', height: 10, sender: ANCHOR, data: utf8('a CCDVRA anchor payload') });
const VAA = fact({ label: 'vaa', height: 11, sender: ANCHOR, data: utf8('a CCDVAA anchor payload') });
const OPEN_LINE = fact({
  label: 'openLine 3',
  height: 12,
  sender: O2,
  sponsor: SPONSOR,
  entrypoint: 'openLine',
  parameter: openLineParams(bytes('vra'), bytes('vaa')),
  events: [{ type: 'LineOpened', lineId: 3n, commitment: bytes('c') }],
});
const OPEN_TAB = fact({ label: 'openTab 7', height: 13, sender: W_SCOUT, sponsor: SPONSOR, entrypoint: 'openTab', events: [{ type: 'TabOpened', tabId: 7n, lineId: 3n, sellerToken: 1494n }] });
const SETTLE_0 = fact({
  label: 'settle 7/0',
  height: 14,
  sender: W_SCOUT,
  sponsor: SPONSOR,
  entrypoint: 'settleTab',
  amount: 5_000_000n,
  parameter: settleParams(7n, 0, [
    { lane: 0, seq: 3n, charged: 3_000_000n },
    { lane: 1, seq: 2n, charged: 2_000_000n },
  ]),
  events: [{ type: 'TabSettled', tabId: 7n, cycle: 0, onTime: true, acked: true }],
});
const SETTLE_1 = fact({
  label: 'settle 7/1',
  height: 16,
  sender: W_SCOUT,
  sponsor: SPONSOR,
  entrypoint: 'settleTab',
  amount: 2_000_000n,
  parameter: settleParams(7n, 1, [
    { lane: 0, seq: 5n, charged: 5_000_000n },
    { lane: 1, seq: 2n, charged: 2_000_000n },
  ]),
  events: [{ type: 'TabSettled', tabId: 7n, cycle: 1, onTime: false, acked: false }],
});
const REPORT_HASH = bytes('the public report');
const REPORT = fact({ label: 'report anchor', height: 15, sender: W_SCOUT, data: concatBytes(ascii('OTRPT1'), REPORT_HASH) });
const OPEN_TAB_8 = fact({ label: 'openTab 8', height: 17, sender: W_SCOUT, sponsor: SPONSOR, entrypoint: 'openTab', events: [{ type: 'TabOpened', tabId: 8n, lineId: 3n, sellerToken: 1494n }] });
const DEFAULT_8 = fact({ label: 'report 8', height: 18, sender: SPONSOR, entrypoint: 'reportDefault', parameter: reportParams(8n), events: [{ type: 'DefaultReported', tabId: 8n, evidenceHash: bytes('ev') }] });
const CURE_8 = fact({
  label: 'cure 8',
  height: 19,
  sender: W_SCOUT,
  sponsor: SPONSOR,
  entrypoint: 'settleTab',
  amount: 4_000_000n,
  parameter: settleParams(8n, 2, [{ lane: 0, seq: 4n, charged: 4_000_000n }]),
  events: [
    { type: 'TabSettled', tabId: 8n, cycle: 2, onTime: false, acked: true },
    { type: 'DefaultCured', tabId: 8n },
  ],
});

const ALL = [VRA, VAA, OPEN_LINE, OPEN_TAB, SETTLE_0, REPORT, SETTLE_1, OPEN_TAB_8, DEFAULT_8, CURE_8];
const ANCHOR_KINDS = new Map<string, TxKind>([
  [VRA.hash, 'anchorVRA'],
  [VAA.hash, 'anchorVAA'],
]);
const kindOf = (tx: TxFacts): TxKind => ANCHOR_KINDS.get(tx.hash) ?? inferKind(tx);

function lineView(ci = false): LineView {
  const owner = accountAddressFromBase58(O2);
  return {
    buyerToken: 1492n,
    owner,
    buyerWallet: accountAddressFromBase58(W_SCOUT),
    sessionKey: { namespace: 'ccdtab:session-v1', keyType: 'ed25519', publicKey: bytes('session key') },
    tier: 0,
    standingKey: { kind: 'account', account: owner },
    lineLimit: 100_000_000n,
    perSellerMax: 25_000_000n,
    maxCycleMs: 86_400_000n,
    validUntil: T0 + 30n * 86_400_000n,
    openTotal: 0n,
    ci,
    status: 'Active',
    steppedBy: [],
    openTabs: [],
    termsHash: bytes('terms'),
    openedAt: T0,
  };
}

function tabView(lineId: bigint, status: TabView['status'] = 'Active'): TabView {
  return {
    lineId,
    sellerToken: 1494n,
    sellerOwner: accountAddressFromBase58(O1),
    sellerWallet: accountAddressFromBase58(W_METER),
    sellerKey: bytes('seller key'),
    limit: 20_000_000n,
    cycleMs: 1_800_000n,
    graceMs: 180_000n,
    settleWindowMs: 600_000n,
    maxLanes: 16,
    openedAt: T0,
    lanes: [],
    settledTotal: 0n,
    lastSettledCycle: null,
    lastSettledAt: null,
    lastAcked: false,
    lastOnTime: false,
    reportedTotal: 0n,
    status,
    closeRequestedAt: null,
    curedAt: null,
    agreementHash: bytes('agreement'),
  };
}

const SPEC: HostedSpec = {
  format: HOSTED_SPEC_FORMAT,
  title: 'a test day',
  agents: { '1492': 'Scout', '1494': 'Meter' },
  // Listed out of block order; the anchors are not listed (the openLine names them).
  transactions: [
    { hash: OPEN_TAB.hash },
    { hash: OPEN_LINE.hash, note: 'owner consent in Browser Wallet' },
    { hash: SETTLE_0.hash },
    { hash: REPORT.hash, note: 'Scout run r1' },
    { hash: SETTLE_1.hash },
    { hash: OPEN_TAB_8.hash },
    { hash: DEFAULT_8.hash, note: 'STAGED drill' },
    { hash: CURE_8.hash },
  ],
};

function input(over: Partial<HostedInput> = {}): HostedInput {
  return {
    spec: SPEC,
    txs: new Map(ALL.map((t) => [t.hash, t])),
    lines: new Map([[3n, lineView()]]),
    tabs: new Map([
      [7n, tabView(3n)],
      [8n, tabView(3n)],
    ]),
    accountNames: NAMES,
    genesis,
    bureau: BUREAU,
    generatedAt: '2026-11-25T21:00:00.000Z',
    kindOf,
    stagedTokens: new Set(),
    ...over,
  };
}

describe('hosted evidence helpers', () => {
  it('names a record by its newest transaction’s UTC date and time', () => {
    expect(hostedRunId(new Date('2026-11-25T20:39:20.495Z'))).toBe('2026-11-25-hosted-203920Z');
  });

  it('formats amounts, counts and durations for labels', () => {
    expect(ccdText(6_000_000n)).toBe('6 CCD');
    expect(ccdText(6_495_000n)).toBe('6.495 CCD');
    expect(ccdText(5_000n)).toBe('0.005 CCD');
    expect(countText(3573n)).toBe('3,573');
    expect(countText(950)).toBe('950');
    expect(durationText(120_000n)).toBe('2 min');
    expect(durationText(12_000n)).toBe('12 s');
    expect(durationText(3_600_000n)).toBe('1 h');
    expect(durationText(1_500n)).toBe('1500 ms');
  });

  it('reads a report anchor’s hash and nothing else', () => {
    expect(reportAnchorHash(REPORT.registeredData)).toBe(toHex(REPORT_HASH));
    expect(reportAnchorHash(utf8('OTRPT1 too short'))).toBeNull();
    expect(reportAnchorHash(concatBytes(ascii('OTDRP1'), REPORT_HASH))).toBeNull();
    expect(reportAnchorHash(null)).toBeNull();
  });

  it('finds the anchors an openLine names, and none for a CI line without a proof', () => {
    expect(lineAnchors(OPEN_LINE, BUREAU)).toEqual({ vra: VRA.hash, vaa: VAA.hash });
    const ciLine = fact({ label: 'ci line', height: 1, sender: O2, entrypoint: 'openLine', parameter: openLineParams(new Uint8Array(32), new Uint8Array(32)) });
    expect(lineAnchors(ciLine, BUREAU)).toBeNull();
    expect(lineAnchors(OPEN_TAB, BUREAU)).toBeNull();
  });

  it('lists the lines and tabs the bureau events name', () => {
    expect(referencedIds(ALL)).toEqual({ lineIds: [3n], tabIds: [7n, 8n] });
  });

  it('counts the calls each settlement proved while the settlements chain from zero', () => {
    const all = settlementsByTab(ALL, BUREAU);
    expect(all.get(7n)?.map((s) => [s.cycle, s.amount, s.calls, s.onTime, s.acked, s.cured])).toEqual([
      [0, 5_000_000n, 5n, true, true, false],
      [1, 2_000_000n, 2n, false, false, false],
    ]);
    expect(all.get(8n)?.map((s) => [s.calls, s.cured])).toEqual([[4n, true]]);
    // Without the first settlement the second does not chain: its lanes' previous seqs are unknown.
    expect(settlementsByTab([SETTLE_1], BUREAU).get(7n)?.[0]?.calls).toBeNull();
  });

  it('orders settlements by block height, then by index in the block', () => {
    expect(chainOrder({ blockHeight: 5n, txIndex: 9n }, { blockHeight: 6n, txIndex: 0n })).toBeLessThan(0);
    expect(chainOrder({ blockHeight: 6n, txIndex: 1n }, { blockHeight: 6n, txIndex: 0n })).toBeGreaterThan(0);
    expect(chainOrder({ blockHeight: 6n, txIndex: 2n }, { blockHeight: 6n, txIndex: 2n })).toBe(0);
    // Both settlements of tab 7 in one block, the later one listed first: the index puts them back in
    // the order they chain in, so both are counted.
    const first = { ...SETTLE_0, blockHeight: 20n, txIndex: 3n };
    const second = { ...SETTLE_1, blockHeight: 20n, txIndex: 4n };
    expect(settlementsByTab([second, first], BUREAU).get(7n)?.map((x) => [x.hash, x.calls])).toEqual([
      [SETTLE_0.hash, 5n],
      [SETTLE_1.hash, 2n],
    ]);
  });

  it('refuses a malformed spec', () => {
    expect(hostedSpecSchema.safeParse(SPEC).success).toBe(true);
    expect(hostedSpecSchema.safeParse({ ...SPEC, transactions: [...SPEC.transactions, { hash: OPEN_TAB.hash }] }).success).toBe(false);
    expect(hostedSpecSchema.safeParse({ ...SPEC, format: 'other' }).success).toBe(false);
    expect(hostedSpecSchema.safeParse({ ...SPEC, transactions: [{ hash: 'AB'.repeat(32) }] }).success).toBe(false);
    expect(hostedSpecSchema.safeParse({ ...SPEC, extra: 1 }).success).toBe(false);
  });
});

describe('the hosted evidence bundle', () => {
  it('is a strict opentab-evidence/v1 bundle, not CI, in block order, with the anchors and every expectation', () => {
    const { bundle, summary } = hostedEvidence(input());
    expect(evidenceBundleSchema.parse(bundle)).toEqual(bundle);
    expect(bundle.run.ci).toBe(false);
    expect(bundle.run.id).toBe(hostedRunId(new Date(Number(CURE_8.blockTime))));
    expect(bundle.run.label).toBe(
      'HOSTED (not CI): a test day; line 3 (production attestor); tabs 7, 8; 11 receipted calls settled in 3 settlements (11 CCD); 1 default reported, 1 cured',
    );
    expect(bundle.transactions.map((t) => [t.kind, t.hash])).toEqual([
      ['anchorVRA', VRA.hash],
      ['anchorVAA', VAA.hash],
      ['openLine', OPEN_LINE.hash],
      ['openTab', OPEN_TAB.hash],
      ['settleTab', SETTLE_0.hash],
      ['other', REPORT.hash],
      ['settleTab', SETTLE_1.hash],
      ['openTab', OPEN_TAB_8.hash],
      ['reportDefault', DEFAULT_8.hash],
      ['settleTab', CURE_8.hash],
    ]);
    const entry = (h: string) => bundle.transactions.find((t) => t.hash === h);
    expect(entry(VRA.hash)?.expect).toEqual({ sender: ANCHOR });
    expect(entry(OPEN_LINE.hash)?.expect).toEqual({ sender: O2, lineId: '3' });
    expect(entry(OPEN_TAB.hash)?.expect).toEqual({ sender: W_SCOUT, tabId: '7' });
    expect(entry(SETTLE_1.hash)?.expect).toEqual({ sender: W_SCOUT, tabId: '7', amountMicroCcd: '2000000' });
    expect(entry(DEFAULT_8.hash)?.expect).toEqual({ sender: SPONSOR, tabId: '8' });
    expect(bundle.lines).toEqual([{ lineId: '3', openTx: OPEN_LINE.hash }]);
    expect(bundle.tabs).toEqual([
      { tabId: '7', openTx: OPEN_TAB.hash, settlements: [SETTLE_0.hash, SETTLE_1.hash] },
      { tabId: '8', openTx: OPEN_TAB_8.hash, settlements: [CURE_8.hash] },
    ]);
    expect(bundle.receipts).toEqual([]);
    expect(summary.settledCalls).toBe(11n);
    expect(summary.settledMicroCcd).toBe(11_000_000n);
  });

  it('labels each transaction from the chain, with the spec’s note, its fee payer and its explorer link, uncut', () => {
    const { bundle, measures } = hostedEvidence(input());
    const label = (h: string): string => bundle.transactions.find((t) => t.hash === h)?.label ?? '';
    expect(label(VRA.hash)).toMatch(/^CCDVRA anchor of line 3's identity proof \| 510 NRG, fee 1\.000010 CCD paid by ANCHOR \| /);
    expect(label(OPEN_LINE.hash)).toMatch(/^owner consent in Browser Wallet: openLine 3: Scout, owner O2, T0, 100 CCD, 25 CCD a seller \| .* paid by SPONSOR \| /);
    expect(label(OPEN_TAB.hash)).toMatch(/^openTab 7, line 3: Scout with Meter, 20 CCD, 30 min cycle, 3 min grace \| /);
    expect(label(SETTLE_0.hash)).toMatch(/^settleTab 7 cycle 0: 5 CCD to W_meter, on time, acked, 5 calls \| /);
    expect(label(SETTLE_1.hash)).toMatch(/^settleTab 7 cycle 1: 2 CCD to W_meter, late, 2 calls \| /);
    expect(label(CURE_8.hash)).toMatch(/^settleTab 8 cycle 2: 4 CCD to W_meter, late, acked, DefaultCured, 4 calls \| /);
    expect(label(REPORT.hash).startsWith(`Scout run r1: report anchor: "OTRPT1" ‖ report hash ${toHex(REPORT_HASH).slice(0, 16)}… | `)).toBe(true);
    expect(label(REPORT.hash)).toContain('paid by W_scout');
    expect(label(DEFAULT_8.hash)).toMatch(/^STAGED drill: reportDefault tab 8 cycle 0: 4 CCD proven by 1 buyer voucher, sent by SPONSOR \| /);
    for (const t of bundle.transactions) {
      expect(t.label?.endsWith(explorerTx(t.hash))).toBe(true);
      expect(t.label?.length).toBeLessThanOrEqual(256);
      // The description is never cut to fit.
      const m = measures.find((x) => x.hash === t.hash);
      expect(t.label?.startsWith(`${m?.what} | `), t.label).toBe(true);
    }
  });

  it('describes a closeTab and a registerSeller', () => {
    const close = fact({ label: 'close 7', height: 30, sender: W_METER, sponsor: SPONSOR, entrypoint: 'closeTab', events: [{ type: 'TabClosed', tabId: 7n }] });
    const register = fact({ label: 'register', height: 31, sender: O1, entrypoint: 'registerSeller', events: [{ type: 'SellerRegistered', tokenId: 1494n, policyHash: bytes('policy') }] });
    const spec = { ...SPEC, transactions: [...SPEC.transactions, { hash: close.hash, note: 'after the price change' }, { hash: register.hash }] };
    const { bundle } = hostedEvidence(input({ spec, txs: new Map([...ALL, close, register].map((t) => [t.hash, t])) }));
    const entry = (h: string) => bundle.transactions.find((t) => t.hash === h);
    expect(entry(close.hash)?.label).toMatch(/^after the price change: closeTab 7 \(Scout with Meter\), sent by W_meter \| /);
    expect(entry(close.hash)?.expect).toEqual({ sender: W_METER, tabId: '7' });
    expect(entry(register.hash)?.label).toMatch(new RegExp(`^registerSeller: Meter, policy ${toHex(bytes('policy')).slice(0, 12)}… \\| .* paid by O1 \\| `));
    expect(entry(register.hash)?.expect).toEqual({ sender: O1 });
  });

  it('does not claim a call count when a tab’s settlements do not chain', () => {
    const spec = { ...SPEC, transactions: SPEC.transactions.filter((t) => t.hash !== SETTLE_0.hash) };
    const { bundle, summary } = hostedEvidence(input({ spec }));
    expect(summary.settledCalls).toBeNull();
    expect(bundle.run.label).toContain('2 settlements (6 CCD); receipted calls not counted; 1 default reported, 1 cured');
    expect(bundle.run.label).not.toContain('calls not counted settled');
    const md = hostedMarkdown(hostedEvidence(input({ spec })), { bureau: BUREAU, accountNames: NAMES, agents: SPEC.agents });
    expect(md).toContain("- Settled: 2 settlements, 6 CCD to sellers; receipted calls not counted: a tab's earlier settlement is not in the record");
    expect(bundle.transactions.find((t) => t.hash === SETTLE_1.hash)?.label).not.toMatch(/ calls \|/);
  });

  it('keeps an uncounted label within the limit at the size of a real hosted record', () => {
    // The 25 Nov 2026 hosted record (e2e/runs/2026-11-25-hosted-203920Z.json), had its calls not been countable.
    const { summary } = hostedEvidence(input());
    const label = hostedLabel({
      ...summary,
      title: '25 Nov 2026, Scout buying from Meter and the STAGED Lapse-1 default drill',
      lines: [3n, 4n].map((lineId) => ({ ...summary.lines[0]!, lineId })),
      tabs: [31n, 32n, 33n].map((tabId) => ({ ...summary.tabs[0]!, tabId })),
      settledCalls: null,
      settlementCount: 5,
      settledMicroCcd: 43_735_000n,
    });
    expect(label).toBe('HOSTED (not CI): 25 Nov 2026, Scout buying from Meter and the STAGED Lapse-1 default drill; lines 3, 4 (production attestor); tabs 31, 32, 33; 5 settlements (43.735 CCD); receipted calls not counted; 1 default reported, 1 cured');
    expect(label.length).toBeLessThanOrEqual(256);
  });

  it('refuses CI lines, failed or unread transactions, and unread views', () => {
    expect(() => hostedEvidence(input({ lines: new Map([[3n, lineView(true)]]) }))).toThrow(HostedEvidenceError);
    expect(() => hostedEvidence(input({ lines: new Map([[3n, lineView(true)]]) }))).toThrow(/flagged CI attestor/);
    const failed = fact({ label: 'failed', height: 20, sender: W_SCOUT, entrypoint: 'settleTab', ok: false });
    expect(() =>
      hostedEvidence(input({ spec: { ...SPEC, transactions: [...SPEC.transactions, { hash: failed.hash }] }, txs: new Map([...ALL, failed].map((t) => [t.hash, t])) })),
    ).toThrow(/failed on chain/);
    expect(() => hostedEvidence(input({ txs: new Map(ALL.filter((t) => t !== VRA).map((t) => [t.hash, t])) }))).toThrow(/anchor .* was not read/);
    expect(() => hostedEvidence(input({ tabs: new Map([[7n, tabView(3n)]]) }))).toThrow(/tab 8 was not read/);
  });

  it('writes a Markdown companion with every link and the re-check command', () => {
    const e = hostedEvidence(input());
    const md = hostedMarkdown(e, { bureau: BUREAU, accountNames: NAMES, agents: SPEC.agents });
    expect(md).toContain(`# Hosted activity ${e.summary.runId} (not CI)`);
    expect(md).toContain('This is not a CI run');
    for (const t of e.bundle.transactions) expect(md).toContain(explorerTx(t.hash));
    expect(md).toContain('| 3 | Scout (1492) | O2 [4s68H3Gk…](https://ccdexplorer.io/testnet/account/4s68H3GkZLJmAGUvjpc6oN7soAMqBTmkcxFcxPQDd5yNUXiS2X) | T0 | 100 CCD (25 CCD) |');
    expect(md).toContain('- Settled: 11 receipted calls in 3 settlements, 11 CCD to sellers. A close voucher proves every receipted call, charged or at 0; with no receipt log in the record, the two are not told apart here');
    expect(md).not.toContain('paid calls');
    expect(md).toContain(`| [${REPORT.hash.slice(0, 8)}…](${explorerTx(REPORT.hash)}) | \`${toHex(REPORT_HASH)}\` |`);
    expect(md).toContain(`opentab verify demo --bundle "$PWD/e2e/runs/${e.summary.runId}.json"`);
  });
});

describe('hosted evidence: a burst with its receipt log, and refusals at public gates', () => {
  const log = (tabId: string, over: Partial<ReceiptLog> = {}): ReceiptLog => ({
    format: 'opentab-receipts/v1',
    genesis: toHex(genesis),
    bureau: '<13064,0>',
    tabId,
    buyerKey: toHex(bytes('session key')),
    sellerKey: toHex(bytes('seller key')),
    calls: [],
    ...over,
  });
  const burst = {
    tabId: '7',
    buyer: 'Scout',
    wallet: W_SCOUT,
    calls: 400,
    lanes: 16,
    durationMs: 5_460,
    nonceBefore: '12',
    nonceAfter: '12',
    where: "Scout's identity, line 3 and wallet, from the operator's machine, against the hosted Meter and facilitator.",
    from: "the operator's machine",
  };
  const refusalAt = new Date(Number(DEFAULT_8.blockTime) + 2_200).toISOString();
  const refusal = {
    at: refusalAt,
    buyer: 'Lapse-3 (STAGED)',
    seller: 'Notary',
    url: 'https://notary.useopentab.com/.well-known/ccd-tab/handshake',
    status: 403,
    code: 'owner_defaulted',
    requestBody: '{"hello":{},"sig":"00"}',
    responseBody: '{"error":"owner_defaulted","message":"the line owner has an unpaid tab reported on chain"}',
    curl: "curl -sS -i -X POST --data-binary '{}' 'https://notary.useopentab.com/.well-known/ccd-tab/handshake'",
  };

  it('puts the receipt log in the bundle, and the burst and refusal in the label and Markdown', () => {
    const spec = { ...SPEC, receipts: ['scripts/evidence/x.receipts.json'], burst, refusals: [refusal] };
    const e = hostedEvidence(input({ spec, receipts: [log('7')] }));
    expect(e.bundle.receipts.map((r) => r.tabId)).toEqual(['7']);
    expect(evidenceBundleSchema.safeParse(e.bundle).success).toBe(true);
    // The label says where the burst ran, not only the companion (DOC-29).
    expect(e.bundle.run.label).toContain("; 400 calls on 16 lanes in 5.5 s from the operator's machine, wallet nonce unchanged; ");
    expect(e.summary.refusals).toEqual([{ ...refusal, afterDefaultMs: 2_200, defaultTx: DEFAULT_8.hash }]);
    const md = hostedMarkdown(e, { bureau: BUREAU, accountNames: NAMES, agents: SPEC.agents });
    expect(md).toContain('## Burst: receipted calls with no chain transaction');
    expect(md).toContain('next account nonce before / after the burst | 12 / 12 |');
    expect(md).toContain('It holds the receipt log of tab 7');
    expect(md).toContain(`Notary refused Lapse-3 (STAGED) at \`${refusal.url}\` with **403 owner_defaulted**, 2.2 s after the block of DefaultReported`);
    expect(md).toContain(refusal.curl);
    expect(md).not.toContain('It holds no receipt logs');
  });

  it('refuses a receipt log or burst of a tab the record does not open, and a log on another network or bureau', () => {
    expect(() => hostedEvidence(input({ receipts: [log('9')] }))).toThrow(/tab 9, whose openTab the record does not list/);
    expect(() => hostedEvidence(input({ receipts: [log('7', { bureau: '<1,0>' })] }))).toThrow(/names bureau/);
    expect(() => hostedEvidence(input({ receipts: [log('7', { genesis: toHex(bytes('other')) })] }))).toThrow(/another network/);
    expect(() => hostedEvidence(input({ receipts: [log('7'), log('7')] }))).toThrow(/same tab/);
    expect(() => hostedEvidence(input({ spec: { ...SPEC, burst } }))).toThrow(/has no receipt log/);
    expect(() => hostedEvidence(input({ spec: { ...SPEC, burst: { ...burst, tabId: '9' } }, receipts: [log('7')] }))).toThrow(/burst names tab 9/);
  });

  it('keeps where the burst ran, what was settled and the defaults in a label at the size of the 28 Nov record', () => {
    // scripts/evidence/hosted-2026-11-28-run.json: three lines, five tabs, 7,944 receipted calls in 11 settlements.
    const spec = { ...SPEC, receipts: ['scripts/evidence/x.receipts.json'], burst: { ...burst, durationMs: 64_515 } };
    const { summary } = hostedEvidence(input({ spec, receipts: [log('7')] }));
    const real = {
      ...summary,
      title: 'Scout burst and run; STAGED refusal',
      lines: [3n, 4n, 5n].map((lineId) => ({ ...summary.lines[0]!, lineId })),
      tabs: [33n, 35n, 46n, 47n, 48n].map((tabId) => ({ ...summary.tabs[0]!, tabId })),
      settledCalls: 7_944n,
      settlementCount: 11,
      settledMicroCcd: 43_310_000n,
    };
    const label = hostedLabel(real);
    expect(label).toBe(
      "HOSTED (not CI): Scout burst and run; STAGED refusal; 400 calls on 16 lanes in 64.5 s from the operator's machine, wallet nonce unchanged; 3 lines; 5 tabs; 7,944 receipted calls settled in 11 settlements (43.31 CCD); 1 default reported, 1 cured",
    );
    expect(label.length).toBeLessThanOrEqual(256);
    // With room, the ids stay; with a little less, their counts with the attestor.
    expect(hostedLabel({ ...real, title: 'S' })).toContain('; lines 3, 4, 5 (production attestor); tabs 33, 35, 46, 47, 48; ');
    expect(hostedLabel({ ...real, title: 'Scout burst and run' })).toContain('; 3 lines (production attestor); 5 tabs; ');
    // A title too long for the rest is cut last, after the ids are gone.
    const long = hostedLabel({ ...real, title: 'x'.repeat(120) });
    expect(long.length).toBe(256);
    expect(long).not.toContain('tabs');
    expect(long.endsWith('…')).toBe(true);
  });

  it('accepts the new spec fields only in their strict shapes', () => {
    expect(hostedSpecSchema.safeParse({ ...SPEC, burst, refusals: [refusal], receipts: ['a.json'] }).success).toBe(true);
    // Where the burst ran is required, in a few words.
    expect(hostedSpecSchema.safeParse({ ...SPEC, burst: { ...burst, from: undefined } }).success).toBe(false);
    expect(hostedSpecSchema.safeParse({ ...SPEC, burst: { ...burst, from: 'x'.repeat(33) } }).success).toBe(false);
    expect(hostedSpecSchema.safeParse({ ...SPEC, burst: { ...burst, lanes: 17 } }).success).toBe(false);
    expect(hostedSpecSchema.safeParse({ ...SPEC, refusals: [{ ...refusal, code: 'Owner Defaulted' }] }).success).toBe(false);
    expect(hostedSpecSchema.safeParse({ ...SPEC, refusals: [{ ...refusal, extra: 1 }] }).success).toBe(false);
  });
});

describe('hosted evidence: staged parts are labelled STAGED', () => {
  const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

  it('reads the staged agents from docs/deployments/testnet.json', () => {
    const deployment = JSON.parse(readFileSync(path.join(ROOT, 'docs/deployments/testnet.json'), 'utf8')) as unknown;
    expect([...stagedTokensOf(deployment)].sort()).toEqual([1497n, 1498n, 1513n]);
    expect(stagedTokensOf({ agents: [{ tokenId: '7', staged: true }, { tokenId: '8' }] })).toEqual(new Set([7n]));
    expect(() => stagedTokensOf({})).toThrow(HostedEvidenceError);
    expect(() => stagedTokensOf({ agents: [{ tokenId: 7 }] })).toThrow(/without a token id/);
  });

  it('refuses a record that touches a staged agent the spec leaves out or does not name STAGED', () => {
    // Meter (1494, every tab's seller) marked staged for the test.
    const staged = new Set([1494n]);
    expect(() => hostedEvidence(input({ stagedTokens: staged }))).toThrow(/agent 1494 is staged .* names it "Meter"; a staged agent's name must say STAGED/);
    const unnamed = { ...SPEC, agents: { '1492': 'Scout' } };
    expect(() => hostedEvidence(input({ spec: unnamed, stagedTokens: staged }))).toThrow(/agent 1494 is staged .* does not name it/);
    // Named STAGED (any form with the word), the record builds and its labels say so.
    const named = { ...SPEC, agents: { '1492': 'Scout', '1494': 'Meter-2 (STAGED)' } };
    const e = hostedEvidence(input({ spec: named, stagedTokens: staged }));
    expect(e.bundle.transactions.find((t) => t.hash === OPEN_TAB.hash)?.label).toMatch(/^openTab 7, line 3: Scout with Meter-2 \(STAGED\), /);
    expect(() => hostedEvidence(input({ spec: { ...SPEC, agents: { '1492': 'Scout', '1494': 'Lapse-1 STAGED' } }, stagedTokens: staged }))).not.toThrow();
    // A name that denies it does not count.
    for (const name of ['Meter NOT STAGED', 'Meter (not STAGED)', 'Meter non-STAGED', 'Meter UNSTAGED']) {
      expect(() => hostedEvidence(input({ spec: { ...SPEC, agents: { '1492': 'Scout', '1494': name } }, stagedTokens: staged })), name).toThrow(/must say STAGED/);
    }
    // A staged agent the record does not touch needs no name.
    expect(() => hostedEvidence(input({ stagedTokens: new Set([1497n]) }))).not.toThrow();
    // The buyer side counts too.
    expect(() => hostedEvidence(input({ stagedTokens: new Set([1492n]) }))).toThrow(/agent 1492 is staged/);
  });

  it('labels the team accounts docs/provenance.md marks STAGED', () => {
    const md = readFileSync(path.join(ROOT, 'docs/provenance.md'), 'utf8');
    const accounts = new Map([
      ['O2', O2],
      ['O3', '3Fw584tp3KzMeNfpRwbzc9aMoURZfmCzghpXwgYb9fmptLMFbE'],
      ['W_lapse1', '3zMY9CET3YZ2hRPsLKBCCybG84JzRAhJCBTQYMDNXWBD4Gq84E'],
    ]);
    const names = teamAccountNames(accounts, md);
    expect(names.get(O2)).toBe('O2');
    expect(names.get('3Fw584tp3KzMeNfpRwbzc9aMoURZfmCzghpXwgYb9fmptLMFbE')).toBe('O3 (STAGED)');
    expect(names.get('3zMY9CET3YZ2hRPsLKBCCybG84JzRAhJCBTQYMDNXWBD4Gq84E')).toBe('W_lapse1 (STAGED)');
    // Only rows of the account table count.
    expect(teamAccountNames(accounts, '## Elsewhere\n| `O2` | x | STAGED |\n').get(O2)).toBe('O2');
    // A row that says the account is not staged is not labelled STAGED.
    expect(teamAccountNames(accounts, '## Team-controlled accounts\n| `O2` | x | not STAGED |\n').get(O2)).toBe('O2');
  });
});

describe('hosted evidence: receipted calls, charged and at 0', () => {
  const receipt = (seq: bigint, charged: bigint, cumulative: bigint): string =>
    toHex(
      encodeReceiptV1({
        genesis,
        bureau: BUREAU,
        tabId: 7n,
        lane: 0,
        seq,
        voucherHash: bytes(`voucher ${seq}`),
        responseHash: bytes(`response ${seq}`),
        charged,
        chargedCumulative: cumulative,
        issuedAt: T0,
      }),
    );
  const call = (seq: bigint, charged: bigint, cumulative: bigint) => ({ voucher: '00', voucherSig: '00', receipt: receipt(seq, charged, cumulative), receiptSig: '00' });
  const log: ReceiptLog = {
    format: 'opentab-receipts/v1',
    genesis: toHex(genesis),
    bureau: '<13064,0>',
    tabId: '7',
    buyerKey: toHex(bytes('session key')),
    sellerKey: toHex(bytes('seller key')),
    calls: [call(1n, 1_000_000n, 1_000_000n), call(2n, 0n, 1_000_000n), call(3n, 2_000_000n, 3_000_000n), call(4n, 0n, 3_000_000n)],
  };

  it('splits a receipt log by what each receipt charged', () => {
    expect(receiptSplit(log)).toEqual({ tabId: '7', calls: 4, charged: 2, chargedMicroCcd: 3_000_000n, free: 2 });
  });

  it('says in the companion that the settled count is of receipted calls, and splits the logged tab', () => {
    const e = hostedEvidence(input({ spec: { ...SPEC, receipts: ['scripts/evidence/x.receipts.json'] }, receipts: [log] }));
    const md = hostedMarkdown(e, { bureau: BUREAU, accountNames: NAMES, agents: SPEC.agents });
    expect(md).toContain('- Settled: 11 receipted calls in 3 settlements, 11 CCD to sellers. A close voucher proves every receipted call, charged or at 0; the receipt logs below split them for their tabs');
    expect(md).toContain('- Receipt log of tab 7: 4 calls, 2 charged (3 CCD) and 2 receipted at 0');
    expect(e.bundle.run.label).toContain('11 receipted calls settled in 3 settlements');
    expect(e.bundle.run.label).not.toContain('paid calls');
  });
});
