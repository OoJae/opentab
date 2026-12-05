import {
  closeAckFor,
  CloseAckV1Codec,
  closeHash,
  decodeCloseAckV1,
  decodeReceiptV1,
  encodeCloseAckV1,
  sha256,
  toHex,
  utf8,
} from '@opentab/codec';
import { describe, expect, it } from 'vitest';
import { closeMismatches, type CloseResult, SellerError } from '../src/index.js';
import { CCD, type Fixture, HOUR, makeTab, OTHER_SEED, SELLER_PUB, serve, setup, T0 } from './helpers.js';

function expectAck(r: CloseResult): Extract<CloseResult, { kind: 'ack' }> {
  if (r.kind !== 'ack') throw new Error(`expected an ack, got ${JSON.stringify(r.mismatches)}`);
  return r;
}

function expectCorrective(r: CloseResult): Extract<CloseResult, { kind: 'corrective' }> {
  if (r.kind !== 'corrective') throw new Error('expected a corrective snapshot');
  return r;
}

/** Two lanes used in cycle 0 (2 CCD + 1 CCD), then the clock moves into cycle 1. */
async function cycle0(): Promise<Fixture> {
  const f = setup({ now: T0 + 60_000n });
  await serve(f, { lane: 0, charge: CCD });
  await serve(f, { lane: 0, charge: CCD });
  await serve(f, { lane: 1, charge: CCD });
  f.clock.now = T0 + HOUR + 60_000n;
  return f;
}

describe('close: CloseAckV1 when the close matches the receipts', () => {
  it('acks an exact close, echoing issued_at, signed by the seller key', async () => {
    const f = await cycle0();
    const issuedAt = T0 + HOUR + 30_000n;
    const c = f.buyer.closeFromMemory(0, issuedAt);
    const ack = expectAck(await f.engine.close(f.tabId, c.bytes, c.sig));
    const expected = closeAckFor(c.close);
    expect(toHex(ack.bytes)).toBe(toHex(encodeCloseAckV1(expected)));
    const decoded = decodeCloseAckV1(ack.bytes);
    expect(decoded.issuedAt).toBe(issuedAt);
    expect(decoded.cycle).toBe(0);
    expect(toHex(decoded.closeHash)).toBe(toHex(closeHash(c.close)));
    expect(CloseAckV1Codec.verify(decoded, ack.sig, SELLER_PUB)).toBe(true);
  });

  it('acks a close that leaves out lanes whose recorded on-chain state already matches', async () => {
    const f = await cycle0();
    // Lane 1 was settled before: the chain records seq 1, 1 CCD on it.
    f.bureau.update(f.tabId, {
      lanes: [
        { seq: 0n, chargedCumulative: 0n },
        { seq: 1n, chargedCumulative: CCD },
        { seq: 0n, chargedCumulative: 0n },
        { seq: 0n, chargedCumulative: 0n },
      ],
      settledTotal: CCD,
      lastSettledCycle: 0,
    });
    f.gate.invalidateTab(f.tabId);
    const lane0 = f.buyer.lanes.get(0)!;
    const c = f.buyer.close(0, [{ lane: 0, seq: lane0.seq, chargedCumulative: lane0.cumulative, lastReceiptHash: lane0.prev }], 3n * CCD, f.clock.now);
    expectAck(await f.engine.close(f.tabId, c.bytes, c.sig));
  });

  it('acks a close of the current cycle mid-cycle', async () => {
    const f = setup({ now: T0 + 60_000n });
    await serve(f, { charge: CCD });
    const c = f.buyer.closeFromMemory(0, f.clock.now);
    expectAck(await f.engine.close(f.tabId, c.bytes, c.sig));
  });
});

describe('close: corrective lane snapshot when it does not match', () => {
  it('answers an understated cumulative with the last receipt of each lane', async () => {
    const f = await cycle0();
    const lane0 = f.buyer.lanes.get(0)!;
    const lane1 = f.buyer.lanes.get(1)!;
    const c = f.buyer.close(
      0,
      [
        { lane: 0, seq: lane0.seq, chargedCumulative: lane0.cumulative - 1n, lastReceiptHash: lane0.prev },
        { lane: 1, seq: lane1.seq, chargedCumulative: lane1.cumulative, lastReceiptHash: lane1.prev },
      ],
      3n * CCD - 1n,
      f.clock.now,
    );
    const r = expectCorrective(await f.engine.close(f.tabId, c.bytes, c.sig));
    expect(r.cycle).toBe(0);
    expect(r.mismatches).toEqual([{ lane: 0, field: 'charged_cumulative' }]);
    expect(r.lanes.map((l) => [l.receipt.lane, l.receipt.seq, l.receipt.chargedCumulative])).toEqual([
      [0, 2n, 2n * CCD],
      [1, 1n, CCD],
    ]);
    expect(f.signer.calls).not.toContain('closeAck');
  });

  it('flags a total that is not the sum of the stated and recorded lanes', async () => {
    const f = await cycle0();
    const c = f.buyer.close(0, [laneOf(f, 0), laneOf(f, 1)], 3n * CCD + 1n, f.clock.now);
    expect(expectCorrective(await f.engine.close(f.tabId, c.bytes, c.sig)).mismatches).toEqual([{ lane: null, field: 'total' }]);
  });

  it('flags a missing lane, a wrong seq and a wrong receipt hash', async () => {
    const f = await cycle0();
    const lane0 = f.buyer.lanes.get(0)!;
    const omitted = f.buyer.close(0, [{ lane: 0, seq: lane0.seq, chargedCumulative: lane0.cumulative, lastReceiptHash: lane0.prev }], 2n * CCD, f.clock.now);
    expect(expectCorrective(await f.engine.close(f.tabId, omitted.bytes, omitted.sig)).mismatches).toContainEqual({ lane: 1, field: 'omitted_lane' });

    const wrongSeq = f.buyer.close(0, [{ lane: 0, seq: 1n, chargedCumulative: lane0.cumulative, lastReceiptHash: lane0.prev }, laneOf(f, 1)], 3n * CCD, f.clock.now);
    expect(expectCorrective(await f.engine.close(f.tabId, wrongSeq.bytes, wrongSeq.sig)).mismatches).toEqual([{ lane: 0, field: 'seq' }]);

    const wrongHash = f.buyer.close(0, [{ ...laneOf(f, 0), lastReceiptHash: sha256(utf8('x')) }, laneOf(f, 1)], 3n * CCD, f.clock.now);
    expect(expectCorrective(await f.engine.close(f.tabId, wrongHash.bytes, wrongHash.sig)).mismatches).toEqual([
      { lane: 0, field: 'last_receipt_hash' },
    ]);
  });

  it('refuses to ack a close for cycle 0 that includes a receipt issued in cycle 1', async () => {
    const f = await cycle0();
    await serve(f, { lane: 1, charge: CCD }); // served in cycle 1
    const c = f.buyer.closeFromMemory(0, f.clock.now);
    const r = expectCorrective(await f.engine.close(f.tabId, c.bytes, c.sig));
    expect(r.mismatches).toContainEqual({ lane: 1, field: 'seq' });
    // The snapshot is as of the end of cycle 0: lane 1 still at seq 1.
    expect(r.lanes.find((l) => l.receipt.lane === 1)?.receipt.seq).toBe(1n);
    // Named as cycle 1 the same close matches.
    const c1 = f.buyer.closeFromMemory(1, f.clock.now);
    expectAck(await f.engine.close(f.tabId, c1.bytes, c1.sig));
  });

  it('refuses a close naming a cycle settleTab would reject', async () => {
    const f = await cycle0();
    const future = f.buyer.closeFromMemory(2, f.clock.now);
    expect(expectCorrective(await f.engine.close(f.tabId, future.bytes, future.sig)).mismatches).toContainEqual({ lane: null, field: 'cycle' });
    f.clock.now = T0 + 3n * HOUR + 1n; // cycle 3: cycle 0 is too old
    const old = f.buyer.closeFromMemory(0, f.clock.now);
    expect(expectCorrective(await f.engine.close(f.tabId, old.bytes, old.sig)).mismatches).toContainEqual({ lane: null, field: 'cycle' });
  });

  it('answers a close naming the largest u32 cycle with a corrective, not an error (its end is beyond the store)', async () => {
    const f = await cycle0();
    const far = f.buyer.closeFromMemory(0xffff_ffff, f.clock.now);
    const r = expectCorrective(await f.engine.close(f.tabId, far.bytes, far.sig));
    expect(r.mismatches).toContainEqual({ lane: null, field: 'cycle' });
    expect(r.lanes.map((l) => l.receipt.lane)).toEqual([0, 1]);
  });

  it('flags lanes out of order and beyond max_lanes', () => {
    const tab = makeTab({ maxLanes: 2 });
    const z = new Uint8Array(32);
    const close = {
      genesis: z,
      bureau: { index: 0n, subindex: 0n },
      tabId: 7n,
      cycle: 0,
      lanes: [
        { lane: 1, seq: 0n, chargedCumulative: 0n, lastReceiptHash: z },
        { lane: 0, seq: 0n, chargedCumulative: 0n, lastReceiptHash: z },
        { lane: 2, seq: 0n, chargedCumulative: 0n, lastReceiptHash: z },
      ],
      total: 0n,
      issuedAt: 0n,
    };
    const m = closeMismatches(close, tab, [], 0n);
    expect(m).toContainEqual({ lane: 0, field: 'lane_order' });
    expect(m).toContainEqual({ lane: 2, field: 'lane_range' });
  });
});

describe('close: malformed or foreign closes are refused', () => {
  async function refusal(p: Promise<unknown>): Promise<SellerError> {
    try {
      await p;
    } catch (e) {
      if (e instanceof SellerError) return e;
      throw e;
    }
    throw new Error('expected a SellerError');
  }

  it('refuses a close not signed by the line key, for another tab, or not decodable', async () => {
    const f = await cycle0();
    const forged = f.buyer.close(0, [laneOf(f, 0), laneOf(f, 1)], 3n * CCD, f.clock.now, OTHER_SEED);
    expect((await refusal(f.engine.close(f.tabId, forged.bytes, forged.sig))).code).toBe('bad_signature');
    const good = f.buyer.closeFromMemory(0, f.clock.now);
    expect((await refusal(f.engine.close(8n, good.bytes, good.sig))).code).toBe('wrong_tab');
    expect((await refusal(f.engine.close(f.tabId, good.bytes.subarray(1), good.sig))).code).toBe('malformed_close');
    f.bureau.update(f.tabId, { sellerToken: 1n });
    f.gate.invalidateTab(f.tabId);
    expect((await refusal(f.engine.close(f.tabId, good.bytes, good.sig))).code).toBe('wrong_seller');
  });
});

describe('lane snapshot', () => {
  it('returns verifiable last receipts per lane, optionally as of a time', async () => {
    const f = await cycle0();
    const snap = await f.engine.laneSnapshot(f.tabId);
    for (const s of snap) expect(decodeReceiptV1(s.bytes)).toEqual(s.receipt);
    expect(snap).toHaveLength(2);
    expect(await f.engine.laneSnapshot(f.tabId, T0)).toHaveLength(0);
  });
});

function laneOf(f: Fixture, lane: number) {
  const m = f.buyer.lanes.get(lane)!;
  return { lane, seq: m.seq, chargedCumulative: m.cumulative, lastReceiptHash: m.prev };
}
