/** The indexer's tab and line records the verify page tests match receipt-log keys against. */
import type { LineRecord, TabRecord } from '../src/api/indexer.js';
import { OWNER, SPONSOR } from './fakes.js';

/** The indexer's records of tab 3 and its line 1, pinning `sessionKey` and `sellerKey` (hex). */
export function tabAndLine(sessionKey: string, sellerKey: string): { tab: TabRecord; line: LineRecord } {
  const tab: TabRecord = {
    view: {
      tabId: '3',
      lineId: '1',
      sellerToken: '7',
      sellerOwner: SPONSOR,
      sellerWallet: SPONSOR,
      sellerKey,
      limit: '1000000',
      cycleMs: '86400000',
      graceMs: '8640000',
      settleWindowMs: '3600000',
      maxLanes: 1,
      openedAt: '2026-11-19T10:00:00.000Z',
      lanes: [{ seq: '1', chargedCumulative: '40000' }],
      settledTotal: '40000',
      lastSettledCycle: '0',
      lastSettledAt: '2026-11-19T11:00:00.000Z',
      lastAcked: true,
      lastOnTime: true,
      reportedTotal: '0',
      status: 'Active',
      closeRequestedAt: null,
      curedAt: null,
      agreementHash: 'ab'.repeat(32),
    },
    events: [],
  };
  const line: LineRecord = {
    view: {
      lineId: '1',
      buyerToken: '5',
      owner: OWNER,
      buyerWallet: null,
      sessionKey: { namespace: 'ccdtab:session-v1', keyType: 'ed25519', publicKey: sessionKey },
      tier: 0,
      standingKey: OWNER,
      lineLimit: '100000000',
      perSellerMax: '25000000',
      maxCycleMs: '86400000',
      validUntil: '2026-12-19T10:00:00.000Z',
      openTotal: '1000000',
      ci: false,
      status: 'Active',
      steppedBy: [],
      openTabs: ['3'],
      termsHash: 'cd'.repeat(32),
      openedAt: '2026-11-19T09:00:00.000Z',
    },
    events: [],
  };
  return { tab, line };
}
