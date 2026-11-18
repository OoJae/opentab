import { encodeReceiptV1, receiptHash, type ReceiptV1 } from '@opentab/codec';
import { describe, expect, it } from 'vitest';
import { ClientError, FRESH_LANE, headOf, Lanes } from '../src/index.js';
import { BUREAU, GENESIS } from './helpers.js';

const receipt = (seq: bigint): ReceiptV1 => ({
  genesis: GENESIS,
  bureau: BUREAU,
  tabId: 1n,
  lane: 0,
  seq,
  voucherHash: new Uint8Array(32),
  responseHash: new Uint8Array(32),
  charged: 1n,
  chargedCumulative: seq,
  issuedAt: seq,
});

describe('Lanes', () => {
  it('hands out the lowest free lane and serves waiters in order', async () => {
    const lanes = new Lanes(2);
    expect(await lanes.acquire()).toBe(0);
    expect(await lanes.acquire()).toBe(1);
    const order: number[] = [];
    const a = lanes.acquire().then((l) => order.push(l));
    const b = lanes.acquire().then((l) => order.push(l));
    lanes.release(1);
    lanes.release(0);
    await Promise.all([a, b]);
    expect(order).toEqual([1, 0]);
    lanes.release(1);
    lanes.release(0);
    expect(await lanes.acquire()).toBe(0);
  });

  it('moves heads forward only, and resets to a snapshot', () => {
    const lanes = new Lanes(1);
    expect(lanes.head(0)).toBe(FRESH_LANE);
    lanes.advance(0, headOf(receipt(3n), new Uint8Array(64)));
    lanes.advance(0, headOf(receipt(2n), new Uint8Array(64)));
    expect(lanes.head(0).seq).toBe(3n);
    expect(lanes.head(0).receiptHash).toEqual(receiptHash(receipt(3n)));
    lanes.reset(0, headOf(receipt(2n), new Uint8Array(64)));
    expect(lanes.head(0).seq).toBe(2n);
    expect(encodeReceiptV1(lanes.head(0).last!.receipt)).toEqual(encodeReceiptV1(receipt(2n)));
    expect(() => lanes.head(1)).toThrow(RangeError);
    expect(() => new Lanes(0)).toThrow(RangeError);
  });

  it('never hands out a blocked lane, and fails everyone once no lane is usable', async () => {
    const lanes = new Lanes(2);
    lanes.block(0);
    expect(await lanes.acquire()).toBe(1);
    const waiting = lanes.acquire();
    lanes.release(0);
    lanes.block(1);
    await expect(waiting).rejects.toSatisfy((e: unknown) => e instanceof ClientError && e.code === 'no_usable_lane');
    await expect(lanes.acquire()).rejects.toSatisfy((e: unknown) => e instanceof ClientError && e.code === 'no_usable_lane');
    lanes.advance(0, headOf(receipt(1n), new Uint8Array(64)));
    expect(lanes.isBlocked(0)).toBe(false);
    expect(lanes.usable()).toBe(1);
  });
});
