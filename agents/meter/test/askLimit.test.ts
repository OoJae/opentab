import { accountAddressFromBase58, accountAddressToBase58, encodeVoucherV1, toHex, type VoucherV1 } from '@opentab/codec';
import { BATCH_SETTLEMENT_SCHEME, decodePaymentHeader, parseTabPayment } from '@opentab/seller';
import { exactNonceKey, exactPayload } from '@opentab/tab-gate';
import { describe, expect, it } from 'vitest';
import { BuyerRateLimit, payerOf } from '../src/index.js';
import { exactHeader, OWNER, tabHeader, WALLET } from './fixtures.js';

const b64 = (v: unknown): string => Buffer.from(JSON.stringify(v), 'utf8').toString('base64');
const NETWORK = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';

/** `payer:` + the alias of `address` whose last three bytes are zero. */
function named(address: string): string {
  const bytes = Uint8Array.from(accountAddressFromBase58(address));
  bytes.fill(0, 29);
  return `payer:${accountAddressToBase58(bytes)}`;
}

/**
 * The buyer of a payment tab-gate could serve, decided by tab-gate's own decoders, or null when it
 * refuses the header before anything is served: the exact path when `exactPayload` reads it (and
 * only for a readable sender and nonce), else the seller SDK's tab path. An upper bound: tab-gate
 * checks more (network, signature, lanes) before it serves.
 */
function servedBuyer(header: string): string | null {
  const exact = exactPayload(header);
  if (exact !== null) {
    if (exactNonceKey(exact) === null) return null;
    return named((exact['payload'] as { signedTransaction: { header: { sender: string } } }).signedTransaction.header.sender);
  }
  try {
    const decoded = decodePaymentHeader(header);
    return decoded.scheme === BATCH_SETTLEMENT_SCHEME ? `tab:${parseTabPayment(decoded.payload).voucher.tabId}` : null;
  } catch {
    return null;
  }
}

/** A real VoucherV1 for `tabId`, as the tab path decodes it. */
function voucherPayload(tabId: bigint, tabIdAs: 'string' | 'number' = 'string'): Record<string, unknown> {
  const v: VoucherV1 = {
    genesis: new Uint8Array(32).fill(0x42),
    bureau: { index: 13064n, subindex: 0n },
    tabId,
    lane: 1,
    seq: 3n,
    ackedCumulative: 10_000n,
    maxPrice: 3_000_000n,
    requestHash: new Uint8Array(32).fill(0x11),
    prevReceiptHash: new Uint8Array(32).fill(0x22),
    issuedAt: 1_795_000_000_000n,
  };
  return { tabId: tabIdAs === 'string' ? tabId.toString() : Number(tabId), lane: v.lane, voucher: toHex(encodeVoucherV1(v)), sig: '33'.repeat(64) };
}

/** An x402 exact PaymentPayload sent by `sender` (what @x402/concordium's client puts in the header). */
function exactJson(sender: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    x402Version: 2,
    resource: { url: 'https://meter.useopentab.com/v1/ask' },
    accepted: { scheme: 'exact', network: NETWORK, asset: 'CCD', amount: '25000000', payTo: WALLET, maxTimeoutSeconds: 300 },
    payload: { signedTransaction: { version: 1, header: { sender, nonce: '17', expiry: 1_795_000_000, numSignatures: 1 }, signature: 'ab'.repeat(64) } },
    ...extra,
  };
}

/** base64 of `json`, written so that it needs padding, without the padding. */
function unpadded(json: unknown): string {
  let text = JSON.stringify(json);
  if (text.length % 3 === 0) text += ' ';
  return Buffer.from(text, 'utf8').toString('base64').replace(/=+$/, '');
}

/** The ways a client may write one payment: padding, spacing, extra members, number forms. */
function variants(json: Record<string, unknown>): string[] {
  const text = b64(json);
  return [text, `  ${text}\t`, unpadded(json), Buffer.from(JSON.stringify(json, null, 2), 'utf8').toString('base64'), b64({ ...json, extensions: { 'payment-identifier': { id: 'p-1' } } })];
}

describe('payerOf', () => {
  it('names the tab of a voucher and the sender of an exact payment', () => {
    expect(payerOf(tabHeader('7'))).toBe('tab:7');
    expect(payerOf(tabHeader(7, 'accepted'))).toBe('tab:7');
    expect(payerOf(`  ${tabHeader('18446744073709551615')} `)).toBe('tab:18446744073709551615');
    // An account is named by its alias whose last three bytes are zero.
    expect(payerOf(exactHeader(WALLET))).toBe(named(WALLET));
    expect(payerOf(exactHeader(OWNER))).toBe(named(OWNER));
    expect(named(WALLET)).not.toBe(named(OWNER));
  });

  it('names one payer for every alias of an account, so aliases share one budget', () => {
    // Concordium account aliases share the first 29 bytes; the chain accepts any of them as sender.
    const bytes = accountAddressFromBase58(WALLET);
    const aliasBytes = Uint8Array.from(bytes);
    aliasBytes[29] = (bytes[29] ?? 0) ^ 0x5a;
    aliasBytes[31] = (bytes[31] ?? 0) ^ 0x01;
    const alias = accountAddressToBase58(aliasBytes);
    expect(alias).not.toBe(WALLET);
    expect(payerOf(exactHeader(alias))).toBe(payerOf(exactHeader(WALLET)));
    const otherBytes = Uint8Array.from(bytes);
    otherBytes[28] = (bytes[28] ?? 0) ^ 0x01;
    expect(payerOf(exactHeader(accountAddressToBase58(otherBytes)))).not.toBe(payerOf(exactHeader(WALLET)));

    const limit = new BuyerRateLimit({ perMinute: 6, burst: 1, now: () => 0 });
    limit.consume(payerOf(exactHeader(WALLET)) as string);
    expect(limit.check(payerOf(exactHeader(alias)) as string).ok).toBe(false);
  });

  it('names nobody for a missing, malformed or oversized header', () => {
    for (const h of [
      undefined,
      '',
      'dm91Y2hlcg==', // "voucher": not JSON
      'not base64!',
      b64({ x402Version: 1, payload: { tabId: '7' } }),
      b64({ x402Version: 2, payload: { tabId: '07' } }),
      b64({ x402Version: 2, payload: { tabId: '18446744073709551616' } }),
      b64({ x402Version: 2, payload: { tabId: -1 } }),
      b64({ x402Version: 2, payload: { tabId: 1.5 } }),
      exactHeader('not-an-account'),
      b64({ x402Version: 2, payload: { signedTransaction: { header: {} } } }),
      b64({ x402Version: 2, payload: {} }),
      b64({ x402Version: 2, payload: { tabId: '7', pad: 'x'.repeat(20_000) } }),
      // An exact payment whose transaction names no account: tab-gate refuses it (invalid_transaction_format).
      b64({ x402Version: 2, accepted: { scheme: 'exact' }, payload: { signedTransaction: { header: { sender: 'x', nonce: 1 } } } }),
      // Unpadded base64 is the exact path's only: the tab path refuses it.
      unpadded({ x402Version: 2, scheme: BATCH_SETTLEMENT_SCHEME, network: NETWORK, payload: { tabId: '7', lane: 0, voucher: '00', sig: '11'.repeat(64) } }),
    ]) {
      expect(payerOf(h), String(h).slice(0, 40)).toBeNull();
    }
  });

  it("refuses a header over 16 KiB before trimming it, as both of tab-gate's paths do", () => {
    const LIMIT = 16 * 1024;
    const fits = b64(exactJson(WALLET, { resource: { url: `https://meter.useopentab.com/v1/ask?${'q'.repeat(10_000)}` } }));
    expect(fits.length).toBeLessThanOrEqual(LIMIT);
    expect(servedBuyer(fits)).toBe(named(WALLET));
    expect(payerOf(fits)).toBe(named(WALLET));
    for (const h of [
      // Within the limit once trimmed, over it as sent.
      `${fits}${' '.repeat(LIMIT + 1 - fits.length)}`,
      `${tabHeader('7')}${' '.repeat(LIMIT)}`,
      b64(exactJson(WALLET, { resource: { url: `https://meter.useopentab.com/v1/ask?${'q'.repeat(13_000)}` } })),
    ]) {
      expect(h.length).toBeGreaterThan(LIMIT);
      expect(servedBuyer(h)).toBeNull();
      expect(payerOf(h)).toBeNull();
    }
  });

  it("names the buyer of every payment tab-gate's decoders could serve (so the edge never refuses one)", () => {
    const alias = (() => {
      const bytes = Uint8Array.from(accountAddressFromBase58(WALLET));
      bytes[31] = (bytes[31] ?? 0) ^ 0x07;
      return accountAddressToBase58(bytes);
    })();
    const jsons: Record<string, unknown>[] = [];
    for (const id of [0n, 7n, 9_007_199_254_740_993n, 18_446_744_073_709_551_615n]) {
      const payload = voucherPayload(id);
      jsons.push({ x402Version: 2, scheme: BATCH_SETTLEMENT_SCHEME, network: NETWORK, payload });
      jsons.push({ x402Version: 2, accepted: { scheme: BATCH_SETTLEMENT_SCHEME, network: NETWORK }, resource: { url: 'https://meter.useopentab.com/v1/ask' }, payload });
      jsons.push({ x402Version: 2, scheme: BATCH_SETTLEMENT_SCHEME, network: NETWORK, accepted: { scheme: BATCH_SETTLEMENT_SCHEME, network: NETWORK }, payload });
    }
    jsons.push({ x402Version: 2, scheme: BATCH_SETTLEMENT_SCHEME, network: NETWORK, payload: voucherPayload(42n, 'number') });
    for (const sender of [WALLET, OWNER, alias]) {
      jsons.push(exactJson(sender));
      // Members the exact path does not read: a top-level scheme of any type, a number nonce.
      jsons.push(exactJson(sender, { scheme: 7 }));
      jsons.push(exactJson(sender, { scheme: BATCH_SETTLEMENT_SCHEME, network: NETWORK }));
      const withNumberNonce = exactJson(sender);
      (withNumberNonce['payload'] as { signedTransaction: { header: Record<string, unknown> } }).signedTransaction.header['nonce'] = 17;
      jsons.push(withNumberNonce);
      // Longer than the tab path's 4096 characters, within the exact path's 16 KiB.
      jsons.push(exactJson(sender, { resource: { url: `https://meter.useopentab.com/v1/ask?${'q'.repeat(5_000)}` } }));
    }
    let served = 0;
    const kinds = new Set<string>();
    for (const json of jsons) {
      for (const header of variants(json)) {
        const buyer = servedBuyer(header);
        if (buyer === null) continue;
        served += 1;
        kinds.add(buyer.slice(0, buyer.indexOf(':')));
        expect(payerOf(header), header.slice(0, 60)).toBe(buyer);
      }
    }
    // Both paths were exercised, and so was an unpadded exact header, which the tab path would refuse.
    expect(kinds).toEqual(new Set(['tab', 'payer']));
    expect(served).toBeGreaterThan(jsons.length * 3);
    const bare = unpadded(exactJson(WALLET));
    expect(servedBuyer(bare)).toBe(named(WALLET));
    expect(payerOf(bare)).toBe(named(WALLET));
  });
});

describe('BuyerRateLimit', () => {
  function limiter(perMinute: number, burst: number, maxKeys?: number) {
    let t = 1_000_000;
    const limit = new BuyerRateLimit({ perMinute, burst, now: () => t, ...(maxKeys === undefined ? {} : { maxKeys }) });
    return { limit, advance: (ms: number) => (t += ms) };
  }

  it('allows a burst, then refuses with the seconds until the next call', () => {
    const { limit } = limiter(6, 3);
    for (let i = 0; i < 3; i++) {
      expect(limit.check('tab:7')).toEqual({ ok: true });
      limit.consume('tab:7');
    }
    expect(limit.check('tab:7')).toEqual({ ok: false, retryAfterSeconds: 10 });
    expect(limit.check('tab:8')).toEqual({ ok: true });
  });

  it('only counts what is consumed, and refills at the rate up to the burst', () => {
    const { limit, advance } = limiter(6, 2);
    for (let i = 0; i < 50; i++) expect(limit.check('tab:7').ok).toBe(true);
    limit.consume('tab:7');
    limit.consume('tab:7');
    expect(limit.check('tab:7').ok).toBe(false);
    advance(9_999);
    expect(limit.check('tab:7')).toEqual({ ok: false, retryAfterSeconds: 1 });
    advance(1);
    expect(limit.check('tab:7')).toEqual({ ok: true });
    advance(3_600_000);
    limit.consume('tab:7');
    limit.consume('tab:7');
    expect(limit.check('tab:7').ok).toBe(false);
  });

  it('carries calls admitted beyond the limit (concurrent ones) as a longer wait', () => {
    const { limit } = limiter(6, 1);
    for (let i = 0; i < 4; i++) limit.consume('payer:x');
    expect(limit.check('payer:x')).toEqual({ ok: false, retryAfterSeconds: 40 });
  });

  it('keeps a bounded number of buyers, dropping the ones that are fully refilled first', () => {
    const { limit, advance } = limiter(60, 1, 3);
    limit.consume('tab:1');
    advance(60_000);
    limit.consume('tab:2');
    limit.consume('tab:3');
    limit.consume('tab:4');
    expect(limit.size).toBeLessThanOrEqual(3);
    // tab:1 had refilled, so forgetting it changes nothing; the others are still limited.
    expect(limit.check('tab:1').ok).toBe(true);
    for (const k of ['tab:2', 'tab:3', 'tab:4']) expect(limit.check(k).ok, k).toBe(false);
  });

  it('refuses settings that would not limit', () => {
    expect(() => new BuyerRateLimit({ perMinute: 0, burst: 1 })).toThrow();
    expect(() => new BuyerRateLimit({ perMinute: 1, burst: 0 })).toThrow();
  });
});
