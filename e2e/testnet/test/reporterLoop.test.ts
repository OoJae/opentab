import { afterEach, describe, expect, it, vi } from 'vitest';
import { reporterLoop } from '../src/reporterLoop.js';

/** A tick whose passes end when the test says so. */
function controlledTick() {
  const ends: (() => void)[] = [];
  let calls = 0;
  const tick = (): Promise<void> => {
    calls++;
    return new Promise<void>((resolve) => ends.push(resolve));
  };
  return { tick, calls: () => calls, endPass: () => ends.shift()?.() };
}

describe("seller 1's reporter loop in the golden path (OPS-12)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('quiet() starts no pass of its own: with none in flight it sends nothing', async () => {
    vi.useFakeTimers();
    const t = controlledTick();
    const loop = reporterLoop(t.tick, 5_000, () => {});
    loop.start();
    await vi.advanceTimersByTimeAsync(4_999);
    expect(t.calls()).toBe(0);
    // `finally` quiets the reporter before it reads tab D: no pass runs, so none may start now
    // (the gate's tick() would have started one, and it could report a tab the run never reported).
    await loop.quiet();
    expect(t.calls()).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(t.calls()).toBe(0);
  });

  it('quiet() waits for the pass in flight, and no pass follows it', async () => {
    vi.useFakeTimers();
    const t = controlledTick();
    const loop = reporterLoop(t.tick, 5_000, () => {});
    loop.start();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(t.calls()).toBe(1);
    let quiet = false;
    const q = loop.quiet().then(() => {
      quiet = true;
    });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(quiet).toBe(false);
    t.endPass();
    await q;
    expect(quiet).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(t.calls()).toBe(1);
  });

  it('runs one pass at a time, and reports a failed pass without stopping', async () => {
    vi.useFakeTimers();
    const errors: unknown[] = [];
    let calls = 0;
    let end: (() => void) | undefined;
    const tick = (): Promise<void> => {
      calls++;
      if (calls === 1) return Promise.reject(new Error('node down'));
      return new Promise<void>((resolve) => {
        end = resolve;
      });
    };
    const loop = reporterLoop(tick, 1_000, (e) => errors.push(e));
    loop.start();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(errors.map((e) => (e as Error).message)).toEqual(['node down']);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(calls).toBe(2);
    // The second pass is still running: the timer skips its next ticks.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(calls).toBe(2);
    end?.();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(calls).toBe(3);
    end?.();
    await loop.quiet();
  });

  it('a tick that throws at once still ends its pass', async () => {
    vi.useFakeTimers();
    const errors: unknown[] = [];
    let calls = 0;
    const loop = reporterLoop(
      () => {
        calls++;
        throw new Error('sync');
      },
      1_000,
      (e) => errors.push(e),
    );
    loop.start();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(calls).toBe(3);
    expect(errors).toHaveLength(3);
    await loop.quiet();
  });
});
