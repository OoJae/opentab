/** Builders for synthetic tab_bureau transactions and views, encoded with the codec. */
import {
  accountAddressFromBase58,
  accountAddressToBase58,
  type BureauEvent,
  type CloseVoucherV1,
  encodeBureauEvent,
  encodeReportDefaultParams,
  encodeSettleTabParams,
  type ExternalKeyId,
  type LineView,
  type SellerView,
  sha256,
  type SignedVoucher,
  type StandingKey,
  type TabView,
  testnetGenesis,
  toHex,
  utf8,
} from '@opentab/codec';
import type { RawTx, Trace } from '../../src/chain/types.js';
import { BUREAU, txHash } from './chain.js';

/** A deterministic, valid account address from a label. */
export function addr(label: string): string {
  return accountAddressToBase58(sha256(utf8(`account ${label}`)));
}

/** Team accounts from docs/provenance.md (used as "ours"). */
export const O1 = '3dEYKfpWvasEeGJyfeRPvu28exxzWgn6jiXh98QaEYPZ6CDNBG';
export const W_METER = '3Wpy6RiSnkqdFnQxwNQKGa4gxwP7Yy5QsYnnChYzYN3ggHirsE';
export const W_NOTARY = '3hC6uLjLrh2SZ95XrjykJWdxAKpnAnbEGka8vbAgPcwbuCZDo1';
export const O2 = '4s68H3GkZLJmAGUvjpc6oN7soAMqBTmkcxFcxPQDd5yNUXiS2X';
export const W_SCOUT = '4Mv2yhiDpfZYvUvmUU8VPtXtXFuc1hPA8ErcLew8t34LFWTPgj';
export const SPONSOR = '3DG5CPMm8SX6yFymJBs8C37ijkenDa3irdVF47pcUZ87KEkXrE';
export const TEAM = [O1, W_METER, W_NOTARY, O2, W_SCOUT, SPONSOR];

export const bytes = (label: string, n = 32): Uint8Array => sha256(utf8(label)).subarray(0, n);
export const accountBytes = (a: string): Uint8Array => accountAddressFromBase58(a);

export function sessionKey(label: string): ExternalKeyId {
  return { namespace: 'ccdtab:session-v1', keyType: 'ed25519', publicKey: bytes(`key ${label}`) };
}

export interface BureauTxInput {
  readonly label: string;
  readonly index?: number;
  readonly sender: string;
  readonly sponsor?: string | null;
  readonly entrypoint: string;
  readonly parameter?: Uint8Array;
  readonly amount?: bigint;
  readonly events?: readonly BureauEvent[];
  readonly transfers?: readonly { readonly to: string; readonly amount: bigint }[];
  readonly cost?: bigint;
  readonly sponsorCost?: bigint;
}

/** A successful top-level tab_bureau call. */
export function bureauTx(i: BureauTxInput): RawTx {
  const traces: Trace[] = [];
  for (const t of i.transfers ?? []) traces.push({ tag: 'transferred', from: BUREAU, to: t.to, amount: t.amount });
  traces.push({
    tag: 'updated',
    contract: BUREAU,
    receiveName: `tab_bureau.${i.entrypoint}`,
    amount: i.amount ?? 0n,
    parameter: toHex(i.parameter ?? new Uint8Array(0)),
    instigator: i.sender,
    events: (i.events ?? []).map((e) => toHex(encodeBureauEvent(e))),
  });
  const sponsored = i.sponsor !== undefined && i.sponsor !== null;
  return {
    hash: txHash(i.label),
    index: i.index ?? 0,
    kind: 'update',
    sender: i.sender,
    sponsor: i.sponsor ?? null,
    costMicroCcd: sponsored ? 0n : (i.cost ?? 10_000n),
    sponsorCostMicroCcd: sponsored ? (i.sponsorCost ?? i.cost ?? 10_000n) : 0n,
    traces,
    transfer: null,
    data: null,
    init: null,
    rejected: null,
  };
}

/**
 * The admin's tab_bureau `upgrade` as the node reports it: the bureau logs ParamsChanged (what 4)
 * and calls `upgrade`, so the trace is Interrupted (with that event), Upgraded, Resumed, Updated.
 */
export function upgradeTx(label: string, sender: string, from: string, to: string, index = 0): RawTx {
  return {
    hash: txHash(label),
    index,
    kind: 'update',
    sender,
    sponsor: null,
    costMicroCcd: 11_000n,
    sponsorCostMicroCcd: 0n,
    traces: [
      { tag: 'interrupted', contract: BUREAU, events: [toHex(encodeBureauEvent({ type: 'ParamsChanged', what: 4 }))] },
      { tag: 'upgraded', contract: BUREAU, from, to },
      { tag: 'resumed', contract: BUREAU, success: true },
      { tag: 'updated', contract: BUREAU, receiveName: 'tab_bureau.upgrade', amount: 0n, parameter: `${to}00`, instigator: sender, events: [] },
    ],
    transfer: null,
    data: null,
    init: null,
    rejected: null,
  };
}

/** A CCD transfer (an x402 exact payment when sponsored). */
export function transferTx(label: string, sender: string, to: string, amount: bigint, sponsor: string | null, cost = 5_000n): RawTx {
  return {
    hash: txHash(label),
    index: 0,
    kind: 'transfer',
    sender,
    sponsor,
    costMicroCcd: sponsor === null ? cost : 0n,
    sponsorCostMicroCcd: sponsor === null ? 0n : cost,
    traces: [],
    transfer: { to, amount, asset: 'CCD' },
    data: null,
    init: null,
    rejected: null,
  };
}

export function settleParams(tabId: bigint, cycle: number, lanes: readonly { lane: number; seq: bigint; charged: bigint }[]): Uint8Array {
  const close: CloseVoucherV1 = {
    genesis: testnetGenesis(),
    bureau: BUREAU,
    tabId,
    cycle,
    lanes: lanes.map((l) => ({ lane: l.lane, seq: l.seq, chargedCumulative: l.charged, lastReceiptHash: bytes(`receipt ${tabId}/${l.lane}/${l.seq}`) })),
    total: lanes.reduce((a, l) => a + l.charged, 0n),
    issuedAt: 1_700_000_000_000n,
  };
  return encodeSettleTabParams({ close, buyerSig: new Uint8Array(64).fill(1), ackSig: null });
}

export function reportParams(tabId: bigint, cycle: number, voucherCount: number): Uint8Array {
  const vouchers: SignedVoucher[] = Array.from({ length: voucherCount }, (_, lane) => ({
    voucher: {
      genesis: testnetGenesis(),
      bureau: BUREAU,
      tabId,
      lane,
      seq: 5n,
      ackedCumulative: 4_000_000n,
      maxPrice: 1_000_000n,
      requestHash: bytes(`req ${lane}`),
      prevReceiptHash: bytes(`prev ${lane}`),
      issuedAt: 1_700_000_000_000n,
    },
    sig: new Uint8Array(64).fill(2),
  }));
  return encodeReportDefaultParams({ tabId, cycle, vouchers, reportSig: null });
}

export function sellerView(owner: string, wallet: string, label = 'seller'): SellerView {
  return {
    owner: accountBytes(owner),
    wallet: accountBytes(wallet),
    idp: 0,
    createdAt: 1_690_000_000_000n,
    sessionKey: sessionKey(label),
    policy: {
      maxTabLimit: 500_000_000n,
      minBuyerTier: 0,
      minBuyerK: 0,
      minCycleMs: 60_000n,
      maxCycleMs: 86_400_000n,
      maxNewTabsPerDay: 20,
      priceScheduleHash: bytes('prices'),
      admitBadgeInvalid: false,
    },
    registeredAt: 1_700_000_000_000n,
    day: 19_675n,
    tabsToday: 0,
  };
}

export function lineView(o: { owner: string; wallet: string | null; buyerToken: bigint; tier?: number; key?: StandingKey; ci?: boolean; status?: 'Active' | 'Closed'; openTabs?: bigint[] }): LineView {
  const tier = o.tier ?? 0;
  return {
    buyerToken: o.buyerToken,
    owner: accountBytes(o.owner),
    buyerWallet: o.wallet === null ? null : accountBytes(o.wallet),
    sessionKey: sessionKey(`buyer ${o.owner}`),
    tier,
    standingKey: o.key ?? { kind: 'account', account: accountBytes(o.owner) },
    lineLimit: 500_000_000n,
    perSellerMax: 200_000_000n,
    maxCycleMs: 3_600_000n,
    validUntil: 1_800_000_000_000n,
    openTotal: 0n,
    ci: o.ci ?? false,
    status: o.status ?? 'Active',
    steppedBy: [],
    openTabs: o.openTabs ?? [],
    termsHash: bytes(`terms ${o.owner}`),
    openedAt: 1_700_000_000_000n,
  };
}

export function tabView(o: { lineId: bigint; sellerToken: bigint; sellerOwner: string; sellerWallet: string; status?: TabView['status']; lanes?: number }): TabView {
  const lanes = o.lanes ?? 2;
  return {
    lineId: o.lineId,
    sellerToken: o.sellerToken,
    sellerOwner: accountBytes(o.sellerOwner),
    sellerWallet: accountBytes(o.sellerWallet),
    sellerKey: bytes('seller key'),
    limit: 100_000_000n,
    cycleMs: 3_600_000n,
    graceMs: 600_000n,
    settleWindowMs: 600_000n,
    maxLanes: lanes,
    openedAt: 1_700_000_000_000n,
    lanes: Array.from({ length: lanes }, () => ({ seq: 0n, chargedCumulative: 0n })),
    settledTotal: 0n,
    lastSettledCycle: null,
    lastSettledAt: null,
    lastAcked: false,
    lastOnTime: false,
    reportedTotal: 0n,
    status: o.status ?? 'Active',
    closeRequestedAt: null,
    curedAt: null,
    agreementHash: bytes('agreement'),
  };
}
