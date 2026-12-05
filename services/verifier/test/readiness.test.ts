import { describe, expect, it } from 'vitest';
import { keydProbe, Readiness, type ReadinessProbes } from '../src/readiness.js';
import { ANCHOR } from './helpers.js';

const LOW = 200_000_000n;

function probes(overrides: Partial<ReadinessProbes> = {}): ReadinessProbes & { counts: Record<string, number> } {
  const counts = { cvs: 0, keyd: 0, anchorBalance: 0 };
  return {
    counts,
    cvs: async () => {
      counts.cvs += 1;
    },
    keyd: async () => {
      counts.keyd += 1;
    },
    anchorBalance: async () => {
      counts.anchorBalance += 1;
      return 500_000_000n;
    },
    ...overrides,
  };
}

function readiness(p: ReadinessProbes, clock = { now: 0 }, extra: { cacheMs?: number; timeoutMs?: number; balanceGraceMs?: number } = {}): Readiness {
  return new Readiness(p, { anchorAccount: ANCHOR, lowFloatMicroCcd: LOW, now: () => clock.now, ...extra });
}

const fail = async (): Promise<never> => {
  throw new Error('down');
};

describe('Readiness', () => {
  it('is ok when the verification service and keyd answer and ANCHOR holds its float', async () => {
    const r = await readiness(probes()).check();
    expect(r).toEqual({
      status: 'ok',
      alarms: [],
      cvs: 'ok',
      keyd: 'ok',
      anchor: { address: ANCHOR, balanceMicroCcd: '500000000', balanceReadAt: new Date(0).toISOString(), lowFloatMicroCcd: '200000000', lowFloat: false },
      checkedAt: new Date(0).toISOString(),
    });
  });

  it('names each failed check and is degraded', async () => {
    const r = await readiness(probes({ cvs: fail, keyd: fail, anchorBalance: async () => LOW - 1n })).check();
    expect(r.status).toBe('degraded');
    expect(r.alarms).toEqual(['cvs_unreachable', 'keyd_unavailable', 'anchor_low_float']);
    expect([r.cvs, r.keyd, r.anchor.lowFloat]).toEqual(['unreachable', 'unavailable', true]);
    const unknown = await readiness(probes({ anchorBalance: fail })).check();
    expect(unknown.alarms).toEqual(['anchor_balance_unknown']);
    expect(unknown.anchor).toMatchObject({ balanceMicroCcd: null, balanceReadAt: null, lowFloat: null });
    // Exactly the threshold is enough.
    expect((await readiness(probes({ anchorBalance: async () => LOW })).check()).status).toBe('ok');
  });

  it('reports keyd as not used when seed files sign', async () => {
    const r = await readiness(probes({ keyd: null })).check();
    expect([r.status, r.keyd]).toEqual(['ok', 'not_used']);
  });

  it('counts a probe that does not answer in time as failed', async () => {
    const hang = (): Promise<never> => new Promise(() => {});
    const r = await readiness(probes({ cvs: hang, anchorBalance: hang }), { now: 0 }, { timeoutMs: 20 }).check();
    expect(r.alarms).toEqual(['cvs_unreachable', 'anchor_balance_unknown']);
  });

  it('reuses the last balance read for a failed read within the grace period, then alarms', async () => {
    const clock = { now: 0 };
    let balance: bigint | null = LOW - 1n;
    const r = readiness(
      probes({
        anchorBalance: async () => {
          if (balance === null) throw new Error('HTTP 429');
          return balance;
        },
      }),
      clock,
      { cacheMs: 0 },
    );
    expect((await r.check()).alarms).toEqual(['anchor_low_float']);
    balance = 500_000_000n;
    clock.now = 60_000;
    expect((await r.check()).status).toBe('ok');
    // One node 429 does not make /healthz degraded: the read at 60 s stands in for it.
    balance = null;
    clock.now = 360_000;
    const reused = await r.check();
    expect([reused.status, reused.alarms]).toEqual(['ok', []]);
    expect(reused.anchor).toMatchObject({ balanceMicroCcd: '500000000', balanceReadAt: new Date(60_000).toISOString(), lowFloat: false });
    // No read for longer than the grace period (5 min by default) is an alarm.
    clock.now = 360_001;
    const unknown = await r.check();
    expect(unknown.alarms).toEqual(['anchor_balance_unknown']);
    expect(unknown.anchor).toMatchObject({ balanceMicroCcd: null, balanceReadAt: null, lowFloat: null });
    // A read that succeeds again clears it.
    balance = 400_000_000n;
    clock.now = 400_000;
    expect((await r.check()).status).toBe('ok');
  });

  it('keeps a low float alarmed while it reuses a low balance, and alarms at once with no read at all', async () => {
    const clock = { now: 0 };
    let fails = false;
    const r = readiness(
      probes({
        anchorBalance: async () => {
          if (fails) throw new Error('down');
          return LOW - 1n;
        },
      }),
      clock,
      { cacheMs: 0, balanceGraceMs: 1_000 },
    );
    await r.check();
    fails = true;
    clock.now = 1_000;
    expect((await r.check()).alarms).toEqual(['anchor_low_float']);
    expect((await readiness(probes({ anchorBalance: fail })).check()).alarms).toEqual(['anchor_balance_unknown']);
  });

  it('alarms when the daily anchor budget is used up', async () => {
    let left = 1;
    const r = readiness(probes({ anchorsLeftToday: () => left }), { now: 0 }, { cacheMs: 0 });
    expect((await r.check()).status).toBe('ok');
    left = 0;
    const out = await r.check();
    expect([out.status, out.alarms]).toEqual(['degraded', ['anchor_budget_exhausted']]);
  });

  it('reuses a result for cacheMs and shares one run between concurrent checks', async () => {
    const p = probes();
    const clock = { now: 0 };
    const r = readiness(p, clock, { cacheMs: 30_000 });
    await Promise.all([r.check(), r.check(), r.check()]);
    expect(p.counts).toEqual({ cvs: 1, keyd: 1, anchorBalance: 1 });
    clock.now = 29_999;
    await r.check();
    expect(p.counts.cvs).toBe(1);
    clock.now = 30_000;
    const again = await r.check();
    expect(p.counts.cvs).toBe(2);
    expect(again.checkedAt).toBe(new Date(30_000).toISOString());
  });
});

describe('keydProbe', () => {
  const status = (failure: string | null, names: string[]) => ({ status: async () => ({ failure, keys: names.map((name) => ({ name })) }) });

  it('passes while keyd signs and holds the attestor key', async () => {
    await expect(keydProbe(status(null, ['attestor', 'ci-attestor']), 'attestor')()).resolves.toBeUndefined();
  });

  it('fails when keyd stopped signing, lacks the key or does not answer', async () => {
    await expect(keydProbe(status('audit log write failed', ['attestor']), 'attestor')()).rejects.toThrow(/stopped/);
    await expect(keydProbe(status(null, ['other']), 'attestor')()).rejects.toThrow(/attestor key/);
    await expect(keydProbe({ status: fail }, 'attestor')()).rejects.toThrow('down');
  });
});
