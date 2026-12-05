import { AccountAddress, CcdAmount, Energy, SequenceNumber, Transaction, TransactionExpiry } from '@concordium/web-sdk';
import { describe, expect, it } from 'vitest';
import { energyToMicroCcd, energyToMicroEur, microCcdToMicroEur, parseMicro, withMargin } from '../src/cost.js';
import { FacilitatorError } from '../src/errors.js';
import { standardEnergy } from '../src/exact/policy.js';
import { splitReason } from '../src/exact/service.js';
import { canonicalJson, fingerprint } from '../src/hash.js';
import { addressKey, clientAddress, proxyModeOf } from '../src/http/clientAddress.js';
import { RateLimiter } from '../src/http/rateLimit.js';
import { KeyedQueue } from '../src/queue.js';
import { isPrunable, reportKeyFor } from '../src/services/relay.js';
import { amountDue } from '../src/services/settlement.js';
import { TEST_RATES } from './helpers/fakeChain.js';
import { accounts, CCD, closeFor, sellerFixture, tabFixture } from './helpers/harness.js';

describe('cost conversions', () => {
  it('converts energy to EUR and CCD with the chain rates, rounding up', () => {
    expect(energyToMicroEur(3_000n, TEST_RATES)).toBe(3_000n);
    expect(energyToMicroCcd(3_000n, TEST_RATES)).toBe(150_000n);
    expect(microCcdToMicroEur(150_000n, TEST_RATES)).toBe(3_000n);
    const odd = { euroPerEnergy: { numerator: 1n, denominator: 3n }, microCcdPerEuro: { numerator: 7n, denominator: 2n } };
    expect(energyToMicroEur(1n, odd)).toBe(333_334n);
    expect(energyToMicroCcd(1n, odd)).toBe(2n);
    expect(energyToMicroCcd(0n, odd)).toBe(0n);
    expect(() => energyToMicroEur(1n, { ...odd, euroPerEnergy: { numerator: 1n, denominator: 0n } })).toThrow();
  });

  it('parses micro amounts', () => {
    expect(parseMicro('0.50')).toBe(500_000n);
    expect(parseMicro('20')).toBe(20_000_000n);
    expect(parseMicro('0.000001')).toBe(1n);
    for (const bad of ['', '-1', '1.0000001', '1e3', '0x10', ' 1']) expect(() => parseMicro(bad)).toThrow();
  });

  it('adds the energy margin, rounding up', () => {
    expect(withMargin(2_871n, 20)).toBe(3_446n);
    expect(withMargin(100n, 0)).toBe(100n);
  });
});

describe('KeyedQueue', () => {
  it('runs tasks for one key one at a time and other keys in parallel', async () => {
    const q = new KeyedQueue();
    const log: string[] = [];
    let active = 0;
    let max = 0;
    const task = (name: string) => async () => {
      active += 1;
      max = Math.max(max, active);
      await new Promise((r) => setTimeout(r, 5));
      log.push(name);
      active -= 1;
      return name;
    };
    const results = await Promise.all([q.run('a', task('a1')), q.run('a', task('a2')), q.run('a', task('a3'))]);
    expect(results).toEqual(['a1', 'a2', 'a3']);
    expect(log).toEqual(['a1', 'a2', 'a3']);
    expect(max).toBe(1);
    max = 0;
    await Promise.all([q.run('x', task('x')), q.run('y', task('y'))]);
    expect(max).toBe(2);
    expect(q.activeKeys).toBe(0);
  });

  it('keeps going after a failed task and bounds the queue per key', async () => {
    const q = new KeyedQueue(2);
    const slow = () => new Promise<string>((r) => setTimeout(() => r('ok'), 10));
    const first = q.run('k', async () => {
      throw new Error('boom');
    });
    const second = q.run('k', slow);
    await expect(q.run('k', slow)).rejects.toMatchObject({ code: 'payer_queue_full', status: 429 });
    await expect(first).rejects.toThrow('boom');
    await expect(second).resolves.toBe('ok');
    await expect(q.run('k', slow)).resolves.toBe('ok');
  });
});

describe('request fingerprints', () => {
  it('canonical JSON sorts keys at every level and drops undefined', () => {
    expect(canonicalJson({ b: 1, a: { d: [2, { z: 1, y: 2 }], c: undefined } })).toBe('{"a":{"d":[2,{"y":2,"z":1}]},"b":1}');
    expect(canonicalJson(5n)).toBe('"5"');
  });

  it('fingerprints are length-prefixed', () => {
    expect(fingerprint('ab', 'c')).not.toBe(fingerprint('a', 'bc'));
    expect(fingerprint('a')).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('amountDue', () => {
  it('sums the larger of recorded and stated per lane, minus what is settled', () => {
    const tab = {
      ...tabFixture(),
      lanes: [
        { seq: 1n, chargedCumulative: 1n * CCD },
        { seq: 3n, chargedCumulative: 2n * CCD },
        { seq: 0n, chargedCumulative: 0n },
        { seq: 0n, chargedCumulative: 0n },
      ],
      settledTotal: 3n * CCD,
    };
    const close = { ...closeFor([[1, 5n, 4n * CCD]]), total: 5n * CCD };
    expect(amountDue(tab, close)).toEqual({ due: 2n * CCD, total: 5n * CCD, paidCalls: 2n });
  });

  it('a close that repeats the recorded state is due nothing', () => {
    expect(amountDue(tabFixture(), { ...closeFor([[0, 0n, 0n]]), total: 0n }).due).toBe(0n);
  });

  it('rejects with stable codes', () => {
    const err = (fn: () => unknown) => {
      try {
        fn();
      } catch (e) {
        return (e as FacilitatorError).code;
      }
      return null;
    };
    expect(err(() => amountDue(tabFixture(), { ...closeFor([[0, 1n, 1n]]), total: 2n }))).toBe('total_mismatch');
    expect(err(() => amountDue(tabFixture(), closeFor([[4, 1n, 1n]])))).toBe('lane_out_of_range');
    expect(err(() => amountDue(tabFixture(), closeFor([[1, 1n, 1n], [1, 2n, 2n]])))).toBe('lanes_not_increasing');
    const recorded = { ...tabFixture(), lanes: tabFixture().lanes.map(() => ({ seq: 2n, chargedCumulative: 2n })) };
    expect(err(() => amountDue(recorded, closeFor([[0, 1n, 5n]])))).toBe('lane_regressed');
    expect(err(() => amountDue(recorded, closeFor([[0, 3n, 1n]])))).toBe('lane_regressed');
  });
});

describe('RateLimiter', () => {
  it('lets a burst through, then one request per refill interval, per key', () => {
    let now = 0;
    const limiter = new RateLimiter({ perMinute: 6, burst: 2, now: () => now });
    expect([limiter.take('a'), limiter.take('a'), limiter.take('a')]).toEqual([0, 0, 10]);
    expect(limiter.take('b')).toBe(0);
    now += 9_000;
    expect(limiter.take('a')).toBe(1);
    now += 1_000;
    expect(limiter.take('a')).toBe(0);
    // Idle keys refill up to the burst only.
    now += 3_600_000;
    expect([limiter.take('a'), limiter.take('a'), limiter.take('a')]).toEqual([0, 0, 10]);
  });

  it('is off at a rate of 0 and forgets the least recently seen keys past its bound', () => {
    const off = new RateLimiter({ perMinute: 0, burst: 1 });
    expect([off.take('a'), off.take('a'), off.take('a')]).toEqual([0, 0, 0]);
    const small = new RateLimiter({ perMinute: 1, burst: 1, now: () => 0, maxKeys: 2 });
    small.take('a');
    small.take('b');
    small.take('c');
    expect(small.size).toBe(2);
    // `a` was forgotten: it starts over with a full bucket; `c` was not.
    expect(small.take('a')).toBe(0);
    expect(small.take('c')).toBeGreaterThan(0);
  });
});

describe('clientAddress', () => {
  const headers = (h: Record<string, string>) => (name: string) => h[name];

  it('behind Railway: X-Real-IP, else the leftmost X-Forwarded-For entry, else the private network', () => {
    expect(clientAddress(headers({ 'x-real-ip': '203.0.113.9', 'x-forwarded-for': '1.1.1.1' }), '10.0.0.1', 'railway')).toEqual({ key: '203.0.113.9', network: 'public' });
    expect(clientAddress(headers({ 'x-forwarded-for': '198.51.100.1, 10.0.0.2' }), '10.0.0.1', 'railway')).toEqual({ key: '198.51.100.1', network: 'public' });
    expect(clientAddress(headers({}), 'fd12::5', 'railway')).toEqual({ key: 'private:fd12:0:0:0::/64', network: 'private' });
  });

  it('keys IPv6 on its /64 and IPv4-mapped addresses as IPv4', () => {
    expect(addressKey('2001:db8:1:2:aaaa::1')).toBe('2001:db8:1:2::/64');
    expect(addressKey('[2001:db8:1:2::7]:443')).toBe('2001:db8:1:2::/64');
    expect(addressKey('::ffff:192.0.2.4')).toBe('192.0.2.4');
    expect(addressKey('192.0.2.4:8080')).toBe('192.0.2.4');
    expect(addressKey('not-an-ip')).toBeNull();
  });

  it('last-hop takes the last X-Forwarded-For entry; off takes the socket', () => {
    expect(clientAddress(headers({ 'x-forwarded-for': '1.1.1.1, 198.51.100.7' }), '10.0.0.1', 'last-hop').key).toBe('198.51.100.7');
    expect(clientAddress(headers({}), '10.0.0.1', 'last-hop').key).toBe('10.0.0.1');
    expect(clientAddress(headers({ 'x-real-ip': '203.0.113.9' }), '10.0.0.1', 'off')).toEqual({ key: '10.0.0.1', network: 'public' });
  });

  it('reads TRUST_PROXY as the other services do', () => {
    expect(proxyModeOf(undefined, {}, 'auto')).toBe('off');
    expect(proxyModeOf(undefined, { RAILWAY_ENVIRONMENT_ID: 'x' }, 'auto')).toBe('railway');
    expect(proxyModeOf('1', {}, 'auto')).toBe('last-hop');
    expect(proxyModeOf('true', { RAILWAY_PRIVATE_DOMAIN: 'f.railway.internal' }, 'auto')).toBe('railway');
    expect(proxyModeOf('0', { RAILWAY_ENVIRONMENT_ID: 'x' }, 'auto')).toBe('off');
    expect(() => proxyModeOf('maybe', {}, 'auto')).toThrow('TRUST_PROXY');
  });
});

describe('x402 exact reasons', () => {
  it('splits a scheme reason into its code and detail', () => {
    expect(splitReason('amount_mismatch: required 5, got 1', 'settle_failed')).toEqual({ code: 'amount_mismatch', detail: 'required 5, got 1' });
    expect(splitReason('preflight_nonce_mismatch', 'settle_failed')).toEqual({ code: 'preflight_nonce_mismatch', detail: null });
    expect(splitReason('finalization_failed: Transaction ab failed on-chain: x', 'settle_failed')).toEqual({
      code: 'finalization_failed',
      detail: 'Transaction ab failed on-chain: x',
    });
    expect(splitReason(undefined, 'verification_failed')).toEqual({ code: 'verification_failed', detail: null });
    expect(splitReason('Some Error: boom', 'verification_failed')).toEqual({ code: 'verification_failed', detail: null });
  });

  it("a standard CCD transfer's energy is what the SDK builds it with", () => {
    const signable = Transaction.transfer({ toAddress: AccountAddress.fromBase58(accounts.seller.address), amount: CcdAmount.fromMicroCcd(1n) })
      .addMetadata({ sender: AccountAddress.fromBase58(accounts.buyer.address), nonce: SequenceNumber.create(1n), expiry: TransactionExpiry.fromEpochSeconds(4_000_000_000) })
      .addSponsor(AccountAddress.fromBase58(accounts.sponsor.address))
      .build();
    const built = Transaction.preFinalized(signable).header.energyAmount.value;
    expect(standardEnergy(signable)).toBe(built);
    const padded = { ...signable, header: { ...signable.header, executionEnergyAmount: Energy.create(25_000n) } } as Transaction.Signable;
    expect(standardEnergy(padded)).toBe(built);
    expect(Transaction.preFinalized(padded).header.energyAmount.value).toBe(built + 25_000n - 300n);
  });
});

describe('isPrunable', () => {
  const s = { k: 0, openLimits: 0n, openDefaults: 0, flagUntil: 1_000n, defaultsTotal: 1, onTimeCycles: 0 };
  it('is the contract rule: nothing open, a flag that was set and has run out', () => {
    expect(isPrunable(s, 1_000n)).toBe(true);
    expect(isPrunable(s, 999n)).toBe(false);
    expect(isPrunable({ ...s, flagUntil: 0n }, 5_000n)).toBe(false);
    expect(isPrunable({ ...s, openDefaults: 1 }, 5_000n)).toBe(false);
    expect(isPrunable({ ...s, openLimits: 1n }, 5_000n)).toBe(false);
  });
});

describe('reportKeyFor', () => {
  const tab = tabFixture();
  const rotated = new Uint8Array(32).fill(11);
  it("is the contract's seller_key_for: the current pinned key while the tab's seller owner still owns the agent, else the snapshot", () => {
    expect(reportKeyFor(tab, sellerFixture(rotated))).toEqual(rotated);
    expect(reportKeyFor(tab, { ...sellerFixture(rotated), owner: accounts.stranger.raw })).toEqual(tab.sellerKey);
    expect(reportKeyFor(tab, null)).toEqual(tab.sellerKey);
    expect(reportKeyFor(tab, undefined)).toEqual(tab.sellerKey);
    // A pinned key that is not a well-formed session key: the contract falls back to the snapshot.
    const seller = sellerFixture(rotated);
    expect(reportKeyFor(tab, { ...seller, sessionKey: { ...seller.sessionKey, namespace: 'other' } })).toEqual(tab.sellerKey);
    expect(reportKeyFor(tab, { ...seller, sessionKey: { ...seller.sessionKey, publicKey: new Uint8Array(33) } })).toEqual(tab.sellerKey);
  });
});
