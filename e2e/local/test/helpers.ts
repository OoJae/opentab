/**
 * Wire checks shared by the e2e/local suites. Everything here decodes what the buyer client sent
 * and received from the recorded wire, independently of the client, keyd and the seller code.
 */
import { createPublicKey, type KeyObject, verify } from 'node:crypto';
import {
  decodeReceiptV1,
  decodeVoucherV1,
  encodeVoucherV1,
  type ReceiptV1,
  receiptHash,
  requestHash,
  responseHash,
  sha256,
  toHex,
  type VoucherV1,
  zeroHash,
} from '@opentab/codec';
import type { Tab } from '@opentab/client';
import { expect } from 'vitest';
import type { WireRecord } from '../src/loop.js';

export const STRICT = { strict: true } as const;

const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const keys = new Map<string, KeyObject>();

/**
 * Ed25519 verification by Node's OpenSSL (RFC 8032), not by the code under test (which uses
 * @noble/ed25519); it is also much faster, which matters for thousands of calls.
 */
export function ed25519VerifyNode(sig: Uint8Array, message: Uint8Array, publicKey: Uint8Array): boolean {
  const id = Buffer.from(publicKey).toString('hex');
  let key = keys.get(id);
  if (key === undefined) {
    key = createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, publicKey]), format: 'der', type: 'spki' });
    keys.set(id, key);
  }
  return sig.length === 64 && verify(null, message, key, sig);
}

export function decodeHeader<T>(value: string): T {
  return JSON.parse(Buffer.from(value, 'base64').toString('utf8')) as T;
}

export interface PaidCall {
  readonly voucher: VoucherV1;
  readonly voucherBytes: Uint8Array;
  readonly voucherSig: Uint8Array;
  readonly receipt: ReceiptV1;
  readonly receiptBytes: Uint8Array;
  readonly receiptSig: Uint8Array;
  readonly commitmentId: string;
  readonly record: WireRecord;
}

/** Decodes a paid call (a voucher and the seller's receipt) from the wire. */
export function paidCall(record: WireRecord): PaidCall {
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

/**
 * A receipt the seller handed back in a corrective `402 lane_out_of_sync` snapshot with the voucher
 * it answers, and that no PAYMENT-RESPONSE carried: a zero-charge receipt closing a call nobody got
 * an answer for (for example one a crashed process was serving).
 */
export interface Closure {
  readonly voucher: VoucherV1;
  readonly voucherBytes: Uint8Array;
  readonly voucherSig: Uint8Array;
  readonly receipt: ReceiptV1;
  readonly receiptBytes: Uint8Array;
  readonly receiptSig: Uint8Array;
  readonly commitmentId: string;
  readonly record: null;
}

/** Zero-charge receipts (with their vouchers) from the corrective snapshots in `records`. */
export function closuresFrom(records: readonly WireRecord[]): Closure[] {
  const out: Closure[] = [];
  for (const r of records) {
    if (r.status !== 402 || r.paymentResponse !== null) continue;
    let body: { error?: unknown; lanes?: unknown };
    try {
      body = JSON.parse(Buffer.from(r.body).toString('utf8')) as typeof body;
    } catch {
      continue;
    }
    if (body.error !== 'lane_out_of_sync' || !Array.isArray(body.lanes)) continue;
    for (const entry of body.lanes as { receipt: string; sig: string; voucher?: string; voucherSig?: string }[]) {
      if (entry.voucher === undefined || entry.voucherSig === undefined) continue;
      const receiptBytes = Buffer.from(entry.receipt, 'hex');
      const receipt = decodeReceiptV1(receiptBytes);
      if (receipt.charged !== 0n) continue;
      const voucherBytes = Buffer.from(entry.voucher, 'hex');
      out.push({
        voucher: decodeVoucherV1(voucherBytes),
        voucherBytes,
        voucherSig: Buffer.from(entry.voucherSig, 'hex'),
        receipt,
        receiptBytes,
        receiptSig: Buffer.from(entry.sig, 'hex'),
        commitmentId: toHex(receipt.voucherHash),
        record: null,
      });
    }
  }
  return out;
}

/** The receipted calls in `records` (a voucher sent and a PAYMENT-RESPONSE received), decoded. */
export function receiptedCalls(records: readonly WireRecord[]): PaidCall[] {
  return records.filter((r) => r.paymentSignature !== null && r.paymentResponse !== null).map(paidCall);
}

/** The vouchers in `records` the seller refused before serving (no PAYMENT-RESPONSE), by status. */
export function refusedVouchers(records: readonly WireRecord[]): Map<number, number> {
  const out = new Map<number, number>();
  for (const r of records) if (r.paymentSignature !== null && r.paymentResponse === null) out.set(r.status, (out.get(r.status) ?? 0) + 1);
  return out;
}

export interface LaneCheck {
  readonly tabId: bigint;
  readonly buyerKey: Uint8Array;
  readonly sellerKey: Uint8Array;
  /** What each receipt must charge, from the HTTP status the buyer got. */
  readonly charge: (status: number) => bigint;
}

export interface LaneSummary {
  /** Receipts per lane, deduplicated (a replayed voucher gets its stored receipt again). */
  readonly lanes: Map<number, (PaidCall | Closure)[]>;
  /** Sum of `charged` over every distinct receipt. */
  readonly total: bigint;
  /** Distinct receipts (one per voucher the seller served). */
  readonly receipts: number;
}

/**
 * Checks every receipted call and the chain of each lane from the wire: the voucher and receipt
 * signatures, the request and response hashes, the commitment id, and per lane `seq` = 1, 2, ...
 * with each voucher's `acked_cumulative` and `prev_receipt_hash` continuing the previous receipt.
 * A voucher answered twice (a replay) must get the same receipt both times, and no lane position
 * may carry two receipts: nothing is charged twice.
 */
export function verifyLanes(calls: readonly PaidCall[], check: LaneCheck, closures: readonly Closure[] = []): LaneSummary {
  const byCommitment = new Map<string, PaidCall | Closure>();
  for (const c of calls) {
    const seen = byCommitment.get(c.commitmentId);
    if (seen !== undefined) {
      expect(toHex(c.receiptBytes), 'a replayed voucher gets its stored receipt').toBe(toHex(seen.receiptBytes));
      continue;
    }
    byCommitment.set(c.commitmentId, c);
  }
  for (const c of closures) {
    const seen = byCommitment.get(c.commitmentId);
    if (seen !== undefined) {
      expect(toHex(c.receiptBytes), 'a snapshot repeats the receipt the voucher got').toBe(toHex(seen.receiptBytes));
      continue;
    }
    byCommitment.set(c.commitmentId, c);
  }
  const lanes = new Map<number, (PaidCall | Closure)[]>();
  for (const c of byCommitment.values()) lanes.set(c.voucher.lane, [...(lanes.get(c.voucher.lane) ?? []), c]);
  let total = 0n;
  for (const lane of lanes.values()) {
    lane.sort((a, b) => Number(a.voucher.seq - b.voucher.seq));
    let prev: PaidCall | Closure | null = null;
    for (const [i, c] of lane.entries()) {
      const v = c.voucher;
      expect(v.tabId).toBe(check.tabId);
      expect(v.seq, `lane ${v.lane} has one receipt per position`).toBe(BigInt(i + 1));
      expect(ed25519VerifyNode(c.voucherSig, c.voucherBytes, check.buyerKey)).toBe(true);
      expect(toHex(encodeVoucherV1(v))).toBe(toHex(c.voucherBytes));
      expect(v.ackedCumulative).toBe(prev?.receipt.chargedCumulative ?? 0n);
      expect(toHex(v.prevReceiptHash)).toBe(toHex(prev === null ? zeroHash() : receiptHash(prev.receipt)));
      expect(c.commitmentId).toBe(toHex(sha256(c.voucherBytes)));
      expect(toHex(c.receipt.voucherHash)).toBe(c.commitmentId);
      let charged = 0n;
      if (c.record !== null) {
        const url = new URL(c.record.url);
        expect(toHex(v.requestHash)).toBe(toHex(requestHash(c.record.method, url.pathname + url.search)));
        expect(toHex(c.receipt.responseHash)).toBe(toHex(responseHash(c.record.body)));
        charged = check.charge(c.record.status);
      }
      expect(c.receipt).toMatchObject({ tabId: check.tabId, lane: v.lane, seq: v.seq, charged, chargedCumulative: v.ackedCumulative + charged });
      expect(ed25519VerifyNode(c.receiptSig, c.receiptBytes, check.sellerKey)).toBe(true);
      total += c.receipt.charged;
      prev = c;
    }
  }
  return { lanes, total, receipts: byCommitment.size };
}

/** Runs `count` calls through `tab` with `workers` concurrent callers; `onError` decides about a thrown call. */
export async function burst(
  tab: Tab,
  base: string,
  count: number,
  workers: number,
  opts: { readonly start?: number; readonly onError?: (e: unknown) => Promise<void> } = {},
): Promise<Response[]> {
  const out: Response[] = [];
  const start = opts.start ?? 0;
  let next = 0;
  await Promise.all(
    Array.from({ length: workers }, async () => {
      for (;;) {
        const i = next++;
        if (i >= count) return;
        try {
          out.push(await tab.fetch(`${base}/v1/quote?i=${start + i}`));
        } catch (e) {
          if (opts.onError === undefined) throw e;
          await opts.onError(e);
        }
      }
    }),
  );
  return out;
}

export async function until(what: string, check: () => boolean | Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** Counts statuses. */
export function statuses(responses: readonly Response[]): Record<number, number> {
  const out: Record<number, number> = {};
  for (const r of responses) out[r.status] = (out[r.status] ?? 0) + 1;
  return out;
}
