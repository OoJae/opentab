import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { goldenPathMain, type GoldenPathDeps } from '../src/cli.js';
import { ExpectationError, setLogSink } from '../src/expect.js';

let logged: string[] = [];
beforeEach(() => {
  logged = [];
  setLogSink((line) => logged.push(line));
});
afterEach(() => setLogSink((line) => process.stdout.write(`${line}\n`)));

/** Deps that record which mode ran; `failRun` makes the n-th run (1-based) fail. */
function deps(o: { readonly ready?: boolean; readonly failRun?: number } = {}): GoldenPathDeps & { readonly calls: string[]; readonly errors: string[] } {
  const calls: string[] = [];
  const errors: string[] = [];
  let runs = 0;
  return {
    calls,
    errors,
    env: {},
    stderr: (text) => errors.push(text),
    run: async () => {
      runs++;
      calls.push('run');
      if (runs === o.failRun) throw new ExpectationError('tab A', 'an expectation did not hold');
      return { runId: `run-${runs}`, bundleFile: `e2e/runs/run-${runs}.json`, summaryFile: `e2e/runs/run-${runs}.md` };
    },
    dryRun: async () => {
      calls.push('dry run');
      return { ready: o.ready ?? true, notes: o.ready === false ? ['ci-seller-1: not set up yet'] : [] };
    },
  };
}

describe('golden-path.ts', () => {
  it('is a dry run unless --execute is given: by default nothing that sends a transaction starts', async () => {
    const d = deps();
    expect(await goldenPathMain([], d)).toBe(0);
    expect(await goldenPathMain(['--runs', '2'], d)).toBe(0);
    expect(d.calls).toEqual(['dry run', 'dry run']);
    expect(logged.some((l) => l.includes('dry run') && l.includes('--execute'))).toBe(true);
  });

  it('fails the dry run when a run could not go ahead', async () => {
    const d = deps({ ready: false });
    expect(await goldenPathMain([], d)).toBe(1);
    expect(d.calls).toEqual(['dry run']);
  });

  it('runs the golden path (and sends) only with --execute, as many times as asked', async () => {
    const d = deps();
    expect(await goldenPathMain(['--execute', '--runs', '2'], d)).toBe(0);
    expect(d.calls).toEqual(['run', 'run']);
  });

  it('stops at the first failed run and exits 1', async () => {
    const d = deps({ failRun: 1 });
    expect(await goldenPathMain(['--execute', '--runs', '3'], d)).toBe(1);
    expect(d.calls).toEqual(['run']);
    expect(d.errors.join('')).toMatch(/\[tab A\] an expectation did not hold/);
  });

  it('refuses unknown flags and bad run counts, and starts nothing', async () => {
    for (const argv of [['--exec'], ['--runs', '0'], ['--runs', '6'], ['--runs', 'x'], ['extra']]) {
      const d = deps();
      expect(await goldenPathMain(argv, d), argv.join(' ')).toBe(2);
      expect(d.calls).toEqual([]);
    }
  });
});
