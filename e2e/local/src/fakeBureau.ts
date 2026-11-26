/**
 * A TypeScript stand-in for the subset of `tab_bureau` (spec §3) the local loop exercises, plus the
 * CIS-8004 and CIS-8 registry reads it depends on. TEST ONLY: it mirrors the contract's checks and
 * effects for `openTab`, `settleTab` (the attached CCD passes straight through to the tab's
 * snapshot seller wallet, so the bureau's balance is 0 after every call) and `reportDefault`, and
 * the views `tabOf`, `lineOf`, `sellerOf`, `standingOf` and `check_spend` (reasons in the
 * contract's order). Lines and sellers are seeded directly (openLine and registerSeller are out of
 * scope here; their own suites cover them).
 *
 * Every call runs on a copy of the state and commits only when it succeeds, like a transaction.
 */
import {
  type AgentView,
  agreementHash,
  bureauErrorCode,
  type BureauErrorName,
  type BureauEvent,
  bytesEqual,
  closeAckFor,
  CloseAckV1Codec,
  CloseVoucherV1Codec,
  type ContractAddress,
  contractAddressEqual,
  decodeOpenTabParams,
  decodeReportDefaultParams,
  decodeSettleTabParams,
  encodeExternalKeyId,
  encodeStandingKey,
  type ExternalKeyId,
  externalKeyIdEqual,
  KEY_TYPE_ED25519,
  type LineView,
  noGo,
  type OpenTabParams,
  type Registration,
  type ReportDefaultParams,
  reportFor,
  ReportV1Codec,
  type SellerView,
  SESSION_KEY_NAMESPACE,
  type SettleTabParams,
  type SpendDecision,
  type Standing,
  type StandingKey,
  TabAgreementV1Codec,
  type TabView,
  toHex,
  VoucherV1Codec,
  vouchersHash,
} from '@opentab/codec';

/** A contract rejection with its spec §3.11 code. */
export class BureauReject extends Error {
  override readonly name = 'BureauReject';
  readonly code: number;
  readonly reason: BureauErrorName;

  constructor(reason: BureauErrorName) {
    super(`tab_bureau rejected: ${reason}`);
    this.reason = reason;
    this.code = bureauErrorCode(reason);
  }
}

function reject(reason: BureauErrorName): never {
  throw new BureauReject(reason);
}

export interface FakeBureauConfig {
  readonly genesis: Uint8Array;
  readonly address: ContractAddress;
  readonly maxLanes: number;
  readonly settleWindowMs: bigint;
  readonly flagTtlMs: bigint;
}

export interface BureauState {
  sellers: Map<bigint, SellerView>;
  lines: Map<bigint, LineView>;
  tabs: Map<bigint, TabView>;
  /** By hex(encodeStandingKey). */
  standing: Map<string, Standing>;
  /** CIS-8004 agents by token id. */
  agents: Map<bigint, AgentView>;
  /** CIS-8 registrations by hex(encodeExternalKeyId). */
  keys: Map<string, Registration>;
  usedAgreements: Set<string>;
  nextTabId: bigint;
  /** The contract's own CCD balance; 0 between transactions (spec §3.1). */
  balance: bigint;
}

/** Who calls, with what attached, at which block time. */
export interface CallContext {
  readonly sender: Uint8Array;
  readonly amount: bigint;
  readonly now: bigint;
}

/** What a successful call did besides changing state. */
export interface CallEffects {
  readonly events: BureauEvent[];
  /** `invoke_transfer`s to accounts, in order. */
  readonly transfers: { readonly to: Uint8Array; readonly amount: bigint }[];
}

const MIN_CYCLE_MS = 60_000n;
const MAX_CYCLE_MS = 366n * 86_400_000n;
const MAX_OPEN_TABS = 32;

const ZERO_STANDING: Standing = { k: 0, openLimits: 0n, openDefaults: 0, flagUntil: 0n, defaultsTotal: 0, onTimeCycles: 0 };

function keyOf(key: StandingKey): string {
  return toHex(encodeStandingKey(key));
}

function sessionKey(key: ExternalKeyId): Uint8Array | null {
  return key.namespace === SESSION_KEY_NAMESPACE && key.keyType === KEY_TYPE_ED25519 && key.publicKey.length === 32 ? key.publicKey : null;
}

function cycleAt(tab: Pick<TabView, 'openedAt' | 'cycleMs'>, now: bigint): bigint {
  return now <= tab.openedAt ? 0n : (now - tab.openedAt) / tab.cycleMs;
}

export class FakeBureau {
  readonly config: FakeBureauConfig;
  state: BureauState;

  constructor(config: FakeBureauConfig) {
    this.config = config;
    this.state = {
      sellers: new Map(),
      lines: new Map(),
      tabs: new Map(),
      standing: new Map(),
      agents: new Map(),
      keys: new Map(),
      usedAgreements: new Set(),
      nextTabId: 1n,
      balance: 0n,
    };
  }

  // -- seeding -------------------------------------------------------------

  setAgent(agent: AgentView): void {
    this.state.agents.set(agent.tokenId, agent);
  }

  bindKey(registration: Registration): void {
    this.state.keys.set(toHex(encodeExternalKeyId(registration.externalKey)), registration);
  }

  setSeller(tokenId: bigint, seller: SellerView): void {
    this.state.sellers.set(tokenId, seller);
  }

  setLine(lineId: bigint, line: LineView): void {
    this.state.lines.set(lineId, line);
  }

  // -- calls ---------------------------------------------------------------

  /** Runs an entrypoint; commits the new state only when `commit` is set and the call succeeds. */
  execute(entrypoint: string, parameter: Uint8Array, ctx: CallContext, commit: boolean): CallEffects {
    const s = structuredClone(this.state);
    const fx: CallEffects = { events: [], transfers: [] };
    s.balance += ctx.amount;
    switch (entrypoint) {
      case 'openTab':
        this.#openTab(s, ctx, fx, parse(() => decodeOpenTabParams(parameter)));
        break;
      case 'settleTab':
        this.#settleTab(s, ctx, fx, parse(() => decodeSettleTabParams(parameter)));
        break;
      case 'reportDefault':
        this.#reportDefault(s, ctx, fx, parse(() => decodeReportDefaultParams(parameter)));
        break;
      default:
        reject('ParseParams');
    }
    if (s.balance !== 0n) throw new Error(`invariant broken: the bureau holds ${s.balance} microCCD after ${entrypoint}`);
    if (commit) this.state = s;
    return fx;
  }

  #openTab(s: BureauState, ctx: CallContext, fx: CallEffects, p: OpenTabParams): void {
    if (ctx.amount !== 0n) reject('NonZeroAmount');
    const a = p.agreement;
    if (!bytesEqual(a.genesis, this.config.genesis) || !contractAddressEqual(a.bureau, this.config.address)) reject('WrongDomain');
    if (ctx.now >= a.expiry) reject('Expired');
    const hash = toHex(agreementHash(a));
    if (s.usedAgreements.has(hash)) reject('Replay');
    const line = s.lines.get(a.lineId) ?? reject('NotFound');
    if (line.status !== 'Active' || ctx.now >= line.validUntil) reject('LineNotActive');
    if (ownerFlagged(s, line, ctx.now)) reject('Flagged');
    const buyerKey = sessionKey(line.sessionKey) ?? reject('KeyNotBound');
    if (!TabAgreementV1Codec.verify(a, p.buyerSig, buyerKey)) reject('BadSignature');
    const seller = s.sellers.get(a.sellerToken) ?? reject('UnknownSeller');
    const sellerAgent = s.agents.get(a.sellerToken);
    if (sellerAgent === undefined || sellerAgent.status !== 'Active') reject('AgentNotActive');
    if (sellerAgent.agentWallet === null || !bytesEqual(sellerAgent.agentWallet, seller.wallet) || !bytesEqual(a.sellerWallet, seller.wallet)) {
      reject('WalletChanged');
    }
    const buyerAccounts = [line.owner, ...(line.buyerWallet === null ? [] : [line.buyerWallet])];
    if (buyerAccounts.some((acc) => bytesEqual(acc, seller.owner) || bytesEqual(acc, seller.wallet))) reject('SameOwner');
    if (!bytesEqual(sellerAgent.ownerAccount, seller.owner)) reject('NotAgentOwner');
    const sellerKey = sessionKey(seller.sessionKey) ?? reject('KeyNotBound');
    if (!TabAgreementV1Codec.verify(a, p.sellerSig, sellerKey)) reject('BadSignature');
    const buyerAgent = s.agents.get(line.buyerToken);
    if (buyerAgent === undefined || buyerAgent.status !== 'Active' || !bytesEqual(buyerAgent.ownerAccount, line.owner)) reject('AgentNotActive');
    if (!keyBound(s, line.sessionKey, line.owner) || !keyBound(s, seller.sessionKey, seller.owner)) reject('KeyNotBound');
    if (a.maxLanes < 1 || a.maxLanes > this.config.maxLanes) reject('LaneOutOfRange');
    const policy = seller.policy;
    if (
      a.cycleMs < MIN_CYCLE_MS ||
      a.cycleMs > MAX_CYCLE_MS ||
      a.cycleMs < policy.minCycleMs ||
      a.cycleMs > policy.maxCycleMs ||
      a.cycleMs > line.maxCycleMs ||
      a.graceMs > a.cycleMs
    ) {
      reject('CycleOutOfRange');
    }
    const standing = standingOf(s, line.standingKey);
    if (line.tier < policy.minBuyerTier || standing.k < policy.minBuyerK) reject('SellerPolicy');
    // The contract's `seller_exposure`: the line's open tabs with the same seller owner or the same
    // seller token, so sellers with one owner share per_seller_max.
    const sellerOpen = line.openTabs.reduce((sum, id) => {
      const t = s.tabs.get(id);
      return t !== undefined && (bytesEqual(t.sellerOwner, seller.owner) || t.sellerToken === a.sellerToken) ? sum + t.limit : sum;
    }, 0n);
    if (
      a.limit === 0n ||
      line.openTabs.length >= MAX_OPEN_TABS ||
      a.limit > policy.maxTabLimit ||
      line.openTotal + a.limit > line.lineLimit ||
      sellerOpen + a.limit > line.perSellerMax
    ) {
      reject('OverLimit');
    }

    const tabId = s.nextTabId;
    s.nextTabId += 1n;
    s.usedAgreements.add(hash);
    s.tabs.set(tabId, {
      lineId: a.lineId,
      sellerToken: a.sellerToken,
      sellerOwner: seller.owner,
      sellerWallet: seller.wallet,
      sellerKey,
      limit: a.limit,
      cycleMs: a.cycleMs,
      graceMs: a.graceMs,
      settleWindowMs: this.config.settleWindowMs,
      maxLanes: a.maxLanes,
      openedAt: ctx.now,
      lanes: Array.from({ length: a.maxLanes }, () => ({ seq: 0n, chargedCumulative: 0n })),
      settledTotal: 0n,
      lastSettledCycle: null,
      lastSettledAt: null,
      lastAcked: false,
      lastOnTime: false,
      reportedTotal: 0n,
      status: 'Active',
      closeRequestedAt: null,
      curedAt: null,
      agreementHash: agreementHash(a),
    });
    s.lines.set(a.lineId, { ...line, openTotal: line.openTotal + a.limit, openTabs: [...line.openTabs, tabId] });
    fx.events.push({ type: 'TabOpened', tabId, lineId: a.lineId, sellerToken: a.sellerToken });
  }

  #settleTab(s: BureauState, ctx: CallContext, fx: CallEffects, p: SettleTabParams): void {
    const c = p.close;
    if (!bytesEqual(c.genesis, this.config.genesis) || !contractAddressEqual(c.bureau, this.config.address)) reject('WrongDomain');
    const tab = s.tabs.get(c.tabId) ?? reject('NotFound');
    if (tab.status === 'Closed') reject('TabNotActive');
    const line = s.lines.get(tab.lineId) ?? reject('NotFound');
    const buyerKey = sessionKey(line.sessionKey) ?? reject('KeyNotBound');
    if (!CloseVoucherV1Codec.verify(c, p.buyerSig, buyerKey)) reject('BadSignature');
    const lanes = tab.lanes.map((l) => ({ ...l }));
    let previous = -1;
    for (const st of c.lanes) {
      if (st.lane <= previous || st.lane >= tab.maxLanes) reject('LaneOutOfRange');
      previous = st.lane;
      const rec = lanes[st.lane] ?? reject('LaneOutOfRange');
      if (st.seq < rec.seq || st.chargedCumulative < rec.chargedCumulative) reject('LaneRegressed');
      lanes[st.lane] = { seq: st.seq, chargedCumulative: st.chargedCumulative };
    }
    const total = lanes.reduce((sum, l) => sum + l.chargedCumulative, 0n);
    if (c.total !== total) reject('TotalMismatch');
    const due = total - tab.settledTotal;
    if (due <= 0n || ctx.amount !== due) reject('AmountMismatch');
    const current = cycleAt(tab, ctx.now);
    const named = BigInt(c.cycle);
    if (named > current || named + 1n < current || c.cycle < (tab.lastSettledCycle ?? 0)) reject('CycleOutOfRange');
    const cycleStart = tab.openedAt + current * tab.cycleMs;
    const firstInCycle = tab.lastSettledAt === null || cycleAt(tab, tab.lastSettledAt) < current;
    const onTime = current === 0n || ctx.now <= cycleStart + tab.graceMs || (!firstInCycle && tab.lastOnTime);
    const acked = p.ackSig !== null && CloseAckV1Codec.verify(closeAckFor(c), p.ackSig, sellerKeyFor(s, tab));

    let status = tab.status;
    let curedAt = tab.curedAt;
    if (status === 'Defaulted' && total >= tab.reportedTotal) {
      status = 'Active';
      curedAt = ctx.now;
      for (const key of keysOf(line)) {
        const st = standingOf(s, key);
        s.standing.set(keyOf(key), { ...st, openDefaults: Math.max(0, st.openDefaults - 1) });
      }
      fx.events.push({ type: 'DefaultCured', tabId: c.tabId });
    }
    s.tabs.set(c.tabId, {
      ...tab,
      lanes,
      settledTotal: total,
      lastSettledCycle: c.cycle,
      lastSettledAt: ctx.now,
      lastAcked: acked,
      lastOnTime: onTime,
      status,
      curedAt,
    });
    // invoke_transfer: exactly the attached amount to the snapshot seller wallet.
    s.balance -= due;
    fx.transfers.push({ to: tab.sellerWallet, amount: due });
    fx.events.push({ type: 'TabSettled', tabId: c.tabId, cycle: c.cycle, onTime, acked });
  }

  #reportDefault(s: BureauState, ctx: CallContext, fx: CallEffects, p: ReportDefaultParams): void {
    if (ctx.amount !== 0n) reject('NonZeroAmount');
    if (p.vouchers.length > 16) reject('LaneOutOfRange');
    const tab = s.tabs.get(p.tabId) ?? reject('NotFound');
    if (tab.status === 'Closed') reject('TabNotActive');
    const cycleEnd = tab.openedAt + BigInt(p.cycle + 1) * tab.cycleMs;
    if (ctx.now < cycleEnd + tab.graceMs + tab.settleWindowMs) reject('TooEarly');
    const sellerSide = bytesEqual(ctx.sender, tab.sellerOwner) || bytesEqual(ctx.sender, tab.sellerWallet);
    if (!sellerSide) {
      const report = reportFor({
        genesis: this.config.genesis,
        bureau: this.config.address,
        tabId: p.tabId,
        cycle: p.cycle,
        vouchers: p.vouchers,
        openedAt: tab.openedAt,
        cycleMs: tab.cycleMs,
      });
      if (p.reportSig === null || !ReportV1Codec.verify(report, p.reportSig, sellerKeyFor(s, tab))) reject('BadSignature');
    }
    const line = s.lines.get(tab.lineId) ?? reject('NotFound');
    const buyerKey = sessionKey(line.sessionKey) ?? reject('KeyNotBound');
    const perLane = tab.lanes.map((l) => l.chargedCumulative);
    let previous = -1;
    for (const { voucher: v, sig } of p.vouchers) {
      if (v.tabId !== p.tabId || !bytesEqual(v.genesis, this.config.genesis) || !contractAddressEqual(v.bureau, this.config.address)) {
        reject('WrongDomain');
      }
      if (v.issuedAt < tab.openedAt || v.issuedAt > cycleEnd) reject('CycleOutOfRange');
      if (v.lane <= previous || v.lane >= tab.maxLanes) reject('LaneOutOfRange');
      previous = v.lane;
      if (!VoucherV1Codec.verify(v, sig, buyerKey)) reject('BadSignature');
      const recorded = perLane[v.lane] ?? 0n;
      if (v.ackedCumulative > recorded) perLane[v.lane] = v.ackedCumulative;
    }
    const sum = perLane.reduce((a, b) => a + b, 0n);
    const cap = tab.settledTotal + tab.limit;
    const proven = sum < cap ? sum : cap;
    if (proven <= tab.settledTotal || proven <= tab.reportedTotal) reject('NoDebt');

    const fresh = tab.status === 'Active';
    for (const key of keysOf(line)) {
      const st = standingOf(s, key);
      const flagUntil = ctx.now + this.config.flagTtlMs;
      s.standing.set(keyOf(key), {
        ...st,
        k: 0,
        openDefaults: st.openDefaults + (fresh ? 1 : 0),
        defaultsTotal: st.defaultsTotal + (fresh ? 1 : 0),
        flagUntil: st.flagUntil > flagUntil ? st.flagUntil : flagUntil,
      });
    }
    s.tabs.set(p.tabId, { ...tab, status: 'Defaulted', reportedTotal: proven });
    fx.events.push({ type: 'DefaultReported', tabId: p.tabId, evidenceHash: vouchersHash(p.vouchers) });
  }

  // -- views ---------------------------------------------------------------

  tabOf(tabId: bigint): TabView | null {
    return this.state.tabs.get(tabId) ?? null;
  }

  lineOf(lineId: bigint): LineView | null {
    return this.state.lines.get(lineId) ?? null;
  }

  sellerOf(tokenId: bigint): SellerView | null {
    return this.state.sellers.get(tokenId) ?? null;
  }

  standingOf(key: StandingKey): Standing {
    return standingOf(this.state, key);
  }

  agentOf(tokenId: bigint): AgentView | null {
    return this.state.agents.get(tokenId) ?? null;
  }

  ownerOfKey(key: ExternalKeyId): Registration | null {
    return this.state.keys.get(toHex(encodeExternalKeyId(key))) ?? null;
  }

  /** `check_spend` (spec §3.9): the contract's reasons in the contract's order. */
  checkSpend(tabId: bigint, amountAfter: bigint, now: bigint): SpendDecision {
    const s = this.state;
    const tab = s.tabs.get(tabId);
    if (tab === undefined || tab.status !== 'Active' || tab.closeRequestedAt !== null) return noGo('TabNotActive');
    const line = s.lines.get(tab.lineId);
    if (line === undefined || line.status !== 'Active') return noGo('LineNotActive');
    if (now >= line.validUntil) return noGo('LineExpired');
    if (ownerFlagged(s, line, now)) return noGo('OwnerDefaulted');
    const buyer = s.agents.get(line.buyerToken);
    if (buyer === undefined || buyer.status !== 'Active') return noGo('AgentRevoked');
    if (!bytesEqual(buyer.ownerAccount, line.owner)) return noGo('OwnerChanged');
    if (!keyBound(s, line.sessionKey, line.owner)) return noGo('KeyRevokedOrDisplaced');
    const seller = s.agents.get(tab.sellerToken);
    if (seller === undefined || seller.status !== 'Active') return noGo('SellerNotActive');
    const outstanding = amountAfter > tab.settledTotal ? amountAfter - tab.settledTotal : 0n;
    if (outstanding > tab.limit) return noGo('OverLimit');
    return { go: true };
  }
}

function parse<T>(decode: () => T): T {
  try {
    return decode();
  } catch {
    return reject('ParseParams');
  }
}

function standingOf(s: BureauState, key: StandingKey): Standing {
  return s.standing.get(keyOf(key)) ?? ZERO_STANDING;
}

/** The line's standing key and, for T1/T2, its linked owner account key (spec §3.4). */
function keysOf(line: LineView): StandingKey[] {
  return line.standingKey.kind === 'subject' ? [line.standingKey, { kind: 'account', account: line.owner }] : [line.standingKey];
}

function ownerFlagged(s: BureauState, line: LineView, now: bigint): boolean {
  return keysOf(line).some((key) => {
    const st = standingOf(s, key);
    return st.openDefaults > 0 && now < st.flagUntil;
  });
}

/** The displacement check (spec §3.5). */
function keyBound(s: BureauState, key: ExternalKeyId, owner: Uint8Array): boolean {
  const reg = s.keys.get(toHex(encodeExternalKeyId(key)));
  return reg !== undefined && reg.status === 'Active' && bytesEqual(reg.owner, owner) && externalKeyIdEqual(reg.externalKey, key) && sessionKey(key) !== null;
}

/** The seller key acks and reports are checked against: the current key while the owner is unchanged, else the snapshot. */
function sellerKeyFor(s: BureauState, tab: TabView): Uint8Array {
  const seller = s.sellers.get(tab.sellerToken);
  if (seller !== undefined && bytesEqual(seller.owner, tab.sellerOwner)) return sessionKey(seller.sessionKey) ?? tab.sellerKey;
  return tab.sellerKey;
}

