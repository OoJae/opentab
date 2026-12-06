import { describe, expect, it } from 'vitest';
import { SettlementGate, WalletBusyError } from '../src/money/settlement.js';

const tick = (ms = 5): Promise<void> => new Promise((r) => setTimeout(r, ms));

function deferred(): { readonly promise: Promise<void>; readonly resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe('SettlementGate', () => {
  it('lets evidence reads through unless a check runs while a tab is due', async () => {
    let due = false;
    const gate = new SettlementGate({ due: () => due });
    await gate.evidenceTurn();
    const check = deferred();
    const running = gate.check(() => check.promise);
    // A check with nothing due does not hold the run back.
    await gate.evidenceTurn();
    due = true;
    let through = false;
    const turn = gate.evidenceTurn().then(() => {
      through = true;
    });
    await tick();
    expect(through).toBe(false);
    check.resolve();
    await running;
    await turn;
    expect(through).toBe(true);
  });

  it('pauses an evidence read at most maxEvidencePauseMs', async () => {
    const gate = new SettlementGate({ due: () => true, maxEvidencePauseMs: 20 });
    const check = deferred();
    void gate.check(() => check.promise);
    const started = Date.now();
    await gate.evidenceTurn();
    expect(Date.now() - started).toBeGreaterThanOrEqual(15);
    check.resolve();
  });

  it('gives the anchor the wallet only when no check runs and no settlement is in flight, without holding checks back while it waits', async () => {
    const gate = new SettlementGate();
    const order: string[] = [];
    const check = deferred();
    const late = deferred();
    const first = gate.check(async () => {
      // A settlement that outlives its check (it passed its deadline).
      gate.track(late.promise);
      await check.promise;
      order.push('check 1 done');
    });
    const anchored = gate.walletExclusive(async () => {
      order.push('anchor');
    });
    await tick();
    check.resolve();
    await first;
    await tick();
    expect(order).toEqual(['check 1 done']);
    expect(gate.inFlight).toBe(1);
    // A check that starts while the anchor waits runs at once.
    await gate.check(async () => void order.push('check 2'));
    late.resolve();
    await anchored;
    expect(order).toEqual(['check 1 done', 'check 2', 'anchor']);
  });

  it('holds a check back while the anchor reads the nonce and sends', async () => {
    const gate = new SettlementGate();
    const order: string[] = [];
    const sending = deferred();
    const anchored = gate.walletExclusive(async () => {
      order.push('anchor start');
      await sending.promise;
      order.push('anchor sent');
    });
    await tick();
    const checked = gate.check(async () => void order.push('check'));
    await tick();
    expect(order).toEqual(['anchor start']);
    sending.resolve();
    await anchored;
    await checked;
    expect(order).toEqual(['anchor start', 'anchor sent', 'check']);
  });

  it('gives up on the wallet after maxWalletWaitMs while a settlement stays in flight', async () => {
    const gate = new SettlementGate({ maxWalletWaitMs: 20 });
    gate.track(new Promise(() => {}));
    await expect(gate.walletExclusive(async () => 'sent')).rejects.toBeInstanceOf(WalletBusyError);
    // New checks are not held back by the failed attempt.
    expect(await gate.check(async () => 'checked')).toBe('checked');
  });

  it('keeps the anchor and a run\'s own wallet transactions (openTab, exact payments) apart', async () => {
    const gate = new SettlementGate();
    const order: string[] = [];
    // A run's openTab in progress: the anchor waits for it.
    const opening = deferred();
    const opened = gate.walletUse(async () => {
      order.push('openTab start');
      await opening.promise;
      order.push('openTab sent');
    });
    const anchored = gate.walletExclusive(async () => void order.push('anchor'));
    await tick();
    expect(order).toEqual(['openTab start']);
    opening.resolve();
    await opened;
    await anchored;
    expect(order).toEqual(['openTab start', 'openTab sent', 'anchor']);

    // An exact payment that starts while the anchor sends waits for it.
    const sending = deferred();
    const second = gate.walletExclusive(async () => {
      order.push('anchor 2 start');
      await sending.promise;
      order.push('anchor 2 sent');
    });
    await tick();
    const paid = gate.walletUse(async () => void order.push('exact payment'));
    await tick();
    expect(order.at(-1)).toBe('anchor 2 start');
    sending.resolve();
    await second;
    await paid;
    expect(order.slice(-3)).toEqual(['anchor 2 start', 'anchor 2 sent', 'exact payment']);
    // A failed wallet transaction is passed on and stops counting.
    await expect(gate.walletUse(() => Promise.reject(new Error('refused')))).rejects.toThrow('refused');
    expect(await gate.walletExclusive(async () => 'sent')).toBe('sent');
  });

  it('keeps the last check for /healthz', () => {
    const gate = new SettlementGate();
    expect(gate.lastCheck).toBeNull();
    gate.record({ at: '2026-11-29T12:00:00.000Z', settled: 1, failed: 0, timedOut: 1 });
    expect(gate.lastCheck).toEqual({ at: '2026-11-29T12:00:00.000Z', settled: 1, failed: 0, timedOut: 1 });
  });
});
