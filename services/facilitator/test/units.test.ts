import { describe, expect, it } from 'vitest';
import { energyToMicroCcd, energyToMicroEur, microCcdToMicroEur, parseMicro, withMargin } from '../src/cost.js';
import { FacilitatorError } from '../src/errors.js';
import { canonicalJson, fingerprint } from '../src/hash.js';
import { KeyedQueue } from '../src/queue.js';
import { amountDue } from '../src/services/settlement.js';
import { TEST_RATES } from './helpers/fakeChain.js';
import { CCD, closeFor, tabFixture } from './helpers/harness.js';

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
