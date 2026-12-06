/**
 * FakeBureau against the contract it stands in for (contracts/tab_bureau/src/contract.rs): the
 * standing effects of settleTab and their event order, the reject codes, the seller's daily budget
 * and closeTab. Every case drives `execute` directly with parameters signed by TEST-ONLY keys.
 */
import {
  type AgentView,
  CloseAckV1Codec,
  closeAckFor,
  type CloseVoucherV1,
  CloseVoucherV1Codec,
  ed25519KeyId,
  ed25519Sign,
  ed25519PublicKey,
  type ExternalKeyId,
  encodeCloseTabParams,
  encodeOpenTabParams,
  encodeReportDefaultParams,
  encodeSettleTabParams,
  type LineView,
  PROOF_SCHEME_ETHEREUM_PERSONAL_SIGN,
  PROOF_SCHEME_SOLANA_ED25519,
  secp256k1KeyId,
  secp256k1PublicKey,
  secp256k1SignEip191,
  type SellerView,
  sha256,
  type TabAgreementV1,
  TabAgreementV1Codec,
  utf8,
  VoucherV1Codec,
} from '@opentab/codec';
import { describe, expect, it } from 'vitest';
import { BureauReject, buyerCloseAt, DEFAULT_MIN_STEP, FakeBureau } from '../src/fakeBureau.js';
import { BUREAU, CCD, GENESIS } from '../src/loop.js';
import { testAccount, type TestAccount, testSeed } from '../src/world.js';

const T = 1_795_000_000_000n;
const DAY = 86_400_000n;
const SETTLE_WINDOW = 600_000n;

interface P {
  readonly token: bigint;
  readonly owner: TestAccount;
  readonly wallet: TestAccount;
  readonly seed: Uint8Array;
}

function party(label: string, token: bigint): P {
  return { token, owner: testAccount(`fb ${label} owner`), wallet: testAccount(`fb ${label} wallet`), seed: testSeed(`fb session ${label}`) };
}

const keyIdOf = (p: P) => ed25519KeyId(ed25519PublicKey(p.seed));

const BUYER = party('buyer', 101n);
const SELLER1 = party('seller 1', 201n);
/** Another seller agent of seller 1's owner: one owner steps a standing key once. */
const SELLER1B: P = { ...party('seller 1b', 203n), owner: SELLER1.owner };
const SELLER2 = party('seller 2', 202n);
const STRANGER = testAccount('fb stranger');

function agent(p: P, over: Partial<AgentView> = {}): AgentView {
  return {
    tokenId: p.token,
    ownerAccount: p.owner.raw,
    agentUri: null,
    metadataHash: null,
    externalReference: null,
    agentWallet: p.wallet.raw,
    status: 'Active',
    registeredAt: T - DAY,
    revokedAt: null,
    revocationReason: null,
    onChainMetadata: [],
    ...over,
  };
}

function lineView(over: Partial<LineView> = {}): LineView {
  return {
    buyerToken: BUYER.token,
    owner: BUYER.owner.raw,
    buyerWallet: BUYER.wallet.raw,
    sessionKey: keyIdOf(BUYER),
    tier: 0,
    standingKey: { kind: 'account', account: BUYER.owner.raw },
    lineLimit: 1_000n * CCD,
    perSellerMax: 500n * CCD,
    maxCycleMs: DAY,
    validUntil: T + 30n * DAY,
    openTotal: 0n,
    ci: false,
    status: 'Active',
    steppedBy: [],
    openTabs: [],
    termsHash: sha256(utf8('fb terms')),
    openedAt: T - 3_600_000n,
    ...over,
  };
}

function sellerView(p: P, maxNewTabsPerDay = 100): SellerView {
  return {
    owner: p.owner.raw,
    wallet: p.wallet.raw,
    idp: 0,
    createdAt: T - 365n * DAY,
    sessionKey: keyIdOf(p),
    policy: { maxTabLimit: 200n * CCD, minBuyerTier: 0, minBuyerK: 0, minCycleMs: 60_000n, maxCycleMs: DAY, maxNewTabsPerDay, priceScheduleHash: sha256(utf8('fb prices')), admitBadgeInvalid: false },
    registeredAt: T - DAY,
    day: T / DAY,
    tabsToday: 0,
  };
}

function world(o: { maxNewTabsPerDay?: number; line?: Partial<LineView> } = {}): FakeBureau {
  const b = new FakeBureau({ genesis: GENESIS, address: BUREAU, maxLanes: 16, settleWindowMs: SETTLE_WINDOW, flagTtlMs: 7n * DAY });
  for (const p of [BUYER, SELLER1, SELLER1B, SELLER2]) {
    b.setAgent(agent(p));
    b.bindKey({ owner: p.owner.raw, externalKey: keyIdOf(p), proofScheme: PROOF_SCHEME_SOLANA_ED25519, metadata: [], status: 'Active', lastUpdated: T - DAY });
  }
  for (const p of [SELLER1, SELLER1B, SELLER2]) b.setSeller(p.token, sellerView(p, o.maxNewTabsPerDay));
  b.setLine(1n, lineView(o.line));
  return b;
}

let nonce = 0n;

/** How the buyer signs: its ed25519 session seed by default; an EVM line signs EIP-191 (spec §2.0). */
type BuyerSign = (message: Uint8Array) => Uint8Array;
const edSign: BuyerSign = (m) => ed25519Sign(m, BUYER.seed);

function openParams(seller: P, o: { limit?: bigint; cycleMs?: bigint; graceMs?: bigint; now?: bigint; sign?: BuyerSign } = {}): Uint8Array {
  const agreement: TabAgreementV1 = {
    genesis: GENESIS,
    bureau: BUREAU,
    lineId: 1n,
    sellerToken: seller.token,
    sellerWallet: seller.wallet.raw,
    limit: o.limit ?? 150n * CCD,
    cycleMs: o.cycleMs ?? 3_600_000n,
    graceMs: o.graceMs ?? 60_000n,
    maxLanes: 2,
    priceScheduleHash: sha256(utf8('fb prices')),
    termsHash: sha256(utf8('fb terms')),
    handshakeHash: sha256(utf8('fb handshake')),
    nonce: ++nonce,
    expiry: (o.now ?? T) + 600_000n,
  };
  const buyerSig = (o.sign ?? edSign)(TabAgreementV1Codec.encode(agreement));
  return encodeOpenTabParams({ agreement, buyerSig, sellerSig: TabAgreementV1Codec.sign(agreement, seller.seed) });
}

function open(b: FakeBureau, seller: P, o: Parameters<typeof openParams>[1] = {}): bigint {
  const fx = b.execute('openTab', openParams(seller, o), { sender: BUYER.wallet.raw, amount: 0n, now: o.now ?? T }, true);
  const e = fx.events[0];
  if (e?.type !== 'TabOpened') throw new Error('no TabOpened');
  return e.tabId;
}

function settle(b: FakeBureau, tabId: bigint, o: { cycle: number; lane0: { seq: bigint; charged: bigint }; ack: boolean; now: bigint; sign?: BuyerSign }) {
  const tab = b.tabOf(tabId)!;
  const close: CloseVoucherV1 = {
    genesis: GENESIS,
    bureau: BUREAU,
    tabId,
    cycle: o.cycle,
    lanes: [{ lane: 0, seq: o.lane0.seq, chargedCumulative: o.lane0.charged, lastReceiptHash: sha256(utf8(`fb receipt ${tabId}/${o.lane0.seq}`)) }],
    total: o.lane0.charged + (tab.lanes[1]?.chargedCumulative ?? 0n),
    issuedAt: o.now,
  };
  const seller = [SELLER1, SELLER1B, SELLER2].find((p) => p.token === tab.sellerToken)!;
  const parameter = encodeSettleTabParams({
    close,
    buyerSig: (o.sign ?? edSign)(CloseVoucherV1Codec.encode(close)),
    ackSig: o.ack ? CloseAckV1Codec.sign(closeAckFor(close), seller.seed) : null,
  });
  return b.execute('settleTab', parameter, { sender: BUYER.wallet.raw, amount: close.total - tab.settledTotal, now: o.now }, true);
}

/** reportDefault of cycle 0 from `sender`, proven by one buyer voucher on lane 0. */
function reportParams(b: FakeBureau, tabId: bigint, acked: bigint, withReportSig = false, sign: BuyerSign = edSign): Uint8Array {
  const tab = b.tabOf(tabId)!;
  const voucher = {
    genesis: GENESIS,
    bureau: BUREAU,
    tabId,
    lane: 0,
    seq: 2n,
    ackedCumulative: acked,
    maxPrice: CCD,
    requestHash: sha256(utf8('fb request')),
    prevReceiptHash: sha256(utf8('fb prev')),
    issuedAt: tab.openedAt + 1_000n,
  };
  return encodeReportDefaultParams({ tabId, cycle: 0, vouchers: [{ voucher, sig: sign(VoucherV1Codec.encode(voucher)) }], reportSig: withReportSig ? new Uint8Array(64) : null });
}

const rejectOf = (f: () => unknown): string => {
  try {
    f();
  } catch (e) {
    if (e instanceof BureauReject) return e.reason;
    throw e;
  }
  return 'accepted';
};

const OWNER_KEY = { kind: 'account' as const, account: BUYER.owner.raw };

describe('FakeBureau settleTab: the contract’s standing block and event order', () => {
  it('steps the ladder on an OnTime, acked settlement of at least min_step, once per seller owner', () => {
    const b = world();
    expect(DEFAULT_MIN_STEP).toBe(100n * CCD);
    // Below min_step: an on-time cycle, no step.
    const small = open(b, SELLER1);
    expect(settle(b, small, { cycle: 0, lane0: { seq: 5n, charged: 99n * CCD }, ack: true, now: T + 1_000n }).events.map((e) => e.type)).toEqual(['TabSettled']);
    expect(b.standingOf(OWNER_KEY)).toMatchObject({ k: 0, onTimeCycles: 1 });

    // At min_step, acked: TabSettled, then CapStepped for the line with k = 1.
    const first = open(b, SELLER1);
    const fx = settle(b, first, { cycle: 0, lane0: { seq: 4n, charged: 100n * CCD }, ack: true, now: T + 2_000n });
    expect(fx.events).toEqual([
      { type: 'TabSettled', tabId: first, cycle: 0, onTime: true, acked: true },
      { type: 'CapStepped', lineId: 1n, k: 1 },
    ]);
    expect(fx.transfers).toEqual([{ to: SELLER1.wallet.raw, amount: 100n * CCD }]);
    expect(b.standingOf(OWNER_KEY)).toMatchObject({ k: 1, onTimeCycles: 2 });
    expect(b.lineOf(1n)?.steppedBy).toEqual([SELLER1.owner.raw]);

    // Another agent of the same seller owner does not step the key again.
    const again = open(b, SELLER1B);
    expect(settle(b, again, { cycle: 0, lane0: { seq: 4n, charged: 100n * CCD }, ack: true, now: T + 3_000n }).events.map((e) => e.type)).toEqual(['TabSettled']);
    expect(b.standingOf(OWNER_KEY).k).toBe(1);

    // Without a CloseAck nothing steps and the cycle is not counted on time.
    const unacked = open(b, SELLER2);
    expect(settle(b, unacked, { cycle: 0, lane0: { seq: 4n, charged: 100n * CCD }, ack: false, now: T + 4_000n }).events).toEqual([
      { type: 'TabSettled', tabId: unacked, cycle: 0, onTime: true, acked: false },
    ]);
    expect(b.standingOf(OWNER_KEY)).toMatchObject({ k: 1, onTimeCycles: 3 });

    // A second owner's acked settlement steps it to k = 2.
    const second = open(b, SELLER2, { limit: 120n * CCD });
    expect(settle(b, second, { cycle: 0, lane0: { seq: 1n, charged: 110n * CCD }, ack: true, now: T + 5_000n }).events.at(-1)).toEqual({ type: 'CapStepped', lineId: 1n, k: 2 });
    expect(b.lineOf(1n)?.steppedBy).toEqual([SELLER1.owner.raw, SELLER2.owner.raw]);
    expect(b.state.balance).toBe(0n);
  });

  it('logs TabSettled before DefaultCured, releases the default, and a default resets the ladder', () => {
    const b = world();
    const stepping = open(b, SELLER2);
    settle(b, stepping, { cycle: 0, lane0: { seq: 4n, charged: 100n * CCD }, ack: true, now: T + 1_000n });
    expect(b.standingOf(OWNER_KEY).k).toBe(1);

    const d = open(b, SELLER1, { limit: 5n * CCD, cycleMs: 60_000n, graceMs: 6_000n, now: T + 2_000n });
    const opensAt = T + 2_000n + 60_000n + 6_000n + SETTLE_WINDOW;
    const reported = b.execute('reportDefault', reportParams(b, d, 2n * CCD), { sender: SELLER1.wallet.raw, amount: 0n, now: opensAt }, true);
    expect(reported.events.map((e) => e.type)).toEqual(['DefaultReported']);
    expect(b.standingOf(OWNER_KEY)).toMatchObject({ k: 0, openDefaults: 1, defaultsTotal: 1 });

    const now = opensAt + 1_000n;
    const cycle = Number((now - (T + 2_000n)) / 60_000n);
    const cure = settle(b, d, { cycle, lane0: { seq: 2n, charged: 2n * CCD }, ack: true, now });
    expect(cure.events).toEqual([
      { type: 'TabSettled', tabId: d, cycle, onTime: false, acked: true },
      { type: 'DefaultCured', tabId: d },
    ]);
    expect(b.tabOf(d)).toMatchObject({ status: 'Active', curedAt: now });
    expect(b.standingOf(OWNER_KEY)).toMatchObject({ openDefaults: 0, defaultsTotal: 1, k: 0 });

    // The default cleared the stepping owners, so seller 2's owner may step the key again.
    const after = open(b, SELLER2, { now });
    expect(settle(b, after, { cycle: 0, lane0: { seq: 4n, charged: 100n * CCD }, ack: true, now: now + 1_000n }).events.at(-1)).toEqual({ type: 'CapStepped', lineId: 1n, k: 1 });
  });
});

describe('FakeBureau reject codes and the daily budget', () => {
  it('answers each refusal with the contract’s code', () => {
    // The line's validity ran out: Expired (a Closed line is LineNotActive).
    expect(rejectOf(() => open(world({ line: { validUntil: T } }), SELLER1))).toBe('Expired');
    expect(rejectOf(() => open(world({ line: { status: 'Closed' } }), SELLER1))).toBe('LineNotActive');
    // The seller agent has no wallet.
    const noWallet = world();
    noWallet.setAgent(agent(SELLER1, { agentWallet: null }));
    expect(rejectOf(() => open(noWallet, SELLER1))).toBe('NoAgentWallet');
    // The buyer agent changed hands since the line opened.
    const moved = world();
    moved.setAgent(agent(BUYER, { ownerAccount: STRANGER.raw }));
    expect(rejectOf(() => open(moved, SELLER1))).toBe('NotAgentOwner');
    // The seller agent belongs to the line's owner: self-dealing.
    const self = world();
    self.setAgent(agent(SELLER1, { ownerAccount: BUYER.owner.raw }));
    expect(rejectOf(() => open(self, SELLER1))).toBe('SameOwner');
    // A relay without the seller's ReportV1 is not allowed to report.
    const b = world();
    const d = open(b, SELLER1, { limit: 5n * CCD, cycleMs: 60_000n, graceMs: 6_000n });
    const at = T + 60_000n + 6_000n + SETTLE_WINDOW;
    expect(rejectOf(() => b.execute('reportDefault', reportParams(b, d, CCD), { sender: STRANGER.raw, amount: 0n, now: at }, true))).toBe('Unauthorized');
    expect(rejectOf(() => b.execute('reportDefault', reportParams(b, d, CCD, true), { sender: STRANGER.raw, amount: 0n, now: at }, true))).toBe('BadSignature');
  });

  it('refuses attached CCD before it parses the parameter (ensure_no_amount first), and a total under the settled one', () => {
    const b = world();
    const junk = Uint8Array.from([1, 2, 3]);
    for (const entrypoint of ['openTab', 'reportDefault', 'closeTab']) {
      expect(rejectOf(() => b.execute(entrypoint, junk, { sender: BUYER.wallet.raw, amount: 1n, now: T }, true)), entrypoint).toBe('NonZeroAmount');
      expect(rejectOf(() => b.execute(entrypoint, junk, { sender: BUYER.wallet.raw, amount: 0n, now: T }, true)), entrypoint).toBe('ParseParams');
    }
    // settleTab is payable: a malformed parameter is ParseParams whatever is attached.
    expect(rejectOf(() => b.execute('settleTab', junk, { sender: BUYER.wallet.raw, amount: 1n, now: T }, true))).toBe('ParseParams');
    // `new_total - settled_total` underflows: TotalMismatch, not AmountMismatch.
    const t = open(b, SELLER1, { limit: 10n * CCD });
    b.state.tabs.set(t, { ...b.tabOf(t)!, settledTotal: 5n * CCD });
    expect(rejectOf(() => settle(b, t, { cycle: 0, lane0: { seq: 1n, charged: CCD }, ack: true, now: T + 1_000n }))).toBe('TotalMismatch');
  });

  it('counts a seller’s new tabs per UTC day and refuses past its policy with DailyBudget', () => {
    const b = world({ maxNewTabsPerDay: 2 });
    open(b, SELLER1, { limit: CCD });
    open(b, SELLER1, { limit: CCD });
    expect(b.sellerOf(SELLER1.token)).toMatchObject({ day: T / DAY, tabsToday: 2 });
    expect(rejectOf(() => open(b, SELLER1, { limit: CCD }))).toBe('DailyBudget');
    // Another seller has a budget of its own; the next UTC day starts again.
    expect(rejectOf(() => open(b, SELLER2, { limit: CCD }))).toBe('accepted');
    const tomorrow = (T / DAY + 1n) * DAY;
    expect(rejectOf(() => open(b, SELLER1, { limit: CCD, now: tomorrow }))).toBe('accepted');
    expect(b.sellerOf(SELLER1.token)).toMatchObject({ day: tomorrow / DAY, tabsToday: 1 });
  });
});

describe('FakeBureau closeTab', () => {
  const close = (b: FakeBureau, tabId: bigint, sender: Uint8Array, now: bigint, amount = 0n) => b.execute('closeTab', encodeCloseTabParams(tabId), { sender, amount, now }, true);

  it('closes at once for the seller side and releases the tab’s limit from the line', () => {
    const b = world();
    const t = open(b, SELLER1, { limit: 10n * CCD });
    expect(b.lineOf(1n)).toMatchObject({ openTotal: 10n * CCD, openTabs: [t] });
    expect(close(b, t, SELLER1.wallet.raw, T + 1_000n).events).toEqual([{ type: 'TabClosed', tabId: t }]);
    expect(b.tabOf(t)?.status).toBe('Closed');
    expect(b.lineOf(1n)).toMatchObject({ openTotal: 0n, openTabs: [] });
    expect(rejectOf(() => close(b, t, SELLER1.wallet.raw, T + 2_000n))).toBe('TabNotActive');
  });

  it('takes two steps from the buyer side: a request that stops credit, then the close after the seller’s window', () => {
    const b = world();
    const t = open(b, SELLER1, { limit: 10n * CCD, cycleMs: 60_000n, graceMs: 6_000n });
    expect(close(b, t, BUYER.wallet.raw, T + 1_000n).events).toEqual([]);
    expect(b.tabOf(t)?.closeRequestedAt).toBe(T + 1_000n);
    expect(b.checkSpend(t, 1n, T + 2_000n)).toMatchObject({ go: false, reason: 'TabNotActive' });
    expect(rejectOf(() => close(b, t, BUYER.owner.raw, T + 2_000n))).toBe('TooEarly');
    const at = buyerCloseAt(b.tabOf(t)!, b.lineOf(1n)!.validUntil);
    // Credit stopped at the request (+ 60 s slack, cycle 1); the seller can report cycle 1 from its end
    // + grace + settle window, and keeps max(settle window, cycle) to do so.
    expect(at).toBe(T + 2n * 60_000n + 6_000n + SETTLE_WINDOW + SETTLE_WINDOW);
    expect(rejectOf(() => close(b, t, BUYER.wallet.raw, at - 1n))).toBe('TooEarly');
    expect(close(b, t, BUYER.wallet.raw, at).events).toEqual([{ type: 'TabClosed', tabId: t }]);
  });

  it('refuses anyone else, attached CCD and a malformed parameter', () => {
    const b = world();
    const t = open(b, SELLER1, { limit: CCD });
    expect(rejectOf(() => close(b, t, STRANGER.raw, T + 1_000n))).toBe('Unauthorized');
    expect(rejectOf(() => close(b, t, SELLER1.wallet.raw, T + 1_000n, 1n))).toBe('NonZeroAmount');
    expect(rejectOf(() => b.execute('closeTab', Uint8Array.from([...encodeCloseTabParams(t), 0]), { sender: SELLER1.wallet.raw, amount: 0n, now: T + 1_000n }, true))).toBe('ParseParams');
    expect(rejectOf(() => close(b, 999n, SELLER1.wallet.raw, T + 1_000n))).toBe('NotFound');
    expect(b.tabOf(t)?.status).toBe('Active');
  });
});

describe('FakeBureau with an EVM buyer key (spec §1.2, §2.0)', () => {
  const evmSecret = testSeed('fb evm buyer');
  const EVM_KEY: ExternalKeyId = secp256k1KeyId(secp256k1PublicKey(evmSecret), 'eip155:84532');
  const evmSign: BuyerSign = (m) => secp256k1SignEip191(m, evmSecret);

  function evmWorld(bind: { owner?: Uint8Array; status?: 'Active' | 'Revoked' } = {}): FakeBureau {
    const b = world({ line: { sessionKey: EVM_KEY } });
    b.bindKey({
      owner: bind.owner ?? BUYER.owner.raw,
      externalKey: EVM_KEY,
      proofScheme: PROOF_SCHEME_ETHEREUM_PERSONAL_SIGN,
      metadata: [],
      status: bind.status ?? 'Active',
      lastUpdated: T - DAY,
    });
    return b;
  }

  it('opens, settles and proves a default with EIP-191 signatures under the pinned eip155 key', () => {
    const b = evmWorld();
    const t = open(b, SELLER1, { sign: evmSign, limit: 10n * CCD });
    expect(b.checkSpend(t, CCD, T + 1_000n)).toMatchObject({ go: true });
    const fx = settle(b, t, { cycle: 0, lane0: { seq: 3n, charged: 3n * CCD }, ack: true, now: T + 2_000n, sign: evmSign });
    expect(fx.events.map((e) => e.type)).toEqual(['TabSettled']);
    expect(fx.transfers).toEqual([{ to: SELLER1.wallet.raw, amount: 3n * CCD }]);

    const d = open(b, SELLER2, { sign: evmSign, limit: 10n * CCD, cycleMs: 60_000n, graceMs: 6_000n });
    const tab = b.tabOf(d)!;
    const opensAt = tab.openedAt + tab.cycleMs + tab.graceMs + tab.settleWindowMs;
    const reported = b.execute('reportDefault', reportParams(b, d, 2n * CCD, false, evmSign), { sender: SELLER2.wallet.raw, amount: 0n, now: opensAt }, true);
    expect(reported.events.map((e) => e.type)).toContain('DefaultReported');
    expect(b.state.balance).toBe(0n);
  });

  it('takes no signature of the other scheme: ed25519 under an EVM line, EIP-191 under an ed25519 line', () => {
    expect(rejectOf(() => open(evmWorld(), SELLER1, { sign: edSign }))).toBe('BadSignature');
    expect(rejectOf(() => open(world(), SELLER1, { sign: evmSign }))).toBe('BadSignature');

    const b = evmWorld();
    const t = open(b, SELLER1, { sign: evmSign, limit: 10n * CCD });
    expect(rejectOf(() => settle(b, t, { cycle: 0, lane0: { seq: 1n, charged: CCD }, ack: false, now: T + 2_000n, sign: edSign }))).toBe('BadSignature');
  });

  it('refuses a pinned key that is not a buyer session key, and stops spending once the EVM key is displaced or revoked', () => {
    const uncompressed: ExternalKeyId = { namespace: 'eip155:84532', keyType: 'secp256k1-uncompressed', publicKey: new Uint8Array(65).fill(4) };
    const badForm = world({ line: { sessionKey: uncompressed } });
    expect(rejectOf(() => open(badForm, SELLER1, { sign: evmSign }))).toBe('KeyNotBound');
    const zeroChain = world({ line: { sessionKey: { ...EVM_KEY, namespace: 'eip155:0' } } });
    expect(rejectOf(() => open(zeroChain, SELLER1, { sign: evmSign }))).toBe('KeyNotBound');

    expect(rejectOf(() => open(evmWorld({ owner: STRANGER.raw }), SELLER1, { sign: evmSign }))).toBe('KeyNotBound');
    const b = evmWorld();
    const t = open(b, SELLER1, { sign: evmSign, limit: 10n * CCD });
    b.bindKey({ owner: STRANGER.raw, externalKey: EVM_KEY, proofScheme: PROOF_SCHEME_ETHEREUM_PERSONAL_SIGN, metadata: [], status: 'Active', lastUpdated: T });
    expect(b.checkSpend(t, CCD, T + 1_000n)).toMatchObject({ go: false, reason: 'KeyRevokedOrDisplaced' });
    const r = evmWorld();
    const u = open(r, SELLER1, { sign: evmSign, limit: 10n * CCD });
    r.bindKey({ owner: BUYER.owner.raw, externalKey: EVM_KEY, proofScheme: PROOF_SCHEME_ETHEREUM_PERSONAL_SIGN, metadata: [], status: 'Revoked', lastUpdated: T });
    expect(r.checkSpend(u, CCD, T + 1_000n)).toMatchObject({ go: false, reason: 'KeyRevokedOrDisplaced' });
  });
});
