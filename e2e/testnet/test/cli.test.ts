import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { goldenPathMain, type GoldenPathDeps, LEGS, parseGoldenPathArgs, type RunOptions } from '../src/cli.js';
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
  const renew = (opts: RunOptions): string => (opts.renewLine === true ? ' (renew line)' : '');
  return {
    calls,
    errors,
    env: {},
    stderr: (text) => errors.push(text),
    run: async (_env, legs, opts) => {
      runs++;
      calls.push(`${legs.length === 0 ? 'run' : `run ${legs.join(',')}`}${renew(opts)}`);
      if (runs === o.failRun) throw new ExpectationError('tab A', 'an expectation did not hold');
      return { runId: `run-${runs}`, bundleFile: `e2e/runs/run-${runs}.json`, summaryFile: `e2e/runs/run-${runs}.md` };
    },
    dryRun: async (_env, legs, opts) => {
      calls.push(`${legs.length === 0 ? 'dry run' : `dry run ${legs.join(',')}`}${renew(opts)}`);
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

  it('runs no optional leg by default; --legs and --extended select them, in a fixed order', async () => {
    expect(parseGoldenPathArgs(['--execute'])).toEqual({ runs: 1, execute: true, legs: [], renewLine: false });
    expect(parseGoldenPathArgs(['--extended'])?.legs).toEqual(['rejected-open-line', 'cap-step', 'drp']);
    expect(parseGoldenPathArgs(['--legs', 'drp,cap-step'])?.legs).toEqual(['cap-step', 'drp']);
    expect(parseGoldenPathArgs(['--legs', 'drp,drp'])?.legs).toEqual(['drp']);
    expect(parseGoldenPathArgs(['--legs', 'cap-step', '--extended'])?.legs).toEqual([...LEGS]);
    const d = deps();
    expect(await goldenPathMain(['--execute', '--legs', 'rejected-open-line'], d)).toBe(0);
    expect(await goldenPathMain(['--extended'], d)).toBe(0);
    expect(d.calls).toEqual(['run rejected-open-line', 'dry run rejected-open-line,cap-step,drp']);
  });

  it('renews the CI line only when asked, and only in the first of several runs', async () => {
    expect(parseGoldenPathArgs([])?.renewLine).toBe(false);
    expect(parseGoldenPathArgs(['--renew-line'])?.renewLine).toBe(true);
    const d = deps();
    expect(await goldenPathMain(['--renew-line'], d)).toBe(0);
    expect(await goldenPathMain(['--execute', '--renew-line', '--runs', '3'], d)).toBe(0);
    expect(await goldenPathMain(['--execute', '--runs', '2'], d)).toBe(0);
    expect(d.calls).toEqual(['dry run (renew line)', 'run (renew line)', 'run', 'run', 'run', 'run']);
    expect(logged.some((l) => l.includes('"renewLine":true'))).toBe(true);
  });

  it('refuses unknown flags, legs and bad run counts, and starts nothing', async () => {
    for (const argv of [['--exec'], ['--runs', '0'], ['--runs', '6'], ['--runs', 'x'], ['extra'], ['--legs', 'nope'], ['--legs', ''], ['--legs', 'drp,'], ['--legs'], ['--renew-line=yes'], ['--renew']]) {
      const d = deps();
      expect(await goldenPathMain(argv, d), argv.join(' ')).toBe(2);
      expect(d.calls).toEqual([]);
    }
  });
});
