import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseScoutBurstArgs, recoveryCommand, resumeCloseProblem, settleWithRetry } from '../src/scoutBurst.js';

const O = { home: '/home/op', root: '/repo' };

describe('scout-burst.ts arguments', () => {
  it('keeps the burst defaults', () => {
    expect(parseScoutBurstArgs([], O)).toEqual({
      execute: false,
      freeTab: null,
      settle: null,
      stateDir: null,
      calls: 400,
      lanes: 16,
      limit: 3_000_000n,
      cycleMs: 3_600_000n,
      keyDir: '/home/op/.opentab/keyd',
      walletKeyFile: '/home/op/opentab-keys/W_scout.export',
      meterWalletKeyFile: '/home/op/opentab-keys/W_meter.export',
      freeWalletKeyFile: '/home/op/opentab-keys/W_notary.export',
      outDir: path.resolve('/repo/scripts/evidence'),
    });
    expect(parseScoutBurstArgs(['--execute', '--free-tab', '35', '--calls', '10'], O)).toMatchObject({ execute: true, freeTab: 35n, calls: 10 });
  });

  it('takes --settle <tabId> with the stopped run’s --state-dir, and nothing else that would open a tab', () => {
    expect(parseScoutBurstArgs(['--execute', '--settle', '46', '--state-dir', '/home/op/.opentab/scout-burst/20261128T183000Z'], O)).toMatchObject({
      execute: true,
      settle: 46n,
      stateDir: '/home/op/.opentab/scout-burst/20261128T183000Z',
    });
    expect(() => parseScoutBurstArgs(['--settle', '46'], O)).toThrow(/--settle needs --state-dir/);
    expect(() => parseScoutBurstArgs(['--state-dir', '/x'], O)).toThrow(/--state-dir goes with --settle only/);
    expect(() => parseScoutBurstArgs(['--settle', '46', '--state-dir', '/x', '--free-tab', '35'], O)).toThrow(/do not go together/);
    for (const bad of [['--settle', 'x', '--state-dir', '/x'], ['--settle', '-1', '--state-dir', '/x'], ['--settle', '1e3', '--state-dir', '/x'], ['--lanes', '17'], ['--nope'], ['extra']]) {
      expect(() => parseScoutBurstArgs(bad, O), bad.join(' ')).toThrow();
    }
  });
});

describe('the burst tab’s settlement', () => {
  const quiet = () => ({ lines: [] as string[], log(msg: string) {
    this.lines.push(msg);
  } });

  it('is made again after a failure, with growing waits', async () => {
    const waits: number[] = [];
    const l = quiet();
    let n = 0;
    const out = await settleWithRetry(
      async () => {
        n++;
        if (n < 3) throw new Error('UNAVAILABLE: 429');
        return { txHash: 'ab'.repeat(32) };
      },
      { tabId: 46n, stateDir: '/s', log: (m) => l.log(m), sleep: async (ms) => void waits.push(ms), retryMs: 100 },
    );
    expect(out).toEqual({ txHash: 'ab'.repeat(32) });
    expect(n).toBe(3);
    expect(waits).toEqual([100, 200]);
    expect(l.lines).toEqual(['settle failed', 'settle failed']);
  });

  it('--settle closes the tab only when its receipted calls are paid, never from a state that holds none of them', () => {
    const o = { tabId: 46n, stateDir: '/home/op/.opentab/scout-burst/20261128T183000Z' };
    expect(resumeCloseProblem({ ...o, settled: true, receiptedTotal: 1_600_000n })).toBeNull();
    // Settled before the run stopped: nothing left, and keyd's lanes show what was receipted.
    expect(resumeCloseProblem({ ...o, settled: false, receiptedTotal: 1_600_000n })).toBeNull();
    expect(resumeCloseProblem({ ...o, settled: false, receiptedTotal: 0n })).toBe(
      `nothing to settle on tab 46, and the keyd state in ${o.stateDir} holds no receipted call of it: is --state-dir the stopped run's? The tab is left open`,
    );
  });

  it('gives up with the --settle command that resumes it from the kept lanes', async () => {
    const stateDir = "/home/op/.opentab/scout-burst/20261128T183000Z";
    const settle = (): Promise<never> => Promise.reject(new Error('facilitator unreachable'));
    await expect(settleWithRetry(settle, { tabId: 46n, stateDir, log: () => {}, sleep: async () => {}, attempts: 2 })).rejects.toThrow(
      `settleTab of tab 46 failed 2 times (last: facilitator unreachable). Its lanes are kept in ${stateDir}; settle it before Meter's gate reports it: ${recoveryCommand(46n, stateDir)}`,
    );
    expect(recoveryCommand(46n, stateDir)).toBe(`pnpm exec tsx e2e/testnet/scout-burst.ts --execute --settle 46 --state-dir '${stateDir}'`);
    expect(recoveryCommand(1n, "/a b/it's")).toBe(`pnpm exec tsx e2e/testnet/scout-burst.ts --execute --settle 1 --state-dir '/a b/it'\\''s'`);
  });
});
