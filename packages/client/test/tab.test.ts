import { AccountTransactionType, AccountTransactionV1, Parameter } from '@concordium/web-sdk';
import {
  closeAckFor,
  CloseAckV1Codec,
  CloseVoucherV1Codec,
  decodeSettleTabParams,
  decodeVoucherV1,
  ed25519KeyId,
  ed25519PublicKey,
  fromHex,
  type SellerView,
  type SettleTabParams,
} from '@opentab/codec';
import { KeydError, type LocalSigners } from '@opentab/keyd';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClientError, SponsoredSender, Tab, type TabDeps, type TabSigner } from '../src/index.js';
import {
  BUREAU,
  BUYER_PUB,
  Clock,
  FakeChain,
  FakeFacilitator,
  FakeSeller,
  GENESIS,
  NETWORK,
  ORIGIN,
  PRICE,
  SELLER_PUB,
  signers,
  TAB_ID,
  tabView,
  testSeed,
  testWallet,
} from './helpers.js';

const WALLET = testWallet('buyer wallet');

let clock: Clock;
let s: LocalSigners;
let chain: FakeChain;
let facilitator: FakeFacilitator;
let seller: FakeSeller;
let tab: Tab;

function decodeRedeem(hex: string): { params: SettleTabParams; amount: bigint; sender: string; sponsor: string | undefined } {
  const tx = AccountTransactionV1.deserialize(Uint8Array.from(Buffer.from(hex, 'hex')).buffer);
  if (tx.payload.type !== AccountTransactionType.Update) throw new Error('not an update');
  return {
    params: decodeSettleTabParams(Uint8Array.from(Parameter.toBuffer(tx.payload.message))),
    amount: tx.payload.amount.microCcdAmount,
    sender: tx.header.sender.address,
    sponsor: tx.header.sponsor?.address,
  };
}

function makeTab(over: Partial<TabDeps> = {}): Tab {
  return new Tab({
    tabId: TAB_ID,
    view: chain.tab,
    genesis: GENESIS,
    bureau: BUREAU,
    network: NETWORK,
    origin: ORIGIN,
    signer: s.buyer,
    wallet: WALLET,
    chain,
    // A lost answer is resent at once (no waits) up to three times.
    sender: new SponsoredSender({ chain, facilitator, bureau: BUREAU, now: clock.now, reconcile: { attempts: 3 }, sleep: async () => undefined }),
    fetch: seller.fetch,
    now: clock.now,
    maxPricePerCall: PRICE,
    ...(over.inFlightRetries === undefined ? {} : { inFlightDelayMs: 1 }),
    ...over,
  });
}

/** A one-lane tab (calls on it are sequential, on lane 0). */
function oneLane(over: Partial<TabDeps> = {}): Tab {
  chain.tab = tabView({ maxLanes: 1, lanes: [{ seq: 0n, chargedCumulative: 0n }] });
  s.tabs.set({ tabId: TAB_ID, maxLanes: 1, openedAt: chain.tab.openedAt, cycleMs: chain.tab.cycleMs, sellerKeys: [SELLER_PUB] });
  return makeTab(over);
}

const failsWith = (c: string) => (e: unknown) => e instanceof ClientError && e.code === c;

beforeEach(async () => {
  clock = new Clock();
  chain = new FakeChain();
  facilitator = new FakeFacilitator();
  // Applies a redeemed close to the chain, like settleTab.
  facilitator.onRedeem = (hex) => {
    const { params, amount } = decodeRedeem(hex);
    const lanes = chain.tab.lanes.map((l, i) => {
      const st = params.close.lanes.find((x) => x.lane === i);
      return st === undefined ? l : { seq: st.seq, chargedCumulative: st.chargedCumulative };
    });
    chain.tab = { ...chain.tab, lanes, settledTotal: params.close.total, lastSettledCycle: params.close.cycle };
    return amount;
  };
  s = await signers(clock);
  seller = new FakeSeller(clock);
  tab = makeTab();
});

afterEach(async () => {
  await s.keyring.close();
});

describe('paid calls', () => {
  it('pays each call with a voucher and moves the lane on the verified receipt', async () => {
    const res = await tab.fetch(`${ORIGIN}/v1/a?x=1`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ path: '/v1/a?x=1', n: 1 });
    await Promise.all([1, 2, 3, 4, 5, 6].map((i) => tab.fetch(`${ORIGIN}/v1/b?i=${i}`, { method: 'POST', body: `body ${i}` })));
    const st = tab.status();
    expect(st).toMatchObject({ tabId: TAB_ID, calls: 7, receiptedTotal: 7n * PRICE, settledTotal: 0n, outstanding: 7n * PRICE });
    expect(st.lanes.reduce((n, l) => n + Number(l.seq), 0)).toBe(7);
    // Concurrent calls spread over the lanes; each lane carries one call at a time.
    expect(st.lanes.filter((l) => l.seq > 0n).length).toBeGreaterThan(1);
  });

  it('refuses a receipt not signed by the tab seller key, with the wrong body hash, or charging over max_price', async () => {
    for (const mode of ['bad_receipt_sig', 'wrong_body_hash', 'overcharge'] as const) {
      seller.next = mode;
      await expect(tab.fetch(`${ORIGIN}/v1/a`)).rejects.toSatisfy((e: unknown) => e instanceof ClientError && e.code === 'bad_receipt');
    }
    expect(tab.status().calls).toBe(0);
    // Each lane that got an unusable receipt waits for a resync from the seller's snapshot.
    expect(tab.status().lanes.map((l) => l.blocked)).toEqual([true, true, true, false]);
  });

  it('signs a priced call at its own max_price, not the tab maximum', async () => {
    const maxPrices: bigint[] = [];
    const watching: typeof fetch = async (input, init) => {
      const req = new Request(input, init);
      const header = req.headers.get('PAYMENT-SIGNATURE');
      if (header !== null) {
        const sent = JSON.parse(Buffer.from(header, 'base64').toString('utf8')) as { payload: { voucher: string } };
        maxPrices.push(decodeVoucherV1(fromHex(sent.payload.voucher)).maxPrice);
      }
      return seller.fetch(req);
    };
    tab = makeTab({ maxPricePerCall: 10n * PRICE, fetch: watching });
    expect((await tab.priced(PRICE)(`${ORIGIN}/v1/a`)).status).toBe(200);
    expect((await tab.fetch(`${ORIGIN}/v1/a`)).status).toBe(200);
    expect(maxPrices).toEqual([PRICE, 10n * PRICE]);
    expect(tab.status()).toMatchObject({ calls: 2, receiptedTotal: 2n * PRICE });
    expect(() => tab.priced(-1n)).toThrow(RangeError);
    // Never above the tab's own cap on one call.
    expect(() => tab.priced(10n * PRICE + 1n)).toThrow(/above this tab's maxPricePerCall/);
    expect(tab.priced(10n * PRICE)).toBeTypeOf('function');
  });

  it('refuses requests to another origin', async () => {
    await expect(tab.fetch('https://elsewhere.example/v1/a')).rejects.toSatisfy((e: unknown) => e instanceof ClientError && e.code === 'wrong_origin');
  });

  it('returns a refusal and rewinds keyd so the lane continues with the same seq', async () => {
    await tab.fetch(`${ORIGIN}/v1/a`);
    const lane = tab.status().lanes.findIndex((l) => l.seq === 1n);
    seller.next = 'refuse_403';
    const refused = await tab.fetch(`${ORIGIN}/v1/a`);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toEqual({ error: 'past_due' });
    expect(tab.status().lanes.every((l) => !l.blocked)).toBe(true);
    // keyd was rewound to receipt 1, so seq 2 can be signed again on that lane.
    const again = await tab.fetch(`${ORIGIN}/v1/a`);
    expect(again.status).toBe(200);
    expect(tab.status().lanes[lane]?.seq).toBe(2n);
  });

  it('fails no_usable_lane once every lane is blocked', async () => {
    for (const mode of ['bad_receipt_sig', 'bad_receipt_sig', 'bad_receipt_sig', 'bad_receipt_sig'] as const) {
      seller.next = mode;
      await expect(tab.fetch(`${ORIGIN}/v1/a`)).rejects.toSatisfy((e: unknown) => e instanceof ClientError && e.code === 'bad_receipt');
    }
    expect(tab.status().lanes.every((l) => l.blocked)).toBe(true);
    await expect(tab.fetch(`${ORIGIN}/v1/a`)).rejects.toSatisfy((e: unknown) => e instanceof ClientError && e.code === 'no_usable_lane');
  });

  it('recovers a lost answer: resends the voucher, resyncs from the corrective snapshot, and retries', async () => {
    await tab.fetch(`${ORIGIN}/v1/a`);
    seller.next = 'drop_response';
    const res = await tab.fetch(`${ORIGIN}/v1/a`);
    expect(res.status).toBe(200);
    // The lost receipt (seq 2) came back in the snapshot; the retry was seq 3 on the same lane.
    expect(tab.status().lanes.find((l) => l.seq > 0n)?.seq).toBe(3n);
    expect(seller.calls).toBe(3);
  });

  it('waits out a voucher the seller is still serving instead of rewinding keyd past it', async () => {
    await tab.fetch(`${ORIGIN}/v1/a`);
    const lane = tab.status().lanes.findIndex((l) => l.seq === 1n);
    seller.next = 'in_flight';
    // The seller has the voucher on its books (it will receipt it), so the buyer must not reuse its seq.
    const res = await tab.fetch(`${ORIGIN}/v1/a`);
    expect(res.status).toBe(200);
    expect(tab.status().lanes[lane]).toMatchObject({ seq: 2n, cumulative: 2n * PRICE, blocked: false });
    // The lane goes on from the seller's receipt.
    expect((await tab.fetch(`${ORIGIN}/v1/a`)).status).toBe(200);
    expect(tab.status()).toMatchObject({ calls: 3, receiptedTotal: 3n * PRICE });
    expect(tab.status().lanes.every((l) => !l.blocked)).toBe(true);
  });

  it('blocks a lane whose voucher the seller is still serving, then resyncs it from the seller receipt', async () => {
    chain.tab = tabView({ maxLanes: 1, lanes: [{ seq: 0n, chargedCumulative: 0n }] });
    s.tabs.set({ tabId: TAB_ID, maxLanes: 1, openedAt: chain.tab.openedAt, cycleMs: chain.tab.cycleMs, sellerKeys: [SELLER_PUB] });
    tab = makeTab({ inFlightRetries: 0 });
    await tab.fetch(`${ORIGIN}/v1/a`);
    seller.next = 'in_flight';
    expect((await tab.fetch(`${ORIGIN}/v1/a`)).status).toBe(409);
    expect(tab.status().lanes[0]).toMatchObject({ seq: 1n, blocked: true });
    // keyd still holds voucher 2 as pending, so the seller's receipt 2 resyncs the lane.
    await tab.resync();
    expect(tab.status().lanes[0]).toMatchObject({ seq: 2n, cumulative: 2n * PRICE, blocked: false });
    expect((await tab.fetch(`${ORIGIN}/v1/a`)).status).toBe(200);
    expect(tab.status().lanes[0]?.seq).toBe(3n);
  });

  it('cannot resync backwards from a seller that lost receipts: the lane is blocked', async () => {
    chain.tab = tabView({ maxLanes: 1, lanes: [{ seq: 0n, chargedCumulative: 0n }] });
    s.tabs.set({ tabId: TAB_ID, maxLanes: 1, openedAt: chain.tab.openedAt, cycleMs: chain.tab.cycleMs, sellerKeys: [SELLER_PUB] });
    tab = makeTab();
    await tab.fetch(`${ORIGIN}/v1/a`);
    await tab.fetch(`${ORIGIN}/v1/a`);
    seller.next = 'lose_state';
    const res = await tab.fetch(`${ORIGIN}/v1/a`);
    expect(res.status).toBe(402);
    expect(tab.status().lanes[0]).toMatchObject({ seq: 2n, blocked: true });
  });

  it('keyd enforces the on-chain limit above what is settled', async () => {
    chain.tab = { ...chain.tab, limit: 2n * PRICE };
    tab = makeTab();
    await tab.fetch(`${ORIGIN}/v1/a`);
    await tab.fetch(`${ORIGIN}/v1/a`);
    await expect(tab.fetch(`${ORIGIN}/v1/a`)).rejects.toSatisfy((e: unknown) => (e as { code?: string }).code === 'over_tab_limit');
  });

  it('keyd enforces the buyer cycle budget', async () => {
    tab = makeTab({ cycleBudget: 2n * PRICE });
    await tab.fetch(`${ORIGIN}/v1/a`);
    await tab.fetch(`${ORIGIN}/v1/a`);
    await expect(tab.fetch(`${ORIGIN}/v1/a`)).rejects.toSatisfy((e: unknown) => (e as { code?: string }).code === 'over_cycle_budget');
  });
});

describe('settlement', () => {
  it('closes every lane with receipts, collects the ack and redeems exactly the amount due', async () => {
    await Promise.all(Array.from({ length: 10 }, (_, i) => tab.fetch(`${ORIGIN}/v1/a?i=${i}`)));
    clock.ms += 1_000;
    const settlement = await tab.settle({ through: 'current' });
    expect(settlement).toMatchObject({ cycle: 0, total: 10n * PRICE, amount: 10n * PRICE, acked: true });
    const st = settlement!;
    expect(CloseVoucherV1Codec.verify(st.close, st.closeSig, BUYER_PUB)).toBe(true);
    expect(CloseAckV1Codec.verify(closeAckFor(st.close), st.ackSig!, SELLER_PUB)).toBe(true);
    expect(facilitator.redeemed).toHaveLength(1);
    const tx = decodeRedeem(facilitator.redeemed[0]!.transaction);
    expect(tx).toMatchObject({ amount: 10n * PRICE, sender: WALLET.address });
    expect(tx.params.ackSig).toEqual(st.ackSig);
    expect(tab.status()).toMatchObject({ settledTotal: 10n * PRICE, outstanding: 0n });
    expect(await tab.settle({ through: 'current' })).toBeNull();
    expect(facilitator.redeemed).toHaveLength(1);
  });

  it('names the previous cycle when every receipt is from it, so calls can go on in the current one', async () => {
    await tab.fetch(`${ORIGIN}/v1/a`);
    clock.ms += Number(chain.tab.cycleMs);
    const settlement = await tab.settle();
    expect(settlement?.cycle).toBe(0);
    expect((await tab.fetch(`${ORIGIN}/v1/a`)).status).toBe(200);
  });

  it('settles without an ack when the seller is unreachable or its ack is not the contract ack', async () => {
    await tab.fetch(`${ORIGIN}/v1/a`);
    seller.next = 'close_down';
    expect(await tab.settle({ through: 'current' })).toMatchObject({ acked: false, amount: PRICE });
    clock.ms += Number(chain.tab.cycleMs);
    await tab.fetch(`${ORIGIN}/v1/a`);
    // An ack that does not verify is no ack: the payment goes ahead without one (spec §2.7).
    seller.next = 'bad_ack';
    const unacked = await tab.settle({ through: 'current' });
    expect(unacked).toMatchObject({ acked: false, ackSig: null, amount: PRICE });
    expect(unacked?.noAck).toMatch(/bad_ack/);
    expect(decodeRedeem(facilitator.redeemed.at(-1)!.transaction).params.ackSig).toBeNull();
  });

  it('resyncs from a close mismatch and closes again', async () => {
    await tab.fetch(`${ORIGIN}/v1/a`);
    seller.next = 'close_mismatch';
    const settlement = await tab.settle({ through: 'current' });
    expect(settlement).toMatchObject({ acked: true, amount: PRICE });
  });

  it('rebuilds on a nonce mismatch and resends the same transaction after a finalization timeout', async () => {
    await tab.fetch(`${ORIGIN}/v1/a`);
    facilitator.onFailure = (e) => {
      if (e.code === 'nonce_mismatch') chain.nonce += 1n;
    };
    facilitator.failures.push(
      new ClientError('nonce_mismatch', 'stale', { status: 409, details: { expectedNonce: '6' } }),
      new ClientError('finalization_timeout', 'slow', { status: 504 }),
    );
    expect(await tab.settle({ through: 'current' })).toMatchObject({ amount: PRICE });
    const [first, second, third] = facilitator.redeemed.map((r) => r.transaction);
    expect(first).not.toBe(second);
    expect(second).toBe(third);
    expect(chain.dryRuns).toBe(2);
  });

  it('waits for calls in flight and holds new calls until it is done', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const slowFetch: typeof fetch = async (input, init) => {
      const url = new URL(new Request(input, init).url);
      if (url.pathname === '/v1/slow') await gate;
      return seller.fetch(input, init);
    };
    tab = makeTab({ fetch: slowFetch });
    const slow = tab.fetch(`${ORIGIN}/v1/slow`);
    await new Promise((r) => setTimeout(r, 10));
    const settling = tab.settle({ through: 'current' });
    await new Promise((r) => setTimeout(r, 10));
    expect(facilitator.redeemed).toHaveLength(0);
    release();
    await slow;
    const settlement = await settling;
    expect(settlement?.amount).toBe(PRICE);
  });

  describe('a redemption whose answer was lost', () => {
    const unreachable = (): ClientError => new ClientError('facilitator_unreachable', 'POST /redeem failed: socket hang up');
    /** The node took the settleTab (nonce used, close applied) before the facilitator stopped. */
    const tookIt = (): void => {
      const last = facilitator.redeemed.at(-1)!;
      if (chain.nonce === 5n) chain.nonce = 6n;
      facilitator.onRedeem(last.transaction);
    };
    const sent = (): string[] => facilitator.redeemed.map((r) => r.transaction);

    it('is sent again, and settle() returns the settlement the facilitator recorded', async () => {
      await tab.fetch(`${ORIGIN}/v1/a`);
      facilitator.onFailure = tookIt;
      facilitator.failures.push(unreachable(), unreachable());
      const settlement = await tab.settle({ through: 'current' });
      expect(settlement).toMatchObject({ cycle: 0, amount: PRICE, acked: true, txHash: 'c'.repeat(64), blockHash: 'd'.repeat(64) });
      expect(sent()).toHaveLength(3);
      expect(new Set(sent()).size).toBe(1);
      expect(chain.dryRuns).toBe(1);
      expect(tab.status()).toMatchObject({ settledTotal: PRICE, outstanding: 0n });
      expect(await tab.settle({ through: 'current' })).toBeNull();
    });

    it('stays open while the facilitator is away; the next settle() returns that settlement instead of finding nothing due', async () => {
      await tab.fetch(`${ORIGIN}/v1/a`);
      facilitator.onFailure = tookIt;
      facilitator.failures.push(...Array.from({ length: 4 }, unreachable));
      await expect(tab.settle({ through: 'current' })).rejects.toMatchObject({ code: 'submitted_unconfirmed', details: { chain: 'used' } });
      // The tab was read again: the settlement is on chain.
      expect(tab.status()).toMatchObject({ settledTotal: PRICE, outstanding: 0n });
      const later = await tab.settle({ through: 'current' });
      expect(later).toMatchObject({ cycle: 0, amount: PRICE, total: PRICE, acked: true, txHash: 'c'.repeat(64) });
      expect(new Set(sent()).size).toBe(1);
      expect(chain.dryRuns).toBe(1);
      expect(await tab.settle({ through: 'current' })).toBeNull();
      expect(sent()).toHaveLength(5);
    });

    it('settles anew when the facilitator has no record of the open redemption and it expired', async () => {
      await tab.fetch(`${ORIGIN}/v1/a`);
      facilitator.failures.push(...Array.from({ length: 4 }, unreachable));
      await expect(tab.settle({ through: 'current' })).rejects.toMatchObject({ code: 'facilitator_unreachable' });
      const first = sent()[0]!;
      clock.ms += 400_000;
      facilitator.failures.push(new ClientError('transaction_expired', 'POST /redeem: 400 transaction expiry has passed', { status: 400 }));
      expect(await tab.settle({ through: 'current' })).toMatchObject({ amount: PRICE, txHash: 'c'.repeat(64) });
      expect(sent()).toHaveLength(6);
      expect(sent()[4]).toBe(first);
      expect(sent()[5]).not.toBe(first);
    });

    it('settles anew when the open redemption turns out never to have reached the chain', async () => {
      await tab.fetch(`${ORIGIN}/v1/a`);
      facilitator.failures.push(...Array.from({ length: 4 }, unreachable));
      await expect(tab.settle({ through: 'current' })).rejects.toMatchObject({ code: 'facilitator_unreachable', details: { chain: 'unused' } });
      const first = sent()[0]!;
      // Later, past its expiry, the facilitator is still away and the nonce unused: never on chain.
      clock.ms += 400_000;
      facilitator.onFailure = () => {
        facilitator.failures.length = 0;
      };
      facilitator.failures.push(unreachable());
      const settlement = await tab.settle({ through: 'current' });
      expect(settlement).toMatchObject({ amount: PRICE, txHash: 'c'.repeat(64) });
      const all = sent();
      expect(all.slice(0, 5).every((t) => t === first)).toBe(true);
      expect(all).toHaveLength(6);
      expect(all[5]).not.toBe(first);
      expect(decodeRedeem(all[5]!).amount).toBe(PRICE);
    });
  });

  it('never pays more than the limit above what is settled, whatever the lanes say', async () => {
    await Promise.all([1, 2, 3].map(() => tab.fetch(`${ORIGIN}/v1/a`)));
    // The tab's lanes hold 3 calls, but the chain allows 2 above what is settled (settleTab has no cap).
    chain.tab = { ...chain.tab, limit: 2n * PRICE };
    await expect(tab.settle({ through: 'current' })).rejects.toSatisfy(failsWith('over_tab_limit'));
    expect(seller.closes).toBe(0);
    expect(facilitator.redeemed).toHaveLength(0);
    chain.tab = { ...chain.tab, limit: 3n * PRICE };
    expect(await tab.settle({ through: 'current' })).toMatchObject({ amount: 3n * PRICE });
  });

  it('fails when the facilitator reports another amount than the one due', async () => {
    await tab.fetch(`${ORIGIN}/v1/a`);
    facilitator.onRedeem = () => 1n;
    await expect(tab.settle({ through: 'current' })).rejects.toSatisfy((e: unknown) => e instanceof ClientError && e.code === 'amount_mismatch');
  });

  it('resyncs every lane from the seller snapshot (GET /tab/:id)', async () => {
    await Promise.all([1, 2, 3].map(() => tab.fetch(`${ORIGIN}/v1/a`)));
    const fresh = makeTab();
    expect(fresh.status().receiptedTotal).toBe(0n);
    await fresh.resync();
    expect(fresh.status().receiptedTotal).toBe(3n * PRICE);
    const head = fresh.laneHead(fresh.status().lanes.findIndex((l) => l.seq > 0n));
    expect(head.last).not.toBeNull();
    // The resynced lane continues: keyd accepted the seller's receipt as the lane head.
    expect((await fresh.fetch(`${ORIGIN}/v1/a`)).status).toBe(200);
  });
});

describe('a seller answer never holds the payment up', () => {
  const answers = [
    ['junk_ack', 'an ack that is not hex'],
    ['close_not_json', 'a body that is not JSON'],
    ['close_oversize', 'a body over the 64 KiB control limit'],
    ['close_down', 'no answer at all'],
  ] as const;
  for (const [mode, what] of answers) {
    it(`settles without an ack when the close gets ${what}`, async () => {
      await tab.fetch(`${ORIGIN}/v1/a`);
      seller.next = mode;
      const settlement = await tab.settle({ through: 'current' });
      expect(settlement).toMatchObject({ cycle: 0, total: PRICE, amount: PRICE, acked: false, ackSig: null });
      expect(settlement?.noAck).toBeTypeOf('string');
      expect(facilitator.redeemed).toHaveLength(1);
      expect(decodeRedeem(facilitator.redeemed[0]!.transaction)).toMatchObject({ amount: PRICE, params: { ackSig: null } });
    });
  }

  it('settles when a close mismatch carries a snapshot that does not verify', async () => {
    await tab.fetch(`${ORIGIN}/v1/a`);
    seller.next = 'close_mismatch_unsigned';
    // Nothing in the snapshot can be proved, so no lane moves; the second close is acked.
    expect(await tab.settle({ through: 'current' })).toMatchObject({ acked: true, amount: PRICE });
    expect(seller.closes).toBe(2);
    expect(tab.status().lanes.every((l) => !l.blocked)).toBe(true);
  });

  it('gives up on a close answer that trickles in at the control deadline, and settles without an ack', async () => {
    tab = makeTab({ controlTimeoutMs: 5_000 });
    await tab.fetch(`${ORIGIN}/v1/a`);
    seller.next = 'close_trickle';
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      let outcome: Awaited<ReturnType<Tab['settle']>> | undefined;
      const settling = tab.settle({ through: 'current' }).then((st) => (outcome = st));
      let waited = 0;
      while (outcome === undefined && waited < 60_000) {
        await vi.advanceTimersByTimeAsync(1_000);
        waited += 1_000;
      }
      await settling;
      // Each byte came within a second, so only a deadline over the whole read ends it.
      expect(waited).toBeGreaterThanOrEqual(5_000);
      expect(waited).toBeLessThan(10_000);
      expect(outcome).toMatchObject({ acked: false, ackSig: null, amount: PRICE });
      expect(outcome?.noAck).toMatch(/seller_timeout/);
      expect(facilitator.redeemed).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('bounds a paid call by callTimeoutMs over its whole answer, then resyncs its lane', async () => {
    tab = oneLane({ callTimeoutMs: 150 });
    await tab.fetch(`${ORIGIN}/v1/a`);
    seller.next = 'trickle_body';
    await expect(tab.fetch(`${ORIGIN}/v1/a`)).rejects.toSatisfy(failsWith('seller_timeout'));
    // The seller served the call: its snapshot put the lane on that receipt.
    expect(tab.status().lanes[0]).toMatchObject({ seq: 2n, blocked: false });
    expect((await tab.fetch(`${ORIGIN}/v1/a`)).status).toBe(200);
    expect(tab.status().lanes[0]?.seq).toBe(3n);
  });

  it('bounds the lane snapshot read (GET /tab/:id) by controlTimeoutMs', async () => {
    tab = makeTab({ controlTimeoutMs: 100 });
    seller.next = 'status_trickle';
    await expect(tab.resync()).rejects.toSatisfy(failsWith('seller_timeout'));
  });

  it('settles the previous cycle while a call that started before it is stalled, after drainTimeoutMs', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const stalling: typeof fetch = async (input, init) => {
      if (new URL(new Request(input, init).url).pathname === '/v1/stall') await gate;
      return seller.fetch(input, init);
    };
    const warnings: string[] = [];
    tab = oneLane({ fetch: stalling, drainTimeoutMs: 20, log: (level, message) => void warnings.push(`${level}: ${message}`) });
    await tab.fetch(`${ORIGIN}/v1/a`);
    const stalled = tab.fetch(`${ORIGIN}/v1/stall`);
    await new Promise((r) => setTimeout(r, 10));
    clock.ms += Number(chain.tab.cycleMs);
    const settlement = await tab.settle();
    expect(settlement).toMatchObject({ cycle: 0, amount: PRICE, acked: true });
    expect(warnings.some((w) => w.startsWith('warn: ') && w.includes('still in flight'))).toBe(true);
    // The stalled call goes on and is paid in the next cycle; the lane continues after it.
    release();
    expect((await stalled).status).toBe(200);
    expect((await tab.fetch(`${ORIGIN}/v1/a`)).status).toBe(200);
    expect(tab.status().lanes[0]?.seq).toBe(3n);
  });
});

describe('a call that fails after keyd signed its voucher never jams its lane', () => {
  it('resyncs the lane after the paid body breaks off halfway', async () => {
    tab = oneLane();
    await tab.fetch(`${ORIGIN}/v1/a`);
    seller.next = 'reset_mid_body';
    await expect(tab.fetch(`${ORIGIN}/v1/a`)).rejects.toThrow(/terminated/);
    // The seller served it, and its snapshot put the lane on that receipt.
    expect(tab.status().lanes[0]).toMatchObject({ seq: 2n, blocked: false });
    for (let i = 0; i < 3; i++) expect((await tab.fetch(`${ORIGIN}/v1/a`)).status).toBe(200);
    expect(tab.status().lanes[0]?.seq).toBe(5n);
  });

  it('resyncs the lane after a corrective 402 whose snapshot does not parse', async () => {
    tab = oneLane();
    await tab.fetch(`${ORIGIN}/v1/a`);
    seller.next = 'bad_corrective';
    await expect(tab.fetch(`${ORIGIN}/v1/a`)).rejects.toSatisfy(failsWith('malformed_response'));
    expect(tab.status().lanes[0]).toMatchObject({ seq: 1n, blocked: false });
    expect((await tab.fetch(`${ORIGIN}/v1/a`)).status).toBe(200);
    expect(tab.status().lanes[0]?.seq).toBe(2n);
  });

  it('resyncs the lane from GET /tab/:id after a corrective 402 whose snapshot does not verify, and the call goes through', async () => {
    tab = oneLane();
    await tab.fetch(`${ORIGIN}/v1/a`);
    const reads = seller.statusReads;
    seller.next = 'corrective_bad_sig';
    // The corrective moves nothing; the seller's own snapshot puts the lane back and the call is retried.
    expect((await tab.fetch(`${ORIGIN}/v1/a`)).status).toBe(200);
    expect(seller.statusReads).toBe(reads + 1);
    expect(tab.status().lanes[0]).toMatchObject({ seq: 2n, blocked: false });
    for (let i = 0; i < 2; i++) expect((await tab.fetch(`${ORIGIN}/v1/a`)).status).toBe(200);
    expect(tab.status()).toMatchObject({ calls: 4, receiptedTotal: 4n * PRICE });
  });

  it('signs again when keyd committed a voucher whose answer the client never got', async () => {
    const drop = { next: false };
    const b = s.buyer;
    const flaky: TabSigner = {
      keyId: () => b.keyId(),
      publicKey: () => b.publicKey(),
      signHello: (h) => b.signHello(h),
      signAgreement: (a) => b.signAgreement(a),
      signClose: (c) => b.signClose(c),
      resyncLane: (r, sig) => b.resyncLane(r, sig),
      signStatusRequest: (r) => b.signStatusRequest(r),
      signVoucher: async (v, p) => {
        const sig = await b.signVoucher(v, p);
        if (drop.next) {
          drop.next = false;
          throw new KeydError('unavailable', 'keyd did not answer signVoucher within 60000 ms');
        }
        return sig;
      },
    };
    tab = oneLane({ signer: flaky });
    await tab.fetch(`${ORIGIN}/v1/a`);
    drop.next = true;
    await expect(tab.fetch(`${ORIGIN}/v1/a`)).rejects.toMatchObject({ code: 'unavailable' });
    // keyd holds seq 2 as pending; the next call puts keyd back on receipt 1 and signs seq 2 again.
    for (let i = 0; i < 2; i++) expect((await tab.fetch(`${ORIGIN}/v1/a`)).status).toBe(200);
    expect(tab.status().lanes[0]).toMatchObject({ seq: 3n, blocked: false });
  });

  it('checks each lane of a snapshot on its own: one that does not verify blocks only its lane', async () => {
    await Promise.all([1, 2].map(() => tab.fetch(`${ORIGIN}/v1/a`)));
    expect([...seller.heads.keys()].sort()).toEqual([0, 1]);
    const fresh = makeTab();
    seller.next = 'snapshot_bad_lane0';
    await fresh.resync();
    expect(fresh.status().lanes.slice(0, 2)).toMatchObject([
      { lane: 0, seq: 0n, blocked: true },
      { lane: 1, seq: 1n, blocked: false },
    ]);
  });
});

describe('after a seller key rotation', () => {
  const NEW_SEED = testSeed('rotated seller session key');
  const NEW_PUB = ed25519PublicKey(NEW_SEED);
  /** The seller record now: the rotated key, and `owner`. */
  const record = (owner: Uint8Array): SellerView => ({
    owner,
    wallet: new Uint8Array(32).fill(2),
    idp: 0,
    createdAt: 0n,
    sessionKey: ed25519KeyId(NEW_PUB),
    policy: { maxTabLimit: 50_000_000n, minBuyerTier: 0, minBuyerK: 0, minCycleMs: 60_000n, maxCycleMs: 86_400_000n, maxNewTabsPerDay: 10, priceScheduleHash: new Uint8Array(32), admitBadgeInvalid: false },
    registeredAt: 0n,
    day: 0n,
    tabsToday: 0,
  });

  beforeEach(() => {
    // keyd takes receipts under the openTab key and the seller's current key, as the contract does.
    s.tabs.set({ tabId: TAB_ID, maxLanes: 4, openedAt: chain.tab.openedAt, cycleMs: chain.tab.cycleMs, sellerKeys: [SELLER_PUB, NEW_PUB] });
    seller = new FakeSeller(clock, NEW_SEED);
  });

  it("accepts receipts and the close ack under the seller's current key while its record keeps the tab's seller owner", async () => {
    let reads = 0;
    tab = makeTab({ sellerOf: async () => (reads++, record(chain.tab.sellerOwner)) });
    expect((await tab.fetch(`${ORIGIN}/v1/a`)).status).toBe(200);
    expect((await tab.fetch(`${ORIGIN}/v1/a`)).status).toBe(200);
    const settlement = await tab.settle({ through: 'current' });
    expect(settlement).toMatchObject({ acked: true, amount: 2n * PRICE });
    expect(CloseAckV1Codec.verify(closeAckFor(settlement!.close), settlement!.ackSig!, NEW_PUB)).toBe(true);
    // One read learned the key for the receipts; the close reads the key the contract checks the ack with.
    expect(reads).toBe(2);
  });

  it('checks receipts that arrive while the key read is under way against the key it brings', async () => {
    let reads = 0;
    // A chain read that takes a while: the other lanes' receipts arrive before it answers.
    tab = makeTab({
      sellerOf: async () => {
        reads++;
        await new Promise((r) => setTimeout(r, 100));
        return record(chain.tab.sellerOwner);
      },
    });
    const answers = await Promise.all([1, 2, 3, 4].map(() => tab.fetch(`${ORIGIN}/v1/a`)));
    expect(answers.map((r) => r.status)).toEqual([200, 200, 200, 200]);
    expect(reads).toBe(1);
    expect(tab.status()).toMatchObject({ calls: 4, receiptedTotal: 4n * PRICE });
    expect(tab.status().lanes.map((l) => [l.seq, l.blocked])).toEqual([
      [1n, false],
      [1n, false],
      [1n, false],
      [1n, false],
    ]);
  });

  it('refuses the new key once the seller record belongs to another owner, and without sellerOf', async () => {
    tab = makeTab({ sellerOf: async () => record(new Uint8Array(32).fill(9)) });
    await expect(tab.fetch(`${ORIGIN}/v1/a`)).rejects.toSatisfy(failsWith('bad_receipt'));
    seller = new FakeSeller(clock, NEW_SEED);
    clock.ms += 1;
    tab = makeTab();
    await expect(tab.fetch(`${ORIGIN}/v1/a`)).rejects.toSatisfy(failsWith('bad_receipt'));
  });
});

describe('a 409 response_not_retained', () => {
  it('is refused on the first send of a voucher: it would charge for a response the buyer never got', async () => {
    seller.next = 'not_retained_first';
    await expect(tab.fetch(`${ORIGIN}/v1/a`)).rejects.toSatisfy(failsWith('bad_receipt'));
    expect(tab.status()).toMatchObject({ calls: 0, receiptedTotal: 0n });
    expect(tab.status().lanes[0]?.blocked).toBe(true);
  });

  it('is accepted on a resend of the same voucher bytes after the first answer was lost', async () => {
    seller.next = 'lost_not_retained';
    const res = await tab.fetch(`${ORIGIN}/v1/a`);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: 'response_not_retained' });
    expect(tab.status()).toMatchObject({ calls: 1, receiptedTotal: PRICE });
    expect(tab.status().lanes.every((l) => !l.blocked)).toBe(true);
  });
});

describe('the seller origin', () => {
  it('must be https and not a private or loopback host, unless allowPrivateHosts is set', () => {
    for (const origin of ['http://seller.example', 'https://127.0.0.1:8443', 'https://localhost', 'https://localhost.', 'https://api.localhost.', 'https://169.254.169.254', 'https://[::1]']) {
      expect(() => makeTab({ origin })).toThrow(expect.objectContaining({ code: 'host_not_allowed' }));
    }
    expect(makeTab({ origin: 'http://127.0.0.1:8080', allowPrivateHosts: true }).tabId).toBe(TAB_ID);
  });
});
