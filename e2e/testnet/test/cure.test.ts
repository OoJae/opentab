import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cureEarlierDefault, cureLeftDefaults, type LeftDefault, resolveDefaultRemedy } from '../src/cure.js';
import { ExpectationError, setLogSink, step } from '../src/expect.js';

beforeAll(() => setLogSink(() => {}));
afterAll(() => setLogSink((line) => process.stdout.write(`${line}\n`)));

/** A left default whose status and settlements follow the scripts given. */
function tab(o: { status: (string | null | Error)[]; settle: ('ok' | 'null' | Error)[] }): LeftDefault & { readonly settles: () => number } {
  let reads = 0;
  let settles = 0;
  return {
    name: 'tab D',
    tabId: 42n,
    status: async () => {
      const s = o.status[Math.min(reads++, o.status.length - 1)] ?? null;
      if (s instanceof Error) throw s;
      return s;
    },
    settle: async () => {
      const s = o.settle[Math.min(settles++, o.settle.length - 1)];
      if (s instanceof Error) throw s;
      return s === 'ok' ? { txHash: 'ab'.repeat(32), amount: 8_000n } : null;
    },
    settles: () => settles,
  };
}

const deps = () => {
  const lines: { msg: string; fields: Record<string, unknown> }[] = [];
  const waits: number[] = [];
  return { lines, waits, log: (msg: string, fields: Record<string, unknown>) => lines.push({ msg, fields }), sleep: async (ms: number) => void waits.push(ms), retryMs: 1_000 };
};

describe('the cure of a default the run left behind', () => {
  it('cures a Defaulted tab, retrying a failed settlement', async () => {
    const t = tab({ status: ['Defaulted'], settle: [new Error('UNAVAILABLE: node busy'), 'ok'] });
    const d = deps();
    const [out] = await cureLeftDefaults([t], d);
    expect(out).toEqual({ name: 'tab D', tabId: 42n, outcome: 'cured', attempts: 2, txHash: 'ab'.repeat(32) });
    expect(d.waits).toEqual([1_000]);
    expect(d.lines.map((l) => l.msg)).toContain('left default cured');
  });

  it('leaves a tab that is not Defaulted alone', async () => {
    const t = tab({ status: ['Active'], settle: ['ok'] });
    expect(await cureLeftDefaults([t], deps())).toEqual([{ name: 'tab D', tabId: 42n, outcome: 'not-defaulted', attempts: 0 }]);
    expect(t.settles()).toBe(0);
  });

  it('tries the cure when the status cannot be read, and finds nothing due on a tab that was not reported', async () => {
    const cured = tab({ status: [new Error('UNAVAILABLE')], settle: ['ok'] });
    expect((await cureLeftDefaults([cured], deps()))[0]?.outcome).toBe('cured');
    // Nothing to settle after an unread status: a second read decides.
    const clean = tab({ status: [null, 'Active'], settle: ['null'] });
    expect((await cureLeftDefaults([clean], deps()))[0]).toMatchObject({ outcome: 'not-defaulted', attempts: 1 });
  });

  it('does not call a tab "not defaulted" without reading so: unread twice, or Defaulted with its receipts gone, it failed', async () => {
    for (const second of [null, new Error('UNAVAILABLE'), 'Defaulted']) {
      const d = deps();
      const t = tab({ status: [new Error('Deadline exceeded'), second], settle: ['null'] });
      const [out] = await cureLeftDefaults([t], d);
      expect(out).toMatchObject({ outcome: 'failed', attempts: 1, error: 'nothing to settle on the tab', remedy: resolveDefaultRemedy(42n) });
      expect(d.lines.at(-1)?.msg).toBe('left default NOT cured');
    }
  });

  it('gives up after its attempts without throwing, and names the remedy', async () => {
    const t = tab({ status: ['Defaulted'], settle: [new Error('facilitator unreachable')] });
    const d = deps();
    const [out] = await cureLeftDefaults([t], { ...d, attempts: 3 });
    expect(out).toMatchObject({ outcome: 'failed', attempts: 3, error: 'facilitator unreachable' });
    expect(out?.remedy).toBe(resolveDefaultRemedy(42n));
    expect(d.waits).toEqual([1_000, 2_000]);
    expect(d.lines.at(-1)?.msg).toBe('left default NOT cured');
    // A Defaulted tab with nothing to settle cannot be cured here either.
    expect((await cureLeftDefaults([tab({ status: ['Defaulted'], settle: ['null'] })], deps()))[0]).toMatchObject({ outcome: 'failed', attempts: 1, error: 'nothing to settle on the tab' });
  });

  it('fails the cleanup step with the remedy when an earlier default has nothing to settle here', async () => {
    // The nightly since 29 Nov 2026: a CI run's tab D was left Defaulted, and the next runner holds none of its receipts.
    step('cleanup of earlier tabs');
    const nothing = cureEarlierDefault(50n, async () => null);
    await expect(nothing).rejects.toBeInstanceOf(ExpectationError);
    await expect(nothing).rejects.toThrow(`[cleanup of earlier tabs] nothing to settle on Defaulted tab 50 from this machine's state. ${resolveDefaultRemedy(50n)}`);
    await expect(cureEarlierDefault(50n, () => Promise.reject(new Error('keyd: unknown tab')))).rejects.toThrow(
      `[cleanup of earlier tabs] tab 50 from an earlier run is Defaulted and could not be cured here (keyd: unknown tab). ${resolveDefaultRemedy(50n)}`,
    );
    expect(await cureEarlierDefault(50n, async () => ({ txHash: 'ab'.repeat(32), amount: 4_000n }))).toEqual({ txHash: 'ab'.repeat(32), amount: 4_000n });
  });

  it('names the restored golden-path-state artifact, then the review tool’s resolve-default for the tab', () => {
    const r = resolveDefaultRemedy(117n);
    expect(r).toContain('pnpm exec tsx scripts/ops/review.ts resolve-default --tab 117 --decision <record>');
    expect(r).toContain('docs/runbooks/review.md');
    expect(r).toContain('a CI run cannot');
    // A nightly's state is kept as the workflow's artifact (nightly-testnet.yml) for a local run to restore.
    expect(r).toContain('golden-path-state artifact (kept 7 days) restored as GP_STATE_DIR (e2e/testnet/README.md)');
    expect(r.indexOf('golden-path-state')).toBeLessThan(r.indexOf('resolve-default'));
  });
});
