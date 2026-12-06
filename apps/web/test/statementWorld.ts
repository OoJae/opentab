/**
 * Line 3 as the indexer reports it, for the statement page: Scout's line (agent 1492) with three
 * tabs. Tab 32 with Meter (1494) settled once and closed; tab 33 with Meter settled once late and
 * once on time; tab 35 with Notary (1495) was reported in default, cured by a settlement, reported
 * again and resolved after a review. Every settled total matches its settlements unless a test
 * changes it. Hashes and accounts are made up.
 */
import type { BureauEvent, LineRecord, TabRecord } from '../src/api/indexer.js';
import { addressFrom, OWNER } from './fakes.js';

export const SELLER_OWNER = addressFrom(9);
export const METER_WALLET = addressFrom(10);
export const NOTARY_WALLET = addressFrom(11);

/** A distinct 32-byte hash for the n-th transaction. */
export const tx = (n: number): string => n.toString(16).padStart(2, '0').repeat(32);

let height = 1000;
function event(kind: BureauEvent['kind'], txHash: string, at: string, data: Record<string, string>): BureauEvent {
  height += 1;
  return { kind, txHash, blockHeight: String(height), at, data };
}

const base = { lineId: '3', owner: OWNER };
const seller = (token: string, tabId: string) => ({ ...base, tabId, sellerToken: token });
const settled = (token: string, tabId: string, cycle: string, amount: string, onTime: boolean, calls: string) => ({
  ...seller(token, tabId),
  cycle,
  onTime: String(onTime),
  acked: 'true',
  amountMicroCcd: amount,
  calls,
});

/** Tab events, by tab id, in chain order. */
export function tabEvents(): Record<'32' | '33' | '35', BureauEvent[]> {
  height = 1000;
  return {
    '32': [
      event('TabOpened', tx(0x20), '2026-11-25T13:32:50.000Z', { ...seller('1494', '32'), limit: '20000000' }),
      event('TabSettled', tx(0x21), '2026-11-25T14:03:22.000Z', settled('1494', '32', '0', '20000000', true, '20')),
      event('TabClosed', tx(0x22), '2026-11-25T14:56:08.000Z', seller('1494', '32')),
    ],
    '33': [
      event('TabOpened', tx(0x30), '2026-11-25T14:57:08.000Z', { ...seller('1494', '33'), limit: '20000000' }),
      event('TabSettled', tx(0x31), '2026-11-25T15:30:10.000Z', settled('1494', '33', '0', '6490000', false, '1298')),
      event('TabSettled', tx(0x32), '2026-11-25T16:57:26.000Z', settled('1494', '33', '3', '6495000', true, '1299')),
    ],
    '35': [
      event('TabOpened', tx(0x50), '2026-11-26T07:28:28.000Z', { ...seller('1495', '35'), limit: '5000000' }),
      event('DefaultReported', tx(0x51), '2026-11-26T09:00:00.000Z', { ...seller('1495', '35'), cycle: '0', vouchers: '4', evidenceHash: 'ee'.repeat(32) }),
      event('TabSettled', tx(0x52), '2026-11-26T09:10:00.000Z', settled('1495', '35', '3', '8000', false, '2')),
      event('DefaultCured', tx(0x52), '2026-11-26T09:10:00.000Z', seller('1495', '35')),
      event('DefaultReported', tx(0x53), '2026-11-27T09:00:00.000Z', { ...seller('1495', '35'), cycle: '4', vouchers: '3', evidenceHash: 'ef'.repeat(32) }),
      event('DefaultCured', tx(0x54), '2026-11-27T12:00:00.000Z', seller('1495', '35')),
    ],
  };
}

function tabView(tabId: string, sellerToken: string, wallet: string, limit: string, settledTotal: string, status: TabRecord['view']['status'], openedAt: string): TabRecord['view'] {
  return {
    tabId,
    lineId: '3',
    sellerToken,
    sellerOwner: SELLER_OWNER,
    sellerWallet: wallet,
    sellerKey: 'ab'.repeat(32),
    limit,
    cycleMs: '1800000',
    graceMs: '180000',
    settleWindowMs: '600000',
    maxLanes: 16,
    openedAt,
    lanes: [],
    settledTotal,
    lastSettledCycle: null,
    lastSettledAt: null,
    lastAcked: true,
    lastOnTime: true,
    reportedTotal: '0',
    status,
    closeRequestedAt: null,
    curedAt: null,
    agreementHash: 'cd'.repeat(32),
  };
}

export function statementTabs(): Record<'32' | '33' | '35', TabRecord> {
  const events = tabEvents();
  return {
    '32': { view: tabView('32', '1494', METER_WALLET, '20000000', '20000000', 'Closed', '2026-11-25T13:32:50.000Z'), events: events['32'] },
    '33': { view: tabView('33', '1494', METER_WALLET, '20000000', '12985000', 'Active', '2026-11-25T14:57:08.000Z'), events: events['33'] },
    '35': { view: tabView('35', '1495', NOTARY_WALLET, '5000000', '8000', 'Active', '2026-11-26T07:28:28.000Z'), events: events['35'] },
  };
}

export function statementLine(): LineRecord {
  const tabs = tabEvents();
  return {
    view: {
      lineId: '3',
      buyerToken: '1492',
      owner: OWNER,
      buyerWallet: null,
      sessionKey: { namespace: 'ccdtab:session-v1', keyType: 'ed25519', publicKey: '35'.repeat(32) },
      tier: 0,
      standingKey: OWNER,
      lineLimit: '100000000',
      perSellerMax: '25000000',
      maxCycleMs: '86400000',
      validUntil: '2026-12-25T05:23:47.000Z',
      openTotal: '25000000',
      ci: false,
      status: 'Active',
      steppedBy: [],
      // Tab 33 is open; 35 is listed only here, as the line's events below stop before it.
      openTabs: ['33', '35'],
      termsHash: 'eb'.repeat(32),
      openedAt: '2026-11-25T13:08:38.000Z',
    },
    events: [
      { kind: 'LineOpened', txHash: tx(0x10), blockHeight: '900', at: '2026-11-25T13:08:38.000Z', data: { ...base, buyerToken: '1492', lineLimit: '100000000' } },
      ...tabs['32'],
      tabs['33'][0] as BureauEvent,
    ],
  };
}
