/**
 * The contract-ops run's pure parts: its command line, which CI line it may close, what closeLine and
 * pruneExpired will do to the CI owners' records, the raise it plans on the tab openTab will create,
 * its run id, the record's bundle and its Markdown companion. Nothing here talks to a chain.
 */
import {
  accountAddressFromBase58,
  ed25519KeyId,
  fromHex,
  type LineView,
  type SellerView,
  type Standing,
  type TabView,
  testnetGenesis,
  zeroHash,
} from '@opentab/codec';
import { planLimitRaise } from '@opentab/seller';
import { parseEvidenceBundle } from '@useopentab/cli/bundle';
import { describe, expect, it } from 'vitest';
import { ACCOUNTS, BUREAU, BUYER, CCD, LINE_TERMS, SELLER_POLICY } from '../src/config.js';
import {
  type LineCandidate,
  opsRunIdFor,
  parseContractOpsArgs,
  pickStaleLine,
  pruneTargets,
  RAISE_TAB,
  releasedByClose,
  sameStanding,
  standingAfterClose,
  staleLineProblem,
  tabAfterOpen,
} from '../src/contractOps/plan.js';
import { opsMarkdown } from '../src/contractOps/summary.js';
import { evidenceBundle, type TxMeasure } from '../src/evidence.js';
import type { CiRecord } from '../src/record.js';

const NOW = 1_795_000_000_000n;
const ZERO: Standing = { k: 0, openLimits: 0n, openDefaults: 0, flagUntil: 0n, defaultsTotal: 0, onTimeCycles: 0 };
const RECORD = { line: { lineId: '0' } } as unknown as Pick<CiRecord, 'line'>;
const SELLER_KEY = '940d30e9670aa487601c10271a0bba59cfad8c620be16db2e988f0f4a0850d95';

function ciLine(owner: keyof typeof ACCOUNTS, over: Partial<LineView> = {}): LineView {
  return {
    buyerToken: 1319n,
    owner: accountAddressFromBase58(ACCOUNTS[owner]),
    buyerWallet: null,
    sessionKey: ed25519KeyId(new Uint8Array(32).fill(3)),
    tier: 0,
    standingKey: { kind: 'account', account: accountAddressFromBase58(ACCOUNTS[owner]) },
    lineLimit: 20n * CCD,
    perSellerMax: 10n * CCD,
    maxCycleMs: 86_400_000n,
    validUntil: NOW + 86_400_000n,
    openTotal: 0n,
    ci: true,
    status: 'Active',
    steppedBy: [],
    openTabs: [],
    termsHash: zeroHash(),
    openedAt: NOW - 86_400_000n,
    ...over,
  };
}

describe('the command line', () => {
  it('runs every leg by default, the named legs in run order, and closes a named line', () => {
    expect(parseContractOpsArgs([])).toEqual({ execute: false, legs: ['close-line', 'prune', 'raise-limit'], line: null });
    expect(parseContractOpsArgs(['--execute', '--legs', 'raise-limit,close-line'])).toEqual({ execute: true, legs: ['close-line', 'raise-limit'], line: null });
    expect(parseContractOpsArgs(['--line', '2'])).toMatchObject({ line: 2n });
    for (const argv of [['--legs', 'cap-step'], ['--line', '-1'], ['--line', 'two'], ['extra'], ['--force']]) expect(parseContractOpsArgs(argv), argv.join(' ')).toBeNull();
  });
});

describe('the stale line', () => {
  const drp: LineCandidate = { lineId: 2n, purpose: 'drp-owner2', line: ciLine('CI_OWNER2') };
  const cap: LineCandidate = { lineId: 1n, purpose: 'cap-step', line: ciLine('CI_OWNER', { lineLimit: 100n * CCD }) };

  it('never closes the default CI line, a non-CI line, someone else’s, a closed one, or one with open tabs', () => {
    expect(staleLineProblem({ lineId: 0n, purpose: null, line: ciLine('CI_OWNER') }, RECORD)).toMatch(/nightly/);
    expect(staleLineProblem({ ...drp, line: null }, RECORD)).toMatch(/does not exist/);
    expect(staleLineProblem({ ...drp, line: ciLine('CI_OWNER2', { ci: false }) }, RECORD)).toMatch(/not a CI line/);
    expect(staleLineProblem({ ...drp, line: ciLine('CI_SELLER_OWNER') }, RECORD)).toMatch(/CI owner/);
    expect(staleLineProblem({ ...drp, line: ciLine('CI_OWNER2', { status: 'Closed' }) }, RECORD)).toMatch(/already Closed/);
    expect(staleLineProblem({ ...drp, line: ciLine('CI_OWNER2', { openTabs: [9n] }) }, RECORD)).toMatch(/open tabs 9/);
    expect(staleLineProblem(drp, RECORD)).toBeNull();
  });

  it('prefers the DRP leg’s line, then the cap-step line, and takes a named line only', () => {
    expect(pickStaleLine([cap, drp], RECORD, null).pick?.lineId).toBe(2n);
    expect(pickStaleLine([cap, { ...drp, line: ciLine('CI_OWNER2', { openTabs: [9n] }) }], RECORD, null)).toMatchObject({ pick: { lineId: 1n }, problems: [expect.stringMatching(/open tabs/)] });
    expect(pickStaleLine([cap, drp], RECORD, 1n).pick?.lineId).toBe(1n);
    expect(pickStaleLine([cap, drp], RECORD, 7n)).toEqual({ pick: null, problems: ['line 7 was not read'] });
    expect(pickStaleLine([], RECORD, null)).toEqual({ pick: null, problems: [] });
  });

  it('releases the unused limit from the owner’s standing', () => {
    expect(releasedByClose(ciLine('CI_OWNER2'))).toBe(20n * CCD);
    expect(standingAfterClose({ ...ZERO, openLimits: 20n * CCD }, ciLine('CI_OWNER2')).openLimits).toBe(0n);
    expect(standingAfterClose({ ...ZERO, openLimits: 5n * CCD }, ciLine('CI_OWNER2')).openLimits).toBe(0n);
  });
});

describe('the prune', () => {
  const expired = (over: Partial<Standing> = {}): Standing => ({ ...ZERO, defaultsTotal: 1, flagUntil: NOW - 3n * 86_400_000n, ...over });

  it('expires CI_OWNER2 once its only line is closed, and leaves CI_OWNER, whose default line stays open', () => {
    const standings = new Map([
      ['CI_OWNER', expired({ openLimits: 20n * CCD })],
      ['CI_OWNER2', expired({ openLimits: 20n * CCD })],
    ] as const);
    const closed: LineCandidate = { lineId: 2n, purpose: 'drp-owner2', line: ciLine('CI_OWNER2') };
    const t = pruneTargets(standings, closed, NOW);
    expect(t.map((x) => [x.owner, x.effect])).toEqual([
      ['CI_OWNER', 'skip'],
      ['CI_OWNER2', 'delete'],
    ]);
    expect(t[1]!.before.openLimits).toBe(20n * CCD);
    expect(t[1]!.atPrune.openLimits).toBe(0n);
    // Without the close, nothing is expired.
    expect(pruneTargets(standings, null, NOW).every((x) => x.effect === 'skip')).toBe(true);
  });

  it('keeps earned ladder steps and on-time cycles', () => {
    const t = pruneTargets(new Map([['CI_OWNER2', expired({ onTimeCycles: 2 })]] as const), null, NOW);
    expect(t[0]?.effect).toBe('clear_default');
    expect(sameStanding(t[0]!.before, expired({ onTimeCycles: 2 }))).toBe(true);
    expect(sameStanding(ZERO, { ...ZERO, k: 1 })).toBe(false);
  });
});

describe('the raise', () => {
  const wallet = accountAddressFromBase58(ACCOUNTS.CI_SELLER1_WALLET);
  const owner = accountAddressFromBase58(ACCOUNTS.CI_SELLER_OWNER);
  const seller: SellerView = {
    owner,
    wallet,
    idp: 0,
    createdAt: 0n,
    sessionKey: ed25519KeyId(fromHex(SELLER_KEY, 32)),
    policy: { ...SELLER_POLICY, priceScheduleHash: zeroHash() },
    registeredAt: 0n,
    day: 0n,
    tabsToday: 0,
  };
  const mainLine = ciLine('CI_OWNER', { buyerToken: BUYER.token, lineLimit: LINE_TERMS.lineLimit, perSellerMax: LINE_TERMS.perSellerMax });
  const plan = (line: LineView, others: TabView[] = []) => {
    const after = tabAfterOpen(0n, line, 1311n, { owner, wallet, key: fromHex(SELLER_KEY, 32) }, NOW);
    return planLimitRaise(
      { tabId: 99n, tab: after.tab, line: after.line, seller, otherTabs: others, standings: [ZERO], signingKey: fromHex(SELLER_KEY, 32), nowMs: NOW },
      RAISE_TAB.raisedTo,
      { requireAckedSettlement: false },
    );
  };

  it('fits seller 1’s 5 CCD policy and the line’s 10 CCD a seller', () => {
    const p = plan(mainLine);
    expect(p).toMatchObject({ ok: true, current: RAISE_TAB.limit, newLimit: RAISE_TAB.raisedTo, bounds: { ceiling: 5n * CCD } });
    // The leg's tab is fresh, so the seller SDK's default (an acked, on-time settlement) would refuse it.
    const after = tabAfterOpen(0n, mainLine, 1311n, { owner, wallet, key: fromHex(SELLER_KEY, 32) }, NOW);
    expect(planLimitRaise({ tabId: 99n, tab: after.tab, line: after.line, seller, otherTabs: [], standings: [ZERO], signingKey: fromHex(SELLER_KEY, 32), nowMs: NOW }, RAISE_TAB.raisedTo)).toMatchObject({
      ok: false,
      refusal: 'no_acked_settlement',
    });
  });

  it('is refused when seller 1 already holds most of the line’s per-seller room', () => {
    const busy = { ...tabAfterOpen(0n, mainLine, 1311n, { owner, wallet, key: fromHex(SELLER_KEY, 32) }, NOW).tab, limit: 9n * CCD };
    expect(plan({ ...mainLine, openTotal: 9n * CCD, openTabs: [5n] }, [busy])).toMatchObject({ ok: false, refusal: 'over_ceiling' });
  });
});

describe('the record', () => {
  const txs: TxMeasure[] = [
    { hash: 'a1'.repeat(32), kind: 'closeLine', what: 'closeLine 2: stale drp-owner2 CI line of CI_OWNER2', energy: 3_000n, feeMicroCcd: 20_000_000n, feePayer: 'CI_OWNER2', expect: { sender: ACCOUNTS.CI_OWNER2, lineId: '2' } },
    { hash: 'a2'.repeat(32), kind: 'pruneExpired', what: 'pruneExpired: CI_OWNER2 delete', energy: 1_000n, feeMicroCcd: 8_000_000n, feePayer: 'CI_OWNER2', expect: { sender: ACCOUNTS.CI_OWNER2 } },
    { hash: 'a3'.repeat(32), kind: 'openTab', what: 'openTab 40', energy: 6_000n, feeMicroCcd: 46_000_000n, feePayer: 'CI_WALLET', expect: { sender: ACCOUNTS.CI_WALLET, tabId: '40' } },
    { hash: 'a4'.repeat(32), kind: 'raiseLimit', what: 'raiseLimit tab 40', energy: 2_000n, feeMicroCcd: 15_000_000n, feePayer: 'CI_SELLER1_WALLET', expect: { sender: ACCOUNTS.CI_SELLER1_WALLET } },
    { hash: 'a5'.repeat(32), kind: 'closeTab', what: 'closeTab 40', energy: 1_500n, feeMicroCcd: 12_000_000n, feePayer: 'CI_SELLER1_WALLET', expect: { sender: ACCOUNTS.CI_SELLER1_WALLET, tabId: '40' } },
  ];

  it('is a valid CI evidence bundle with the new kinds, under a dated run id', () => {
    const at = new Date('2026-11-27T09:08:07.000Z');
    expect(opsRunIdFor(at)).toBe('2026-11-27-contract-ops-090807Z');
    const bundle = evidenceBundle({ runId: opsRunIdFor(at), label: 'CI contract operations', genesis: testnetGenesis(), bureau: BUREAU, generatedAt: at.toISOString(), transactions: txs, lines: [], tabs: [{ tabId: 40n, openTx: 'a3'.repeat(32), settlements: [] }], receipts: [] });
    const parsed = parseEvidenceBundle(new TextEncoder().encode(JSON.stringify(bundle)));
    expect(parsed.run.ci).toBe(true);
    expect(parsed.transactions.map((t) => t.kind)).toEqual(['closeLine', 'pruneExpired', 'openTab', 'raiseLimit', 'closeTab']);
  });

  it('has a Markdown companion that explains each leg and links every transaction', () => {
    const md = opsMarkdown({
      runId: '2026-11-27-contract-ops-090807Z',
      startedAt: new Date('2026-11-27T09:08:07.000Z'),
      txs,
      legs: {
        close: { lineId: 2n, purpose: 'drp-owner2', owner: 'CI_OWNER2', released: 20n * CCD, txHash: 'a1'.repeat(32) },
        prune: { sender: 'CI_OWNER2', results: [{ owner: 'CI_OWNER2', effect: 'delete', before: { ...ZERO, defaultsTotal: 1, flagUntil: NOW } }], txHash: 'a2'.repeat(32) },
        raise: { tabId: 40n, lineId: 0n, sellerToken: '1311', from: CCD, to: 2n * CCD, bounds: { policyMax: 5n * CCD, lineHeadroom: 20n * CCD, perSellerRoom: 10n * CCD, ceiling: 5n * CCD }, nonce: 7n, expiry: NOW, sellerKey: SELLER_KEY },
      },
    });
    for (const s of ['## closeLine', '## pruneExpired', '## openTab, raiseLimit, closeTab', 'record deleted', '20.000000 CCD', 'waived', 'verify demo']) expect(md).toContain(s);
    for (const t of txs) expect(md).toContain(`https://ccdexplorer.io/testnet/transaction/${t.hash}`);
  });
});
