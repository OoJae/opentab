/**
 * tab_bureau views as API JSON, and the standing-key text form used in URLs: the owner account
 * (base58) for a T0 line, or the 32-byte subject key (hex) for a T1/T2 line.
 */
import {
  accountAddressFromBase58,
  accountAddressToBase58,
  type ExternalKeyId,
  fromHex,
  isAccountAddress,
  type LineView,
  type SellerView,
  type StandingKey,
  type TabView,
  toHex,
} from '@opentab/codec';
import type { LineViewJson, SellerViewJson, TabViewJson } from '@opentab/indexer-client';
import { iso } from '../ingest/eventData.js';

export function formatStandingKey(key: StandingKey): string {
  return key.kind === 'account' ? accountAddressToBase58(key.account) : toHex(key.subjectKey);
}

/** Parses the text form; null when it is neither a valid account address nor 32-byte hex. */
export function parseStandingKey(text: string): StandingKey | null {
  if (/^[0-9a-f]{64}$/.test(text)) return { kind: 'subject', subjectKey: fromHex(text, 32) };
  if (isAccountAddress(text)) return { kind: 'account', account: accountAddressFromBase58(text) };
  return null;
}

/** The owner account's standing key (linked key of T1/T2 lines). */
export function accountKey(owner: Uint8Array): StandingKey {
  return { kind: 'account', account: owner };
}

function keyJson(k: ExternalKeyId): { namespace: string; keyType: string; publicKey: string } {
  return { namespace: k.namespace, keyType: k.keyType, publicKey: toHex(k.publicKey) };
}

const optIso = (ms: bigint | null): string | null => (ms === null ? null : iso(ms));

export function sellerViewJson(token: bigint, v: SellerView): SellerViewJson {
  return {
    token: token.toString(),
    owner: accountAddressToBase58(v.owner),
    wallet: accountAddressToBase58(v.wallet),
    idp: v.idp,
    createdAt: iso(v.createdAt),
    sessionKey: keyJson(v.sessionKey),
    policy: {
      maxTabLimit: v.policy.maxTabLimit.toString(),
      minBuyerTier: v.policy.minBuyerTier,
      minBuyerK: v.policy.minBuyerK,
      minCycleMs: v.policy.minCycleMs.toString(),
      maxCycleMs: v.policy.maxCycleMs.toString(),
      maxNewTabsPerDay: v.policy.maxNewTabsPerDay.toString(),
      priceScheduleHash: toHex(v.policy.priceScheduleHash),
      admitBadgeInvalid: v.policy.admitBadgeInvalid,
    },
    registeredAt: iso(v.registeredAt),
    day: v.day.toString(),
    tabsToday: v.tabsToday.toString(),
  };
}

export function lineViewJson(lineId: bigint, v: LineView): LineViewJson {
  return {
    lineId: lineId.toString(),
    buyerToken: v.buyerToken.toString(),
    owner: accountAddressToBase58(v.owner),
    buyerWallet: v.buyerWallet === null ? null : accountAddressToBase58(v.buyerWallet),
    sessionKey: keyJson(v.sessionKey),
    tier: v.tier,
    standingKey: formatStandingKey(v.standingKey),
    lineLimit: v.lineLimit.toString(),
    perSellerMax: v.perSellerMax.toString(),
    maxCycleMs: v.maxCycleMs.toString(),
    validUntil: iso(v.validUntil),
    openTotal: v.openTotal.toString(),
    ci: v.ci,
    status: v.status,
    steppedBy: v.steppedBy.map((a) => accountAddressToBase58(a)),
    openTabs: v.openTabs.map((t) => t.toString()),
    termsHash: toHex(v.termsHash),
    openedAt: iso(v.openedAt),
  };
}

export function tabViewJson(tabId: bigint, v: TabView): TabViewJson {
  return {
    tabId: tabId.toString(),
    lineId: v.lineId.toString(),
    sellerToken: v.sellerToken.toString(),
    sellerOwner: accountAddressToBase58(v.sellerOwner),
    sellerWallet: accountAddressToBase58(v.sellerWallet),
    sellerKey: toHex(v.sellerKey),
    limit: v.limit.toString(),
    cycleMs: v.cycleMs.toString(),
    graceMs: v.graceMs.toString(),
    settleWindowMs: v.settleWindowMs.toString(),
    maxLanes: v.maxLanes,
    openedAt: iso(v.openedAt),
    lanes: v.lanes.map((l) => ({ seq: l.seq.toString(), chargedCumulative: l.chargedCumulative.toString() })),
    settledTotal: v.settledTotal.toString(),
    lastSettledCycle: v.lastSettledCycle === null ? null : v.lastSettledCycle.toString(),
    lastSettledAt: optIso(v.lastSettledAt),
    lastAcked: v.lastAcked,
    lastOnTime: v.lastOnTime,
    reportedTotal: v.reportedTotal.toString(),
    status: v.status,
    closeRequestedAt: optIso(v.closeRequestedAt),
    curedAt: optIso(v.curedAt),
    agreementHash: toHex(v.agreementHash),
  };
}
