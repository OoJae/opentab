/**
 * `opentab verify attacks` against a fake node: the run's transactions (with the parameters and
 * senders the real ones carry), the bureau's views at each block, and a fake bureau that answers each
 * dry run in the order contract.rs checks, from the state of the block named. Nothing here talks to a
 * chain; `LIVE=1` runs the command against the testnet node (test/live.test.ts).
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  accountAddressFromBase58,
  bureauErrorCode,
  type BureauErrorName,
  bytesEqual,
  contractAddressEqual,
  decodeCheckSpendParams,
  decodeClearFlagParams,
  decodeIdParams,
  decodeOpenLineParams,
  decodeOpenTabParams,
  decodeRegisterSellerParams,
  decodeReportDefaultParams,
  decodeStandingKey,
  ed25519KeyId,
  ed25519PublicKey,
  encodeLineOfResult,
  encodeOpenLineParams,
  encodeOpenTabParams,
  encodeSellerOfResult,
  encodeSpendDecision,
  encodeStanding,
  encodeTabOfResult,
  type ExternalKeyId,
  type LineTermsV1,
  type LineView,
  type SellerView,
  sessionKeyHash,
  type Standing,
  type TabView,
  testnetGenesis,
  TESTNET_GENESIS_HEX,
  toHex,
  zeroHash,
} from '@opentab/codec';
import { describe, expect, it } from 'vitest';
import { runCli } from '../src/cli.js';
import type { CommandEnv } from '../src/commands/env.js';
import type { CliConfig } from '../src/config.js';
import type { CliIo } from '../src/io.js';
import type { Report } from '../src/report.js';
import { ATTACK_SOURCES, attackGroups, factsText, junkOpenTabReject, outcomeText, renderAttacks, spendText, verifyAttacks } from '../src/verify/attacks.js';
import type { ContractCall, TxLookup, TxRecord, VerifyChain } from '../src/verify/chain.js';
import { OutOfTimeError } from '../src/verify/deadline.js';
import type { BlockRef, BureauDryRunner, DryRunCall, DryRunOutcome } from '../src/verify/dryRun.js';
import { NOT_CHECKED_FACT } from '../src/verify/pool.js';
import { account, BUREAU, blockHash, seed } from './world.js';

const S = ATTACK_SOURCES;
const MINUTE = 60_000n;
const DAY = 86_400_000n;

const OWNER = account('ci owner');
const WALLET = account('ci wallet');
const SELLER_OWNER = account('seller owner');
const SELLER_WALLET = account('seller wallet');
const RELAY = account('relay');
const ADMIN = account('admin');
const BUYER_TOKEN = 1307n;
const SESSION: ExternalKeyId = ed25519KeyId(ed25519PublicKey(seed('session')));
const SELLER_KEY: ExternalKeyId = ed25519KeyId(ed25519PublicKey(seed('seller session')));
const CI_ATTESTOR = ed25519PublicKey(seed('ci attestor'));

const T0 = 1_795_000_000_000n;
/** The blocks the cases run at, and the state of the bureau at the end of each. */
const LATEST: BlockRef = { hash: blockHash(900), height: 900n, timeMs: T0 + 16n * DAY };
const OPEN_TAB = { hash: blockHash(30), height: 30n, timeMs: T0 + 30_000n };
const BEFORE_SETTLE = { hash: blockHash(39), height: 39n, timeMs: T0 + 39_000n };
const SETTLE = { hash: blockHash(40), height: 40n, timeMs: T0 + 40_000n };
const REPORT = { hash: blockHash(60), height: 60n, timeMs: T0 + 2n * 3_600_000n };
const BEFORE_FLAGGED_LINE = { hash: blockHash(79), height: 79n, timeMs: T0 + 3n * 3_600_000n };

function lineTerms(overrides: Partial<LineTermsV1> = {}): LineTermsV1 {
  return {
    genesis: testnetGenesis(),
    bureau: BUREAU,
    buyerToken: BUYER_TOKEN,
    owner: accountAddressFromBase58(OWNER),
    sessionKeyHash: sessionKeyHash(SESSION),
    lineLimit: 20_000_000n,
    perSellerMax: 10_000_000n,
    maxCycleMs: DAY,
    validUntil: T0 + 30n * DAY,
    nonce: 7n,
    expiry: T0 + 15n * MINUTE,
    ...overrides,
  };
}

function openLineParameter(terms: LineTermsV1, attestorKey: Uint8Array): Uint8Array {
  const attestation = {
    genesis: testnetGenesis(),
    bureau: BUREAU,
    owner: terms.owner,
    termsHash: zeroHash(),
    vraTx: zeroHash(),
    vaaTx: zeroHash(),
    statementsHash: zeroHash(),
    tier: 0,
    subjectKey: zeroHash(),
    validUntil: terms.expiry,
  };
  return encodeOpenLineParams({ terms, sessionKey: SESSION, attestation, attestorKey, attestationSig: new Uint8Array(64) });
}

const OPEN_LINE_PARAM = openLineParameter(lineTerms(), CI_ATTESTOR);
const FLAGGED_LINE_PARAM = openLineParameter(lineTerms({ nonce: 8n, expiry: BEFORE_FLAGGED_LINE.timeMs + 10n * MINUTE }), CI_ATTESTOR);
const OPEN_TAB_PARAM = encodeOpenTabParams({
  agreement: {
    genesis: testnetGenesis(),
    bureau: BUREAU,
    lineId: S.line,
    sellerToken: S.seller,
    sellerWallet: accountAddressFromBase58(SELLER_WALLET),
    limit: 2_000_000n,
    cycleMs: 3_600_000n,
    graceMs: MINUTE,
    maxLanes: 16,
    priceScheduleHash: zeroHash(),
    termsHash: zeroHash(),
    handshakeHash: zeroHash(),
    nonce: 3n,
    expiry: OPEN_TAB.timeMs + 10n * MINUTE,
  },
  buyerSig: new Uint8Array(64).fill(1),
  sellerSig: new Uint8Array(64).fill(2),
});
const SETTLE_PARAM = new Uint8Array([9, 9, 9]);
/** The modules docs/deployments/testnet.json lists for 6 Dec 2026 on and for 20 Nov 2026. */
const MODULE_NOW = 'ab406c91f7f46490222bea01101c9d0cc7185f01052bf08499300f263907d96d';
const MODULE_THEN = '0e9c412788dad6453cf8b0a366e07c977608da2b6b3b780d229b38a6c6671229';
const DUE = 400_000n;

function tx(hash: string, block: { hash: string; height: bigint; timeMs: bigint }, sender: string, calls: ContractCall[], extra: Partial<TxRecord> = {}): TxRecord {
  return {
    hash,
    blockHash: block.hash,
    blockHeight: block.height,
    parentBlock: blockHash(Number(block.height) - 1),
    blockTime: block.timeMs,
    type: 'update',
    sender,
    sponsor: null,
    costMicroCcd: 0n,
    ok: true,
    rejectReason: null,
    rejectCode: null,
    calls,
    interruptedEvents: [],
    transfers: [],
    accountTransfer: null,
    registeredData: null,
    ...extra,
  };
}
const call = (entrypoint: string, parameter: Uint8Array, amount = 0n): ContractCall => ({ contract: BUREAU, receiveName: `tab_bureau.${entrypoint}`, amount, parameter, events: [] });

function tab(overrides: Partial<TabView> = {}): TabView {
  return {
    lineId: S.line,
    sellerToken: S.seller,
    sellerOwner: accountAddressFromBase58(SELLER_OWNER),
    sellerWallet: accountAddressFromBase58(SELLER_WALLET),
    sellerKey: SELLER_KEY.publicKey,
    limit: 2_000_000n,
    cycleMs: 3_600_000n,
    graceMs: MINUTE,
    settleWindowMs: 600_000n,
    maxLanes: 16,
    openedAt: OPEN_TAB.timeMs,
    lanes: Array.from({ length: 16 }, () => ({ seq: 0n, chargedCumulative: 0n })),
    settledTotal: 0n,
    lastSettledCycle: null,
    lastSettledAt: null,
    lastAcked: false,
    lastOnTime: false,
    reportedTotal: 0n,
    status: 'Active',
    closeRequestedAt: null,
    curedAt: null,
    agreementHash: zeroHash(),
    ...overrides,
  };
}

function line(overrides: Partial<LineView> = {}): LineView {
  const owner = accountAddressFromBase58(OWNER);
  return {
    buyerToken: BUYER_TOKEN,
    owner,
    buyerWallet: accountAddressFromBase58(WALLET),
    sessionKey: SESSION,
    tier: 0,
    standingKey: { kind: 'account', account: owner },
    lineLimit: 20_000_000n,
    perSellerMax: 10_000_000n,
    maxCycleMs: DAY,
    validUntil: T0 + 30n * DAY,
    openTotal: 0n,
    ci: true,
    status: 'Active',
    steppedBy: [],
    openTabs: [],
    termsHash: zeroHash(),
    openedAt: T0,
    ...overrides,
  };
}

const standing = (flagged: boolean): Standing => ({ k: 0, openLimits: 0n, openDefaults: flagged ? 1 : 0, flagUntil: flagged ? T0 + 30n * DAY : 0n, defaultsTotal: flagged ? 1 : 0, onTimeCycles: 0 });

/** What the bureau held at the end of a block, as far as the cases read or depend on it. */
interface BlockState {
  readonly timeMs: bigint;
  readonly line: LineView | null;
  readonly flagged: boolean;
  readonly tabs: ReadonlyMap<bigint, TabView>;
  /** The run's openTab agreement was used (its nonce spent). */
  readonly agreementUsed: boolean;
  /** What the run's close was due at this block. */
  readonly due: bigint;
}

function states(latest: Partial<BlockState> = {}): Map<string, BlockState> {
  const settled = tab({ settledTotal: DUE, lastSettledCycle: 0 });
  return new Map<string, BlockState>([
    [LATEST.hash, { timeMs: LATEST.timeMs, line: line(), flagged: false, tabs: new Map([[S.tab, tab({ status: 'Closed' })], [S.defaultedTab, tab({ status: 'Closed' })]]), agreementUsed: true, due: 0n, ...latest }],
    [OPEN_TAB.hash, { timeMs: OPEN_TAB.timeMs, line: line(), flagged: false, tabs: new Map([[S.tab, tab()]]), agreementUsed: true, due: 0n }],
    [BEFORE_SETTLE.hash, { timeMs: BEFORE_SETTLE.timeMs, line: line(), flagged: false, tabs: new Map([[S.tab, tab()]]), agreementUsed: true, due: DUE }],
    [SETTLE.hash, { timeMs: SETTLE.timeMs, line: line(), flagged: false, tabs: new Map([[S.tab, settled]]), agreementUsed: true, due: 0n }],
    [REPORT.hash, { timeMs: REPORT.timeMs, line: line(), flagged: true, tabs: new Map([[S.tab, settled], [S.defaultedTab, tab({ status: 'Defaulted', openedAt: SETTLE.timeMs })]]), agreementUsed: true, due: 0n }],
    [BEFORE_FLAGGED_LINE.hash, { timeMs: BEFORE_FLAGGED_LINE.timeMs, line: line(), flagged: true, tabs: new Map(), agreementUsed: true, due: 0n }],
  ]);
}

const reject = (name: BureauErrorName): DryRunOutcome => ({ tag: 'reject', code: bureauErrorCode(name) });
const OK: DryRunOutcome = { tag: 'success', returnValue: null };
const spend = (d: Parameters<typeof encodeSpendDecision>[0]): DryRunOutcome => ({ tag: 'success', returnValue: encodeSpendDecision(d) });

/** Answers a call as contract.rs does for these requests, from `st`, in the order it checks. */
function bureauAnswer(c: DryRunCall, st: BlockState): DryRunOutcome {
  const amount = c.amount ?? 0n;
  const owner = accountAddressFromBase58(OWNER);
  switch (c.entrypoint) {
    case 'openLine': {
      if (amount !== 0n) return reject('NonZeroAmount');
      const p = decodeOpenLineParams(c.parameter);
      if (!contractAddressEqual(p.terms.bureau, BUREAU)) return reject('WrongDomain');
      if (st.timeMs >= p.terms.expiry) return reject('Expired');
      if (!bytesEqual(sessionKeyHash(p.sessionKey), p.terms.sessionKeyHash)) return reject('KeyNotBound');
      if (p.terms.buyerToken !== BUYER_TOKEN) return reject('AgentNotActive');
      if (c.invoker !== OWNER || !bytesEqual(p.terms.owner, owner)) return reject('NotAgentOwner');
      if (!bytesEqual(p.attestorKey, CI_ATTESTOR)) return reject('UnknownAttestor');
      if (st.flagged) return reject('Flagged');
      return OK;
    }
    case 'registerSeller': {
      const p = decodeRegisterSellerParams(c.parameter);
      if (p.sellerToken !== S.seller) return reject('AgentNotActive');
      if (c.invoker !== SELLER_OWNER) return reject('NotAgentOwner');
      if (!bytesEqual(p.sessionKey.publicKey, SELLER_KEY.publicKey)) return reject('KeyNotBound');
      if (p.policy.minCycleMs === 0n) return reject('SellerPolicy');
      return OK;
    }
    case 'openTab': {
      if (bytesEqual(c.parameter, OPEN_TAB_PARAM) && st.agreementUsed) return reject('Replay');
      const g = decodeOpenTabParams(c.parameter).agreement;
      if (g.lineId !== S.line || st.line === null) return reject('NotFound');
      if (st.line.status !== 'Active') return reject('LineNotActive');
      if (st.timeMs >= st.line.validUntil) return reject('Expired');
      if (st.flagged) return reject('Flagged');
      return reject('BadSignature');
    }
    case 'closeTab': {
      if (amount !== 0n) return reject('NonZeroAmount');
      if (c.parameter.length !== 8) return reject('ParseParams');
      const t = st.tabs.get(decodeIdParams(c.parameter));
      if (t === undefined) return reject('NotFound');
      return t.status === 'Active' ? OK : reject('TabNotActive');
    }
    case 'clearFlag':
      decodeClearFlagParams(c.parameter);
      return c.invoker === ADMIN ? OK : reject('Unauthorized');
    case 'check_spend': {
      const p = decodeCheckSpendParams(c.parameter);
      const t = st.tabs.get(p.tabId);
      if (t === undefined || t.status !== 'Active') return spend({ go: false, code: 1, reason: 'TabNotActive' });
      if (st.flagged) return spend({ go: false, code: 4, reason: 'OwnerDefaulted' });
      if (p.amountAfter > t.settledTotal + t.limit) return spend({ go: false, code: 9, reason: 'OverLimit' });
      return spend({ go: true });
    }
    case 'settleTab':
      return st.due > 0n && amount === st.due && c.invoker === WALLET ? OK : reject('AmountMismatch');
    case 'reportDefault': {
      const p = decodeReportDefaultParams(c.parameter);
      if (c.invoker !== SELLER_WALLET) return reject('Unauthorized');
      const t = st.tabs.get(p.tabId);
      if (t === undefined) return reject('NotFound');
      if (t.status === 'Active' && st.timeMs < t.openedAt + t.cycleMs + t.graceMs) return reject('TooEarly');
      if (p.vouchers.length === 0) return reject('NoDebt');
      for (const v of p.vouchers) {
        if (v.voucher.tabId !== p.tabId) return reject('WrongDomain');
        if (v.voucher.lane >= t.maxLanes) return reject('LaneOutOfRange');
        if (v.voucher.issuedAt > t.openedAt + t.cycleMs) return reject('CycleOutOfRange');
      }
      return reject('BadSignature');
    }
    default:
      return { tag: 'failure', reason: 'InvalidReceiveMethod' };
  }
}

interface Fake {
  readonly chain: VerifyChain;
  readonly dryRun: BureauDryRunner;
  /** Every dry run asked, with its block. */
  readonly calls: { readonly call: DryRunCall; readonly block: string }[];
}

interface FakeOptions {
  readonly latest?: Partial<BlockState>;
  /** Transactions the node does not know. */
  readonly absent?: readonly string[];
  /** Overrides the bureau's answer to a call. */
  readonly answer?: (c: DryRunCall, block: string) => DryRunOutcome | Promise<DryRunOutcome> | undefined;
}

function fakeNode(opts: FakeOptions = {}): Fake {
  const st = states(opts.latest);
  const txs = new Map<string, TxRecord>(
    [
      tx(S.openLine, { hash: blockHash(20), height: 20n, timeMs: T0 + 20_000n }, OWNER, [call('openLine', OPEN_LINE_PARAM)]),
      tx(S.openTab, OPEN_TAB, WALLET, [call('openTab', OPEN_TAB_PARAM)], { sponsor: RELAY }),
      tx(S.settleTab, SETTLE, WALLET, [call('settleTab', SETTLE_PARAM, DUE)], { sponsor: RELAY }),
      tx(S.reportDefault, REPORT, RELAY, [call('reportDefault', new Uint8Array([1]))]),
      tx(S.flaggedOpenLine, { hash: blockHash(80), height: 80n, timeMs: BEFORE_FLAGGED_LINE.timeMs + 1_000n }, OWNER, [], {
        type: 'failed',
        ok: false,
        rejectReason: 'RejectedReceive',
        rejectCode: bureauErrorCode('Flagged'),
        rejectedCall: { contract: BUREAU, receiveName: 'tab_bureau.openLine', parameter: FLAGGED_LINE_PARAM },
      }),
    ].map((t) => [t.hash, t]),
  );
  const at = (block: string | undefined): BlockState => {
    const s = block === undefined ? undefined : st.get(block);
    if (s === undefined) throw new Error(`no state for block ${block}`);
    return s;
  };
  const chain: VerifyChain = {
    genesis: async () => TESTNET_GENESIS_HEX,
    transaction: async (hash): Promise<TxLookup> => {
      const t = txs.get(hash);
      return t === undefined || opts.absent?.includes(hash) === true ? { status: 'absent' } : { status: 'finalized', tx: t };
    },
    instanceBalance: async () => 0n,
    instanceModule: async (_contract, block) => (block === LATEST.hash ? MODULE_NOW : MODULE_THEN),
    bureauView: async (entrypoint, parameter, block) => {
      const s = at(block);
      switch (entrypoint) {
        case 'lineOf':
          return encodeLineOfResult(decodeIdParams(parameter) === S.line ? s.line : null);
        case 'standingOf': {
          const key = decodeStandingKey(parameter);
          return encodeStanding(standing(s.flagged && key.kind === 'account' && bytesEqual(key.account, accountAddressFromBase58(OWNER))));
        }
        case 'tabOf':
          return encodeTabOfResult(s.tabs.get(decodeIdParams(parameter)) ?? null);
        case 'sellerOf': {
          const seller: SellerView = {
            owner: accountAddressFromBase58(SELLER_OWNER),
            wallet: accountAddressFromBase58(SELLER_WALLET),
            idp: 0,
            createdAt: 0n,
            sessionKey: SELLER_KEY,
            policy: { maxTabLimit: 1n, minBuyerTier: 0, minBuyerK: 0, minCycleMs: MINUTE, maxCycleMs: DAY, maxNewTabsPerDay: 1, priceScheduleHash: zeroHash(), admitBadgeInvalid: false },
            registeredAt: 0n,
            day: 0n,
            tabsToday: 0,
          };
          return encodeSellerOfResult(decodeIdParams(parameter) === S.seller ? seller : null);
        }
        default:
          throw new Error(`no view ${entrypoint}`);
      }
    },
  };
  const calls: Fake['calls'] = [];
  const dryRun: BureauDryRunner = {
    lastFinalized: async () => LATEST,
    invoke: async (c, block) => {
      calls.push({ call: c, block });
      return (await opts.answer?.(c, block)) ?? bureauAnswer(c, at(block));
    },
  };
  return { chain, dryRun, calls };
}

async function run(fake: Fake, options: Parameters<typeof verifyAttacks>[2] = {}): Promise<Report> {
  let n = 0;
  const groups = attackGroups({ chain: fake.chain, dryRun: fake.dryRun, bureau: BUREAU, randomBytes: (len) => new Uint8Array(len).fill(++n % 256) });
  return verifyAttacks(groups, fake.dryRun, options);
}

const rows = (r: Report): Report[] => r.children.flatMap((g) => g.children);
const row = (r: Report, name: RegExp): Report => {
  const found = rows(r).filter((c) => name.test(c.subject));
  if (found.length !== 1) throw new Error(`${found.length} rows match ${name}`);
  return found[0]!;
};

describe('verify attacks', () => {
  it('dry-runs every case at its block and passes when the bureau answers as the contract does', async () => {
    const fake = fakeNode();
    const r = await run(fake);
    expect(r.ok, renderAttacks(r)).toBe(true);
    expect(r.checks.find((c) => c.name === 'every request answered as expected')?.detail).toBe('35 of 35 (33 refusals, 2 controls)');
    expect(r.children.map((g) => [g.subject, g.children.length])).toEqual([
      ['at the last finalized block, height 900', 16],
      ['while tab 10 was Active: the end of its openTab block, height 30', 5],
      ['just before tab 10 settled: the block before its settleTab, height 39', 3],
      ['once tab 10 settled: the end of its settleTab block, height 40', 1],
      ['while the owner was flagged: the end of the reportDefault block of tab 11, height 60', 9],
      ['before the openLine the bureau refused on chain: the block before it, height 79', 1],
    ]);
    expect(r.children[0]?.facts['facts read']).toBe('line 0 Active, 14 days left; owner not flagged (open defaults 0); tab 10 Closed');
    // The module that answered at each block, as the deployment record names it.
    expect(r.children[0]?.facts['bureau module at this block']).toBe('ab406c91…d96d (the verifiable build that accepts EVM buyer keys (ccd-tab 0.8), with its source link, run since 6 Dec 2026)');
    expect(r.children[1]?.facts['bureau module at this block']).toMatch(/^0e9c4127…1229 \(the same verifiable build before its source link, run from /);
    // Each case names its entrypoint, the answer it must get and the one it got.
    expect(row(r, /^wrong owner: openLine/).facts).toEqual({ entrypoint: 'openLine', expected: '-7308 NotAgentOwner', got: '-7308 NotAgentOwner' });
    expect(row(r, /^control: the same close/).facts).toEqual({ entrypoint: 'settleTab', expected: 'success', got: 'success' });
    expect(row(r, /^over limit/).facts.got).toBe('NoGo(9 OverLimit)');
    // Every dry run ran at one of the six blocks, and the controls ran with exactly what was due.
    expect(new Set(fake.calls.map((c) => c.block))).toEqual(new Set([LATEST.hash, OPEN_TAB.hash, BEFORE_SETTLE.hash, SETTLE.hash, REPORT.hash, BEFORE_FLAGGED_LINE.hash]));
    expect(fake.calls).toHaveLength(35);
    const settles = fake.calls.filter((c) => c.call.entrypoint === 'settleTab');
    expect(settles.map((c) => [c.block, c.call.amount, c.call.invoker, toHex(c.call.parameter)])).toEqual(
      expect.arrayContaining([
        [BEFORE_SETTLE.hash, DUE + 1n, WALLET, toHex(SETTLE_PARAM)],
        [BEFORE_SETTLE.hash, DUE - 1n, WALLET, toHex(SETTLE_PARAM)],
        [BEFORE_SETTLE.hash, DUE, WALLET, toHex(SETTLE_PARAM)],
        [SETTLE.hash, DUE, WALLET, toHex(SETTLE_PARAM)],
      ]),
    );
    // The replays send the run's own parameters.
    expect(fake.calls.some((c) => c.block === OPEN_TAB.hash && toHex(c.call.parameter) === toHex(OPEN_TAB_PARAM))).toBe(true);
    expect(fake.calls.some((c) => c.block === LATEST.hash && toHex(c.call.parameter) === toHex(OPEN_LINE_PARAM) && c.call.invoker === OWNER)).toBe(true);
    expect(fake.calls.some((c) => c.block === BEFORE_FLAGGED_LINE.hash && toHex(c.call.parameter) === toHex(FLAGGED_LINE_PARAM) && c.call.invoker === OWNER)).toBe(true);
  });

  it('fails a case the node answers otherwise, naming what it got, and still runs the rest', async () => {
    const fake = fakeNode({ answer: (c) => (c.entrypoint === 'closeTab' && c.amount === 1n ? OK : undefined) });
    const r = await run(fake);
    expect(r.ok).toBe(false);
    expect(r.checks[0]).toMatchObject({ ok: false, detail: '34 of 35 (33 refusals, 2 controls)' });
    const bad = row(r, /^wrong amount: 1 µCCD attached to closeTab/);
    expect(bad.ok).toBe(false);
    expect(bad.facts).toEqual({ entrypoint: 'closeTab', expected: '-7330 NonZeroAmount', got: 'success' });
    expect(r.children[0]?.ok).toBe(false);
    expect(r.children.slice(1).every((g) => g.ok)).toBe(true);
  });

  it('derives what openTab on line 0 answers today from the facts it read at the last finalized block', async () => {
    for (const [latest, code, facts] of [
      [{ line: line({ validUntil: LATEST.timeMs }) }, '-7303 Expired', 'line 0 Active, run out; owner not flagged (open defaults 0)'],
      [{ flagged: true }, '-7316 Flagged', 'line 0 Active, 14 days left; owner flagged (open defaults 1)'],
      [{ line: line({ status: 'Closed' }) }, '-7329 LineNotActive', 'line 0 Closed, 14 days left; owner not flagged (open defaults 0)'],
    ] as const) {
      const r = await run(fakeNode({ latest }));
      expect(r.ok, renderAttacks(r)).toBe(true);
      expect(row(r, /^forged signatures: openTab on line 0 .*decides the code/).facts.got).toBe(code);
      expect(r.children[0]?.facts['facts read']).toBe(`${facts}; tab 10 Closed`);
    }
  });

  it('fails the cases of a block whose transaction it cannot read, and runs the other blocks', async () => {
    const r = await run(fakeNode({ absent: [S.settleTab] }));
    expect(r.ok).toBe(false);
    expect(r.checks[0]?.detail).toBe('31 of 35 (33 refusals, 2 controls)');
    const [before, after] = [r.children[2]!, r.children[3]!];
    for (const g of [before, after]) {
      expect(g.ok).toBe(false);
      expect(g.checks).toEqual([{ name: 'the block and its facts read', ok: false, detail: `transaction ${S.settleTab} is absent` }]);
      for (const c of g.children) expect(c.facts.got).toBe(`not run: transaction ${S.settleTab} is absent`);
    }
    expect(r.children.filter((g) => g.ok)).toHaveLength(4);
  });

  it('fails a block whose facts do not hold (here: the run’s tab not Active), with its cases', async () => {
    const fake = fakeNode();
    const view = fake.chain.bureauView.bind(fake.chain);
    fake.chain.bureauView = async (entrypoint, parameter, block) =>
      entrypoint === 'tabOf' && block === OPEN_TAB.hash ? encodeTabOfResult(tab({ status: 'Closed' })) : view(entrypoint, parameter, block);
    const r = await run(fake);
    const g = r.children[1]!;
    expect(g.ok).toBe(false);
    expect(g.checks.find((c) => !c.ok)).toEqual({ name: 'tab 10 is Active at this block', ok: false, detail: 'Closed' });
  });

  it('counts a case the time limit cut as not checked, not failed', async () => {
    const r = await run(fakeNode({ answer: (c) => (c.entrypoint === 'clearFlag' ? Promise.reject(new OutOfTimeError('no answer by the deadline')) : undefined) }));
    expect(r.ok).toBe(false);
    expect(r.facts[NOT_CHECKED_FACT]).toBe('1 of 35');
    expect(r.checks.find((c) => c.name === 'checked in under 60 s')?.ok).toBe(false);
    expect(row(r, /^not the admin/).facts.got).toBe('not checked: no answer by the deadline');
  });

  it('starts every block’s reads at once (each block’s first case first), before any dry run', async () => {
    const fake = fakeNode();
    const asked: string[] = [];
    const transaction = fake.chain.transaction.bind(fake.chain);
    fake.chain.transaction = (hash) => (asked.push(hash), transaction(hash));
    const lastFinalized = fake.dryRun.lastFinalized.bind(fake.dryRun);
    fake.dryRun.lastFinalized = () => (asked.push('lastFinalized'), lastFinalized());
    const invoke = fake.dryRun.invoke.bind(fake.dryRun);
    fake.dryRun.invoke = (c, block) => (asked.push('dry run'), invoke(c, block));
    await run(fake, { concurrency: 6 });
    const beforeFirstRun = asked.slice(0, asked.indexOf('dry run'));
    expect(beforeFirstRun).toEqual(expect.arrayContaining(['lastFinalized', S.openTab, S.settleTab, S.reportDefault, S.flaggedOpenLine]));
  });

  it('reports the node reads retried', async () => {
    const r = await run(fakeNode(), { retries: () => 3 });
    expect(r.facts['node reads retried']).toBe('3');
  });
});

describe('verify attacks: answers and facts', () => {
  it('says what openTab answers on a line, in the order the contract checks', () => {
    const l = line();
    expect(junkOpenTabReject(null, [], T0)).toBe('NotFound');
    expect(junkOpenTabReject(line({ status: 'Closed' }), [standing(true)], T0)).toBe('LineNotActive');
    expect(junkOpenTabReject(l, [standing(true)], l.validUntil)).toBe('Expired');
    expect(junkOpenTabReject(l, [standing(false), standing(true)], T0)).toBe('Flagged');
    // A flag runs out at flag_until.
    expect(junkOpenTabReject(l, [{ ...standing(true), flagUntil: T0 }], T0)).toBe('BadSignature');
    expect(factsText(4n, null, [], T0)).toBe('line 4 missing');
  });

  it('writes the node’s answers with the contract’s error names', () => {
    expect(outcomeText({ tag: 'reject', code: -7316 })).toBe('-7316 Flagged');
    expect(outcomeText({ tag: 'reject', code: -1 })).toBe('-1 (not a tab_bureau code)');
    expect(outcomeText({ tag: 'failure', reason: 'OutOfEnergy' })).toBe('failure OutOfEnergy');
    expect(spendText({ tag: 'success', returnValue: encodeSpendDecision({ go: false, code: 4, reason: 'OwnerDefaulted' }) })).toBe('NoGo(4 OwnerDefaulted)');
    expect(spendText({ tag: 'reject', code: -7300 })).toBe('-7300 ParseParams');
    expect(spendText({ tag: 'success', returnValue: new Uint8Array([7]) })).toMatch(/^undecodable SpendDecision/);
  });

  it('prints a table per block, every value escaped', async () => {
    const r = await run(fakeNode({ answer: (c) => (c.entrypoint === 'clearFlag' ? { tag: 'failure', reason: 'Bad\u001b[2Jreason' } : undefined) }));
    const text = renderAttacks(r);
    expect(text.split('\n')[0]).toBe('FAIL tab_bureau <13064,0>: requests it must refuse, dry-run on testnet');
    expect(text).toContain('\nFAIL at the last finalized block, height 900\n');
    // Columns line up under the header; a value longer than a column (an error) runs past it on its row.
    const lines = text.split('\n');
    const header = lines.find((l) => l.startsWith('  RESULT'))!;
    expect(header).toMatch(/^ {2}RESULT {2}ENTRYPOINT +EXPECTED +GOT +ATTEMPT$/);
    const first = lines.find((l) => l.endsWith('wrong owner: openLine sent by the agent wallet, not the agent owner'))!;
    expect(first).toMatch(/^ {2}PASS {4}openLine +-7308 NotAgentOwner +-7308 NotAgentOwner +wrong owner/);
    expect(first.indexOf('-7308')).toBe(header.indexOf('EXPECTED'));
    expect(first.lastIndexOf('-7308')).toBe(header.indexOf('GOT'));
    expect(first.indexOf('wrong owner')).toBe(header.indexOf('ATTEMPT'));
    expect(text).toContain('  FAIL    clearFlag       -7301 Unauthorized      failure Bad\\u001b[2Jreason  not the admin:');
    expect(text).not.toContain('\u001b');
  });

  it('starts from the transactions the committed run records list', () => {
    const record = (id: string) =>
      JSON.parse(readFileSync(fileURLToPath(new URL(`../../../e2e/runs/${id}.json`, import.meta.url)), 'utf8')) as { transactions: { hash: string; kind: string; expect?: { tabId?: string; lineId?: string; rejectCode?: number } }[] };
    const kindOf = (id: string, hash: string) => record(id).transactions.find((t) => t.hash === hash);
    expect(kindOf(S.run, S.openLine)).toMatchObject({ kind: 'openLine', expect: { lineId: String(S.line) } });
    expect(kindOf(S.run, S.openTab)).toMatchObject({ kind: 'openTab', expect: { tabId: String(S.tab) } });
    expect(kindOf(S.run, S.settleTab)).toMatchObject({ kind: 'settleTab', expect: { tabId: String(S.tab) } });
    expect(kindOf(S.run, S.reportDefault)).toMatchObject({ kind: 'reportDefault', expect: { tabId: String(S.defaultedTab) } });
    expect(kindOf(S.extendedRun, S.flaggedOpenLine)).toMatchObject({ kind: 'openLine', expect: { rejectCode: bureauErrorCode('Flagged') } });
  });
});

function quietIo(env: Record<string, string> = {}): { io: CliIo; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: {
      stdout: (t) => void out.push(t),
      stderr: (t) => void err.push(t),
      env,
      readFile: async () => new Uint8Array(),
      writeFile: async () => undefined,
      fetch: async () => new Response(null, { status: 599 }),
      now: () => Date.now(),
      prompt: async () => '',
    },
  };
}

function attacksEnv(fake: Fake | null, genesis = TESTNET_GENESIS_HEX) {
  return (io: CliIo, config: CliConfig): CommandEnv => ({
    io,
    config,
    verifyChain: async () => {
      if (fake === null) throw new Error('no chain');
      return { ...fake.chain, genesis: async () => genesis };
    },
    ...(fake === null ? {} : { bureauDryRun: async () => fake.dryRun }),
    agentRegistry: async () => {
      throw new Error('no agent registry');
    },
    indexer: () => null,
    onboardChain: async () => {
      throw new Error('no onboard chain');
    },
    mcp: async () => null,
    settler: () => {
      throw new Error('no settler');
    },
    cardFetcher: () => ({ fetch: async () => ({ ok: false as const, error: 'no network' }) }),
    close: async () => undefined,
  });
}

describe('opentab verify attacks', () => {
  it('prints the table and exits 0 when every answer is as expected, 1 otherwise', async () => {
    const c = quietIo();
    expect(await runCli(['verify', 'attacks'], c.io, attacksEnv(fakeNode()))).toBe(0);
    expect(c.out.join('')).toMatch(/^PASS tab_bureau <13064,0>: requests it must refuse, dry-run on testnet\n {2}ok {3}every request answered as expected: 35 of 35 \(33 refusals, 2 controls\)\n/);
    expect(c.out.join('')).toContain('  RESULT  ENTRYPOINT');
    const bad = quietIo();
    expect(await runCli(['verify', 'attacks'], bad.io, attacksEnv(fakeNode({ answer: (call) => (call.entrypoint === 'registerSeller' ? OK : undefined) })))).toBe(1);
    expect(bad.out.join('')).toContain('every request answered as expected: 33 of 35 (33 refusals, 2 controls)');
  });

  it('prints the report as JSON with --json: each case with its entrypoint, expected and got', async () => {
    const c = quietIo();
    expect(await runCli(['verify', 'attacks', '--json'], c.io, attacksEnv(fakeNode()))).toBe(0);
    const r = JSON.parse(c.out.join('')) as Report;
    expect(r.ok).toBe(true);
    expect(r.children[3]?.children[0]).toMatchObject({
      subject: 'replayed settlement: the same close and amount again after it settled',
      ok: true,
      facts: { entrypoint: 'settleTab', expected: '-7325 AmountMismatch', got: '-7325 AmountMismatch' },
    });
  });

  it('refuses an argument, another bureau, another network and an environment without dry runs', async () => {
    const arg = quietIo();
    expect(await runCli(['verify', 'attacks', 'x'], arg.io, attacksEnv(fakeNode()))).toBe(2);
    expect(arg.err.join('')).toContain('opentab: usage: verify attacks takes no argument');
    const other = quietIo({ OPENTAB_BUREAU: '<13065,0>' });
    expect(await runCli(['verify', 'attacks'], other.io, attacksEnv(fakeNode()))).toBe(2);
    expect(other.err.join('')).toContain('verify attacks runs against the testnet bureau <13064,0> only');
    const mainnet = quietIo();
    expect(await runCli(['verify', 'attacks'], mainnet.io, attacksEnv(fakeNode(), '00'.repeat(32)))).toBe(1);
    expect(mainnet.err.join('')).toMatch(/^opentab: wrong_network: /);
    const none = quietIo();
    expect(await runCli(['verify', 'attacks'], none.io, attacksEnv(null))).toBe(2);
    expect(none.err.join('')).toContain('verify attacks is not available in this environment');
  });

  it('is listed in the usage', async () => {
    const c = quietIo();
    expect(await runCli(['--help'], c.io, attacksEnv(null))).toBe(0);
    expect(c.out.join('')).toContain('\n  verify attacks [--timeout <s>] ');
  });
});

