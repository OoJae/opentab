import { describe, expect, it } from 'vitest';
import { type HandshakeExchange, INITIAL_STATE, MemoryStateStore, ownerFlag, type ProbeOptions, probeLapse, STAGED_NOTICE } from '../src/index.js';
import { FakeChain, FakeTabs, flaggedStanding, memoryLogger, OPENED_AT, standing } from './fixtures.js';

const NOW = OPENED_AT;
/** The seller's handshake refusal as @opentab/handshake's initiator raises it (`seller_rejected`). */
const sellerRefusal = (status: number, code: string | null, message = 'the line owner has an unpaid tab reported on chain') =>
  Object.assign(new Error(`the seller answered ${status}`), { code: 'seller_rejected', remote: { status, code, message } });

function probe(extra: Partial<ProbeOptions> & { flagged?: boolean } = {}) {
  const chain = new FakeChain();
  if (extra.flagged !== false) chain.lineStandingValue = { own: flaggedStanding(NOW - 60_000), linked: null };
  const tabs = new FakeTabs();
  const store = new MemoryStateStore();
  return { agent: 'Lapse-3' as const, tabs, chain, store, now: () => NOW, ...extra } as ProbeOptions & { tabs: FakeTabs; chain: FakeChain; store: MemoryStateStore };
}

describe('probeLapse', () => {
  it('records the seller refusing Lapse-3 with 403 owner_defaulted, with its message', async () => {
    const o = probe();
    o.tabs.openError = sellerRefusal(403, 'owner_defaulted');
    const { log, lines } = memoryLogger();
    const report = await probeLapse({ ...o, log });
    expect(report).toEqual({
      staged: true,
      label: STAGED_NOTICE,
      agent: 'Lapse-3',
      verdict: 'owner_defaulted',
      attempted: true,
      refused: true,
      bySeller: true,
      code: 'seller_rejected',
      remoteStatus: 403,
      remoteCode: 'owner_defaulted',
      remoteMessage: 'the line owner has an unpaid tab reported on chain',
      ownerFlagged: true,
      ownerFlagUntil: new Date(NOW - 60_000 + 86_400_000).toISOString(),
      flagSeenAt: new Date(NOW).toISOString(),
      waitedMs: 0,
      exchange: null,
    });
    expect(lines[0]).toMatchObject({ level: 'info', staged: true, agent: 'Lapse-3', remoteCode: 'owner_defaulted' });
  });

  it('carries the recorded handshake exchange, with a curl that sends the same request', async () => {
    const o = probe();
    const exchanges: HandshakeExchange[] = [{ url: 'https://old.example/h', requestBody: '{}', status: 200, responseBody: '{}', at: NOW - 1 }];
    const hello = `{"hello":{"aud":{"url":"https://notary.opentab.example/.well-known/ccd-tab/handshake"}},"sig":"ab'cd"}`;
    o.tabs.openError = sellerRefusal(403, 'owner_defaulted');
    o.tabs.beforeOpen = () => {
      exchanges.push({ url: 'https://notary.opentab.example/.well-known/ccd-tab/handshake', requestBody: hello, status: 403, responseBody: '{"error":"owner_defaulted"}', at: NOW + 120 });
    };
    const report = await probeLapse({ ...o, exchanges });
    expect(report).toMatchObject({ verdict: 'owner_defaulted', exchange: { url: 'https://notary.opentab.example/.well-known/ccd-tab/handshake', status: 403, at: new Date(NOW + 120).toISOString(), requestBody: hello, responseBody: '{"error":"owner_defaulted"}' } });
    const curl = report.verdict === 'owner_defaulted' ? report.exchange?.curl : undefined;
    expect(curl).toBe(
      `curl -sS -i -X POST -H 'content-type: application/json' -H 'accept: application/json' --data-binary '{"hello":{"aud":{"url":"https://notary.opentab.example/.well-known/ccd-tab/handshake"}},"sig":"ab'\\''cd"}' 'https://notary.opentab.example/.well-known/ccd-tab/handshake'`,
    );
  });

  it('waits for the flag when told to, then dials at once', async () => {
    const o = probe({ flagged: false });
    let clock = NOW;
    const reads: number[] = [];
    const flaggedAt = NOW + 6_000;
    o.chain.lineStanding = async () => {
      reads.push(clock);
      return { own: clock >= flaggedAt ? flaggedStanding(flaggedAt) : standing(), linked: null };
    };
    o.tabs.openError = sellerRefusal(403, 'owner_defaulted');
    const report = await probeLapse({ ...o, now: () => clock, sleep: async (ms) => void (clock += ms), waitMs: 60_000, pollMs: 2_000 });
    expect(report).toMatchObject({ verdict: 'owner_defaulted', waitedMs: 6_000, flagSeenAt: new Date(flaggedAt).toISOString() });
    expect(reads).toEqual([NOW, NOW + 2_000, NOW + 4_000, NOW + 6_000]);
  });

  it('gives up waiting at the limit and sends nothing', async () => {
    const o = probe({ flagged: false });
    let clock = NOW;
    const report = await probeLapse({ ...o, now: () => clock, sleep: async (ms) => void (clock += ms), waitMs: 5_000, pollMs: 2_000 });
    expect(report).toMatchObject({ verdict: 'owner_not_flagged', attempted: false, waitedMs: 4_000 });
    expect(o.tabs.opened).toEqual([]);
  });

  it.each([
    [403, 'badge_invalid'],
    [403, 'key_revoked_or_displaced'],
    [429, 'rate_limited'],
    [503, 'chain_unavailable'],
    [403, null],
  ])('a seller refusal other than owner_defaulted (%s %s) is not the evidence', async (status, code) => {
    const o = probe();
    o.tabs.openError = sellerRefusal(status, code);
    const { log, lines } = memoryLogger();
    expect(await probeLapse({ ...o, log })).toMatchObject({ verdict: 'seller_refused_other', bySeller: true, remoteStatus: status, remoteCode: code });
    expect(lines[0]).toMatchObject({ level: 'warn', msg: expect.stringMatching(/not as owner_defaulted/) });
  });

  it('a refusal before the seller (the buyer client, the chain, the facilitator) is no evidence either way', async () => {
    const o = probe();
    o.tabs.openError = Object.assign(new Error('line 5 has room for at most 0 microCCD with seller 1494'), { code: 'no_room', status: null });
    const { log, lines } = memoryLogger();
    expect(await probeLapse({ ...o, log })).toMatchObject({ verdict: 'stopped_before_seller', bySeller: false, code: 'no_room', remoteStatus: null, remoteCode: null, remoteMessage: null });
    expect(lines[0]).toMatchObject({ level: 'warn', msg: expect.stringMatching(/the seller did not refuse it/) });
    // A facilitator's HTTP status is not the seller's answer either.
    o.tabs.openError = Object.assign(new Error('submit refused'), { code: 'nonce_mismatch', status: 409 });
    expect(await probeLapse(o)).toMatchObject({ verdict: 'stopped_before_seller', bySeller: false, remoteStatus: 409 });
  });

  it('keeps only well-formed codes and cuts a long seller message', async () => {
    const o = probe();
    o.tabs.openError = Object.assign(new Error('x'), { code: 'Not A Code <script>', status: 503 });
    expect(await probeLapse(o)).toMatchObject({ verdict: 'stopped_before_seller', code: 'error', remoteStatus: 503, remoteCode: null });
    o.tabs.openError = sellerRefusal(403, 'owner_defaulted', 'x'.repeat(2048));
    const report = await probeLapse(o);
    expect(report.verdict === 'owner_defaulted' && report.remoteMessage?.length).toBe(512);
  });

  it('sends nothing while the owner is not flagged: a seller would open a real tab', async () => {
    const o = probe({ flagged: false });
    const { log, lines } = memoryLogger();
    expect(await probeLapse({ ...o, log })).toMatchObject({ verdict: 'owner_not_flagged', attempted: false, ownerFlagged: false, ownerFlagUntil: null });
    expect(o.tabs.opened).toEqual([]);
    expect(lines[0]).toMatchObject({ staged: true, msg: expect.stringMatching(/sends nothing/) });
  });

  it('records a tab the seller opened anyway, and never probes again while it is held', async () => {
    const o = probe();
    const { log, lines } = memoryLogger();
    expect(await probeLapse({ ...o, log })).toMatchObject({ verdict: 'opened', attempted: true, refused: false, tabId: '9', limitMicroCcd: '200000000' });
    expect(lines[0]).toMatchObject({ level: 'warn' });
    expect(await o.store.load()).toEqual({ ...INITIAL_STATE, probeTabId: '9' });
    const again = await probeLapse(o);
    expect(again).toMatchObject({ verdict: 'probe_tab_held', attempted: false, tabId: '9' });
    expect(o.tabs.opened).toHaveLength(1);
  });

  it('keeps the drill fields of the state when it records a probe tab', async () => {
    const o = probe({ store: new MemoryStateStore({ ...INITIAL_STATE, drillId: 'd1', tabId: '40', calls: 6, tripped: true }) });
    await probeLapse(o);
    expect(await o.store.load()).toEqual({ ...INITIAL_STATE, drillId: 'd1', tabId: '40', calls: 6, tripped: true, probeTabId: '9' });
  });
});

describe('ownerFlag', () => {
  it('is the seller-side rule: open defaults and a flag that has not ended, on either key', () => {
    expect(ownerFlag({ own: standing(), linked: null }, NOW)).toEqual({ flagged: false, until: null });
    // Cured: no open default, though flag_until is still ahead (the contract leaves it).
    expect(ownerFlag({ own: standing({ flagUntil: BigInt(NOW + 1000) }), linked: null }, NOW).flagged).toBe(false);
    // Expired: an open default whose flag has ended.
    expect(ownerFlag({ own: standing({ openDefaults: 1, flagUntil: BigInt(NOW) }), linked: null }, NOW).flagged).toBe(false);
    expect(ownerFlag({ own: flaggedStanding(NOW), linked: null }, NOW)).toEqual({ flagged: true, until: new Date(NOW + 86_400_000).toISOString() });
    // A T1/T2 line: the owner account's linked standing is read too.
    expect(ownerFlag({ own: standing(), linked: flaggedStanding(NOW - 5) }, NOW).flagged).toBe(true);
  });
});
