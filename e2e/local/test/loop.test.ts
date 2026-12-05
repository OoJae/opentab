/**
 * The local loop, end to end: handshake -> openTab -> 400 calls on 16 lanes with zero chain
 * transactions -> one sponsored settleTab that forwards exactly the amount due to the seller's
 * wallet -> a second buyer stops paying -> automatic reportDefault after the window -> that buyer
 * gets 403 at a second, independent tab-gate. Every signature and hash on the wire is checked
 * independently of the code that produced it.
 */
import {
  accountAddressToBase58,
  agreementHash,
  closeAckFor,
  CloseAckV1Codec,
  CloseVoucherV1Codec,
  decodeReceiptV1,
  decodeReportDefaultParams,
  decodeSettleTabParams,
  decodeVoucherV1,
  ed25519Verify,
  encodeVoucherV1,
  helloSigningBytes,
  acceptSigningBytes,
  type ReceiptV1,
  receiptHash,
  reportFor,
  ReportV1Codec,
  requestHash,
  responseHash,
  sha256,
  TabAgreementV1Codec,
  toHex,
  type VoucherV1,
  vouchersHash,
  zeroHash,
} from '@opentab/codec';
import type { Tab } from '@opentab/client';
import { HandshakeError } from '@opentab/handshake';
import { verifyAuditLog } from '@opentab/keyd';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CCD, type Loop, PRICE, SETTLE_WINDOW_MS, startLoop, type WireRecord } from '../src/loop.js';

const STRICT = { strict: true } as const;
const CYCLE_MS = 600_000n;
const CALLS = 400;
const LANES = 16;

let loop: Loop;
/** Per lane, the last seq of the 400 cycle-0 calls. */
const cycle0Heads = new Map<number, bigint>();

beforeAll(async () => {
  loop = await startLoop();
});

afterAll(async () => {
  await loop.close();
});

function decodeHeader<T>(value: string): T {
  return JSON.parse(Buffer.from(value, 'base64').toString('utf8')) as T;
}

interface PaidCall {
  readonly voucher: VoucherV1;
  readonly voucherBytes: Uint8Array;
  readonly voucherSig: Uint8Array;
  readonly receipt: ReceiptV1;
  readonly receiptBytes: Uint8Array;
  readonly receiptSig: Uint8Array;
  readonly commitmentId: string;
  readonly record: WireRecord;
}

/** Decodes a paid call from the wire, independently of the client. */
function paidCall(record: WireRecord): PaidCall {
  const sig = decodeHeader<{ payload: { voucher: string; sig: string } }>(record.paymentSignature ?? '');
  const res = decodeHeader<{ commitmentId: string; receipt: string; sig: string }>(record.paymentResponse ?? '');
  const voucherBytes = Buffer.from(sig.payload.voucher, 'hex');
  const receiptBytes = Buffer.from(res.receipt, 'hex');
  return {
    voucher: decodeVoucherV1(voucherBytes),
    voucherBytes,
    voucherSig: Buffer.from(sig.payload.sig, 'hex'),
    receipt: decodeReceiptV1(receiptBytes),
    receiptBytes,
    receiptSig: Buffer.from(res.sig, 'hex'),
    commitmentId: res.commitmentId,
    record,
  };
}

/** Runs `count` calls through `tab` with `workers` concurrent callers. */
async function burst(tab: Tab, base: string, count: number, workers: number): Promise<Response[]> {
  const out: Response[] = [];
  let next = 0;
  await Promise.all(
    Array.from({ length: workers }, async () => {
      for (;;) {
        const i = next++;
        if (i >= count) return;
        out.push(await tab.fetch(`${base}/v1/quote?i=${i}`));
      }
    }),
  );
  return out;
}

async function until(what: string, check: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe('the local OpenTab loop', () => {
  let tabA: Tab;
  let tabB1: Tab;
  let tabB2: Tab;

  it('handshakes and opens a tab with one sponsored openTab sent by the buyer wallet', async () => {
    const { clientA, buyerA, seller1, node, bureau, gate1Url } = loop;
    const offer = await clientA.discover(`${gate1Url}/v1/quote?i=0`);
    expect(offer).toMatchObject({ sellerToken: seller1.token, payTo: seller1.wallet.address, maxPricePerCall: PRICE });

    const sentBefore = node.sent.length;
    const opened = await clientA.openTab({
      url: gate1Url,
      sellerToken: offer.sellerToken,
      payTo: offer.payTo,
      limit: 50n * CCD,
      cycleMs: CYCLE_MS,
      maxLanes: LANES,
      maxPricePerCall: offer.maxPricePerCall,
    });
    tabA = opened.tab;
    const h = opened.handshake;

    // The handshake transcript: both signatures and the transcript hash bound into the agreement.
    expect(ed25519Verify(h.helloSig, helloSigningBytes(h.hello), buyerA.publicKey, STRICT)).toBe(true);
    expect(ed25519Verify(h.acceptSig, acceptSigningBytes(h.accept), seller1.publicKey, STRICT)).toBe(true);
    expect(TabAgreementV1Codec.verify(h.agreement, h.openTab.buyerSig, buyerA.publicKey, STRICT)).toBe(true);
    expect(TabAgreementV1Codec.verify(h.agreement, h.openTab.sellerSig, seller1.publicKey, STRICT)).toBe(true);
    expect(toHex(h.agreement.handshakeHash)).toBe(toHex(h.handshakeHash));
    expect(h.hello.aud.url).toBe(`${gate1Url}/.well-known/ccd-tab/handshake`);
    const terms = await fetch(`${gate1Url}/.well-known/ccd-tab/terms`);
    expect(toHex(h.agreement.termsHash)).toBe(toHex(sha256(new Uint8Array(await terms.arrayBuffer()))));

    // Exactly one transaction: openTab, sent by the buyer wallet and co-signed by the sponsor.
    expect(node.sent.length).toBe(sentBefore + 1);
    const tx = node.sent.at(-1);
    expect(tx).toMatchObject({ receiveName: 'tab_bureau.openTab', sender: buyerA.wallet.address, sponsor: loop.sponsor.address, ok: true, amount: 0n });
    expect(tx?.events).toEqual([{ type: 'TabOpened', tabId: tabA.tabId, lineId: loop.lineA, sellerToken: seller1.token }]);
    const view = bureau.tabOf(tabA.tabId);
    expect(view?.agreementHash).toEqual(agreementHash(h.agreement));
    expect(view?.sellerWallet).toEqual(seller1.wallet.raw);
    expect(toHex(view?.sellerKey ?? new Uint8Array())).toBe(toHex(seller1.publicKey));
  });

  it('pays 400 calls on 16 lanes with vouchers and receipts and zero chain transactions', async () => {
    const { node, buyerA, seller1, gate1Url, upstream } = loop;
    const sentBefore = node.sent.length;
    const nonceBefore = node.nonceOf(buyerA.wallet.address);
    const servedBefore = upstream.served();
    const wireBefore = loop.wire.length;
    loop.clock.advance(1_000);

    const responses = await burst(tabA, gate1Url, CALLS, LANES);
    expect(responses.map((r) => r.status)).toEqual(Array.from({ length: CALLS }, () => 200));

    expect(node.sent.length).toBe(sentBefore);
    expect(node.nonceOf(buyerA.wallet.address)).toBe(nonceBefore);
    expect(upstream.served() - servedBefore).toBe(CALLS);

    const calls = loop.wire.slice(wireBefore).filter((r) => r.paymentSignature !== null).map(paidCall);
    expect(calls).toHaveLength(CALLS);
    const byLane = new Map<number, PaidCall[]>();
    for (const c of calls) byLane.set(c.voucher.lane, [...(byLane.get(c.voucher.lane) ?? []), c]);
    expect([...byLane.keys()].sort((a, b) => a - b)).toEqual(Array.from({ length: LANES }, (_, i) => i));

    let total = 0n;
    for (const lane of byLane.values()) {
      lane.sort((a, b) => Number(a.voucher.seq - b.voucher.seq));
      let prev: PaidCall | null = null;
      for (const [i, c] of lane.entries()) {
        const v = c.voucher;
        const url = new URL(c.record.url);
        expect(v.tabId).toBe(tabA.tabId);
        expect(v.seq).toBe(BigInt(i + 1));
        expect(toHex(v.requestHash)).toBe(toHex(requestHash('GET', url.pathname + url.search)));
        expect(ed25519Verify(c.voucherSig, c.voucherBytes, buyerA.publicKey, STRICT)).toBe(true);
        expect(toHex(encodeVoucherV1(v))).toBe(toHex(c.voucherBytes));
        // The voucher continues the lane: acked cumulative and the hash of the previous receipt.
        expect(v.ackedCumulative).toBe(prev?.receipt.chargedCumulative ?? 0n);
        expect(toHex(v.prevReceiptHash)).toBe(toHex(prev === null ? zeroHash() : receiptHash(prev.receipt)));
        // The receipt answers exactly this voucher and this response body, signed by the seller key.
        expect(c.commitmentId).toBe(toHex(sha256(c.voucherBytes)));
        expect(toHex(c.receipt.voucherHash)).toBe(c.commitmentId);
        expect(toHex(c.receipt.responseHash)).toBe(toHex(responseHash(c.record.body)));
        expect(c.receipt).toMatchObject({ tabId: tabA.tabId, lane: v.lane, seq: v.seq, charged: PRICE, chargedCumulative: v.ackedCumulative + PRICE });
        expect(ed25519Verify(c.receiptSig, c.receiptBytes, seller1.publicKey, STRICT)).toBe(true);
        total += c.receipt.charged;
        prev = c;
      }
      if (prev !== null) cycle0Heads.set(prev.voucher.lane, prev.voucher.seq);
    }
    expect(total).toBe(BigInt(CALLS) * PRICE);
    expect(tabA.status()).toMatchObject({ receiptedTotal: BigInt(CALLS) * PRICE, settledTotal: 0n, calls: CALLS });
    expect(loop.gate1.metrics.get('tabgate_paid_calls_total', { payment: 'tab', via: 'http' })).toBe(BigInt(CALLS));
  }, 120_000);

  it('settles cycle 0 once, on time inside cycle 1, while the buyer keeps calling: the seller wallet receives exactly the amount due', async () => {
    const { node, bureau, buyerA, seller1, sponsor, gate1Url } = loop;
    const due = BigInt(CALLS) * PRICE;
    const sellerBefore = node.balanceOf(seller1.wallet.address);
    const walletBefore = node.balanceOf(buyerA.wallet.address);
    const sponsorBefore = node.balanceOf(sponsor.address);
    const view = bureau.tabOf(tabA.tabId)!;
    // Cycle 1, inside its grace period: the buyer calls on every lane before it settles cycle 0.
    loop.clock.ms = Number(view.openedAt + view.cycleMs + 5_000n);
    expect((await burst(tabA, gate1Url, LANES, LANES)).every((r) => r.status === 200)).toBe(true);

    const settlement = await tabA.settle();
    expect(settlement).not.toBeNull();
    const s = settlement!;
    expect(s).toMatchObject({ cycle: 0, total: due, amount: due, acked: true });
    // The close is signed by the line's session key; the ack is the contract's rebuilt ack, signed by the seller key.
    expect(CloseVoucherV1Codec.verify(s.close, s.closeSig, buyerA.publicKey, STRICT)).toBe(true);
    expect(s.close.lanes).toHaveLength(LANES);
    // Each lane is stated at its last receipt of cycle 0, not at its cycle-1 call.
    expect(s.close.lanes.map((l) => [l.lane, l.seq])).toEqual([...cycle0Heads.entries()].sort(([a], [b]) => a - b));
    expect(s.ackSig).not.toBeNull();
    expect(CloseAckV1Codec.verify(closeAckFor(s.close), s.ackSig!, seller1.publicKey, STRICT)).toBe(true);

    const tx = node.sent.at(-1);
    expect(tx).toMatchObject({ hash: s.txHash, receiveName: 'tab_bureau.settleTab', sender: buyerA.wallet.address, sponsor: sponsor.address, amount: due, ok: true });
    const params = decodeSettleTabParams(tx!.parameter!);
    expect(CloseVoucherV1Codec.encode(params.close)).toEqual(CloseVoucherV1Codec.encode(s.close));
    expect(tx?.events).toContainEqual({ type: 'TabSettled', tabId: tabA.tabId, cycle: 0, onTime: true, acked: true });

    expect(node.balanceOf(seller1.wallet.address) - sellerBefore).toBe(due);
    expect(walletBefore - node.balanceOf(buyerA.wallet.address)).toBe(due);
    expect(node.balanceOf(sponsor.address)).toBeLessThan(sponsorBefore);
    expect(bureau.state.balance).toBe(0n);
    expect(bureau.tabOf(tabA.tabId)).toMatchObject({ settledTotal: due, lastSettledCycle: 0, lastAcked: true, status: 'Active' });
    // The buyer wallet sent two transactions in all: openTab and settleTab.
    expect(node.nonceOf(buyerA.wallet.address)).toBe(3n);
    expect(tabA.status()).toMatchObject({ settledTotal: due, outstanding: BigInt(LANES) * PRICE });
    // Calls go on in cycle 1 after the settlement: keyd closed cycle 0 only.
    expect((await burst(tabA, gate1Url, LANES, LANES / 2)).every((r) => r.status === 200)).toBe(true);
    // Nothing more is due for cycle 0, and cycle 1 is not over.
    expect(await tabA.settle()).toBeNull();
  });

  it('settles cycle 1 on time inside cycle 2: every cycle is settled once, with no gap in the calls', async () => {
    const { node, bureau, seller1 } = loop;
    const view = bureau.tabOf(tabA.tabId)!;
    const sellerBefore = node.balanceOf(seller1.wallet.address);
    loop.clock.ms = Number(view.openedAt + 2n * view.cycleMs + 2_000n);
    const s = (await tabA.settle())!;
    const due = 2n * BigInt(LANES) * PRICE;
    expect(s).toMatchObject({ cycle: 1, amount: due, total: BigInt(CALLS) * PRICE + due, acked: true });
    expect(node.sent.at(-1)?.events).toContainEqual({ type: 'TabSettled', tabId: tabA.tabId, cycle: 1, onTime: true, acked: true });
    expect(node.balanceOf(seller1.wallet.address) - sellerBefore).toBe(due);
    expect(bureau.tabOf(tabA.tabId)).toMatchObject({ settledTotal: BigInt(CALLS) * PRICE + due, lastSettledCycle: 1 });
    expect(tabA.status()).toMatchObject({ outstanding: 0n });
    expect(await tabA.settle()).toBeNull();
  });

  it("shows a tab's receipts and amounts to its buyer only (GET /tab/:id signed by the line key through keyd)", async () => {
    const anonymous = await fetch(`${loop.gate1Url}/tab/${tabA.tabId}`);
    expect(anonymous.status).toBe(401);
    expect(await anonymous.json()).not.toHaveProperty('lanes');
    const before = loop.wire.length;
    await tabA.resync();
    const read = loop.wire.slice(before).find((r) => r.method === 'GET' && r.url.endsWith(`/tab/${tabA.tabId}`));
    expect(read?.status).toBe(200);
    expect(tabA.status().lanes.every((l) => !l.blocked)).toBe(true);
  });

  it('a second buyer opens tabs at both sellers and makes calls it never pays for', async () => {
    const { clientB, seller1, seller2, gate1Url, gate2Url } = loop;
    loop.clock.advance(1_000);
    tabB1 = (await clientB.openTab({ url: gate1Url, sellerToken: seller1.token, limit: 10n * CCD, cycleMs: CYCLE_MS, maxLanes: 4, maxPricePerCall: PRICE })).tab;
    tabB2 = (await clientB.openTab({ url: gate2Url, sellerToken: seller2.token, limit: 10n * CCD, cycleMs: CYCLE_MS, maxLanes: 4, maxPricePerCall: PRICE })).tab;
    loop.clock.advance(1_000);
    // The first voucher on the tab is refused before it reaches the books: the gate cannot read the chain.
    loop.node.sellerReadsDown = true;
    const refused = await tabB1.fetch(`${gate1Url}/v1/quote?i=0`);
    loop.node.sellerReadsDown = false;
    expect(refused.status).toBe(503);
    expect(((await refused.json()) as { error: string }).error).toBe('chain_unavailable');
    // The lane is not stuck at seq 1: keyd signs seq 1 again for the next call.
    expect(tabB1.status().lanes.every((l) => !l.blocked)).toBe(true);
    const b1 = await burst(tabB1, gate1Url, 12, 3);
    expect(b1.every((r) => r.status === 200)).toBe(true);
    const b2 = await tabB2.fetch(`${gate2Url}/v1/quote?i=1`);
    expect(b2.status).toBe(200);
    // Charged once per served call: the refused seq-1 voucher never reached the seller's books.
    expect(tabB1.status().receiptedTotal).toBe(12n * PRICE);
    expect((await loop.gate1.engine.laneSnapshot(tabB1.tabId)).reduce((sum, r) => sum + r.receipt.chargedCumulative, 0n)).toBe(12n * PRICE);
  });

  it('refuses the defaulter as past due once the grace period ends, before the report window', async () => {
    const view = loop.bureau.tabOf(tabB1.tabId)!;
    loop.clock.ms = Number(view.openedAt + view.cycleMs + view.graceMs + 1_000n);
    const res = await tabB1.fetch(`${loop.gate1Url}/v1/quote?i=99`);
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toBe('past_due');
    // The refused voucher never reached the seller's books; keyd's lane was rewound to its last receipt.
    expect(tabB1.status().lanes.some((l) => l.blocked)).toBe(false);
  });

  it('reports the default automatically once the report window opens, from the buyer\'s own vouchers', async () => {
    const { bureau, node, buyerB, seller1, gate1, gate2 } = loop;
    const view = bureau.tabOf(tabB1.tabId)!;
    const invalidationsBefore = gate2.gate.stats.invalidations;
    gate1.start(25);
    loop.clock.ms = Number(view.openedAt + view.cycleMs + view.graceMs + SETTLE_WINDOW_MS + 1_000n);
    await until('the relayed reportDefault', () => node.sent.some((t) => t.receiveName === 'tab_bureau.reportDefault' && t.ok));

    const tx = node.sent.find((t) => t.receiveName === 'tab_bureau.reportDefault' && t.ok)!;
    expect(tx.sender).toBe(loop.relay.address);
    expect(tx.sponsor).toBeNull();
    const params = decodeReportDefaultParams(tx.parameter!);
    expect(params).toMatchObject({ tabId: tabB1.tabId, cycle: 0 });
    // The evidence: the buyer's own vouchers, each signed by its pinned session key, and the seller's ReportV1.
    expect(params.vouchers.length).toBeGreaterThan(0);
    for (const { voucher, sig } of params.vouchers) {
      expect(ed25519Verify(sig, encodeVoucherV1(voucher), buyerB.publicKey, STRICT)).toBe(true);
      expect(voucher.tabId).toBe(tabB1.tabId);
    }
    const report = reportFor({ genesis: loop.bureau.config.genesis, bureau: loop.bureau.config.address, tabId: tabB1.tabId, cycle: 0, vouchers: params.vouchers, openedAt: view.openedAt, cycleMs: view.cycleMs });
    expect(ReportV1Codec.verify(report, params.reportSig!, seller1.publicKey, STRICT)).toBe(true);
    expect(tx.events).toEqual([{ type: 'DefaultReported', tabId: tabB1.tabId, evidenceHash: vouchersHash(params.vouchers) }]);

    const proven = params.vouchers.reduce((sum, { voucher }) => sum + voucher.ackedCumulative, 0n);
    expect(proven).toBeGreaterThan(0n);
    expect(bureau.tabOf(tabB1.tabId)).toMatchObject({ status: 'Defaulted', reportedTotal: proven });
    const standing = bureau.standingOf({ kind: 'account', account: buyerB.owner.raw });
    expect(standing.openDefaults).toBe(1);
    expect(standing.flagUntil).toBeGreaterThan(BigInt(loop.clock.ms));
    // The finalized DefaultReported reached the other seller's check_spend cache.
    expect(gate2.gate.stats.invalidations).toBeGreaterThan(invalidationsBefore);
    expect(accountAddressToBase58(bureau.tabOf(tabB1.tabId)!.sellerWallet)).toBe(seller1.wallet.address);
  });

  it('the defaulter gets 403 at the second, independent tab-gate, on its tab and on a new handshake', async () => {
    const { clientB, seller2, gate2Url, upstream } = loop;
    const served = upstream.served();
    const res = await tabB2.fetch(`${gate2Url}/v1/quote?i=2`);
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: 'owner_defaulted', reason: 'OwnerDefaulted' });
    expect(upstream.served()).toBe(served);

    const handshake = clientB.openTab({ url: gate2Url, sellerToken: seller2.token, limit: CCD, cycleMs: CYCLE_MS, maxLanes: 1, maxPricePerCall: PRICE });
    await expect(handshake).rejects.toSatisfy(
      (e: unknown) => e instanceof HandshakeError && e.code === 'seller_rejected' && e.remote?.status === 403 && e.remote.code === 'owner_defaulted',
    );
    // The honest buyer is unaffected.
    expect(loop.bureau.checkSpend(tabA.tabId, 0n, BigInt(loop.clock.ms))).toEqual({ go: true });
  });

  it('keyd audited every signature in an intact hash chain', async () => {
    for (const log of loop.auditLogs) {
      const result = await verifyAuditLog(log);
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.entries).toBeGreaterThan(CALLS / 2);
    }
  });
});
