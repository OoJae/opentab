/** The availability report: time-weighted, gaps unknown, outages per endpoint. */
import { describe, expect, it } from 'vitest';
import { duration, percent, REPORT_FORMAT, reportMarkdown, uptimeReport } from '../src/report.js';
import type { Sample } from '../src/samples.js';

const MIN = 60_000;
const T0 = Date.parse('2026-12-09T00:00:00.000Z');
const ROLES = ['app', 'meter'];

function round(at: number, down: Record<string, string> = {}, roles: readonly string[] = ROLES): Sample {
  return {
    v: 1,
    at: new Date(at).toISOString(),
    ms: 900,
    endpoints: roles.map((role) => ({ role, up: down[role] === undefined, ms: 400, retried: down[role] !== undefined, problems: down[role] === undefined ? [] : [down[role]] })),
  };
}

const everyMinute = (from: number, n: number, down: (i: number) => Record<string, string> = () => ({})): Sample[] => Array.from({ length: n }, (_, i) => round(from + i * MIN, down(i)));
const opts = (from: number, to: number, now = to) => ({ from, to, now, intervalMs: MIN, roles: ROLES, domain: 'useopentab.com' });

describe('uptimeReport', () => {
  it('counts an hour of rounds, all up, as fully up and fully covered', () => {
    const r = uptimeReport(everyMinute(T0, 60), opts(T0, T0 + 60 * MIN));
    expect(r.format).toBe(REPORT_FORMAT);
    expect(r.coverage).toBe(1);
    expect(r.allUp).toEqual({ knownMs: 60 * MIN, upMs: 60 * MIN, downMs: 0, availability: 1 });
    expect(r.endpoints.map((e) => [e.role, e.availability, e.outages.length, e.rounds])).toEqual([
      ['app', 1, 0, 60],
      ['meter', 1, 0, 60],
    ]);
    expect(r.gaps).toEqual([]);
    expect(r.window).toEqual({ from: '2026-12-09T00:00:00.000Z', to: '2026-12-09T01:00:00.000Z', ms: 60 * MIN });
  });

  it('weights a down endpoint by time and reports its consecutive rounds as one outage', () => {
    const r = uptimeReport(
      everyMinute(T0, 60, (i) => (i >= 10 && i < 13 ? { meter: '/healthz answered HTTP 502' } : {})),
      opts(T0, T0 + 60 * MIN),
    );
    const meter = r.endpoints.find((e) => e.role === 'meter')!;
    expect(meter.availability).toBeCloseTo(57 / 60, 12);
    expect(meter.downMs).toBe(3 * MIN);
    expect(meter.downRounds).toBe(3);
    expect(meter.outages).toEqual([{ from: '2026-12-09T00:10:00.000Z', to: '2026-12-09T00:13:00.000Z', ms: 3 * MIN, rounds: 3, problems: ['/healthz answered HTTP 502'] }]);
    expect(r.endpoints.find((e) => e.role === 'app')!.availability).toBe(1);
    expect(r.allUp.availability).toBeCloseTo(57 / 60, 12);
  });

  it('holds a round for at most two intervals, then counts the time as a gap (neither up nor down)', () => {
    // Rounds at 0..9 min, then none until 20 min, then 20..59.
    const samples = [...everyMinute(T0, 10), ...everyMinute(T0 + 20 * MIN, 40)];
    const r = uptimeReport(samples, opts(T0, T0 + 60 * MIN));
    expect(r.gaps).toEqual([{ from: '2026-12-09T00:11:00.000Z', to: '2026-12-09T00:20:00.000Z', ms: 9 * MIN }]);
    expect(r.coverage).toBeCloseTo(51 / 60, 12);
    expect(r.allUp.availability).toBe(1);
  });

  it('splits an outage at a gap', () => {
    const down = { app: 'unreachable' };
    const samples = [round(T0, down), round(T0 + MIN, down), round(T0 + 10 * MIN, down), round(T0 + 11 * MIN)];
    const app = uptimeReport(samples, opts(T0, T0 + 12 * MIN)).endpoints.find((e) => e.role === 'app')!;
    expect(app.outages.map((o) => [o.from, o.to, o.rounds])).toEqual([
      ['2026-12-09T00:00:00.000Z', '2026-12-09T00:03:00.000Z', 2],
      ['2026-12-09T00:10:00.000Z', '2026-12-09T00:11:00.000Z', 1],
    ]);
  });

  it('counts the round holding at the start of the window, and a gap before the first round', () => {
    // A round 30 s before the window holds until two intervals after it started (90 s into the
    // window); then nothing until 5 min.
    const samples = [round(T0 - 30_000), ...everyMinute(T0 + 5 * MIN, 5)];
    const r = uptimeReport(samples, opts(T0, T0 + 10 * MIN));
    expect(r.gaps).toEqual([{ from: '2026-12-09T00:01:30.000Z', to: '2026-12-09T00:05:00.000Z', ms: 3.5 * MIN }]);
    expect(r.allUp.knownMs).toBe(90_000 + 5 * MIN);
    const late = uptimeReport(everyMinute(T0 + 5 * MIN, 5), opts(T0, T0 + 10 * MIN));
    expect(late.gaps[0]).toEqual({ from: '2026-12-09T00:00:00.000Z', to: '2026-12-09T00:05:00.000Z', ms: 5 * MIN });
  });

  it('cuts the window at now, and reports an empty window as n/a', () => {
    const r = uptimeReport(everyMinute(T0, 10), opts(T0, T0 + 60 * MIN, T0 + 10 * MIN));
    expect(r.window.ms).toBe(10 * MIN);
    expect(r.coverage).toBe(1);
    const empty = uptimeReport([], opts(T0, T0 + 60 * MIN, T0));
    expect(empty.coverage).toBeNull();
    expect(empty.allUp.availability).toBeNull();
    expect(empty.latest).toBeNull();
  });

  it('leaves a role unknown in rounds that did not check it, without failing "all up"', () => {
    const samples = [round(T0, {}, ['app']), round(T0 + MIN, {}, ['app']), round(T0 + 2 * MIN)];
    const r = uptimeReport(samples, opts(T0, T0 + 3 * MIN));
    expect(r.allUp.availability).toBe(1);
    const meter = r.endpoints.find((e) => e.role === 'meter')!;
    expect([meter.knownMs, meter.rounds]).toEqual([MIN, 1]);
  });

  it('names the newest round before the end of the window', () => {
    const samples = everyMinute(T0, 10);
    expect(uptimeReport(samples, opts(T0, T0 + 5 * MIN)).latest?.at).toBe('2026-12-09T00:04:00.000Z');
  });
});

describe('formatting', () => {
  it('formats percentages and durations', () => {
    expect(percent(57 / 60)).toBe('95.000 %');
    expect(percent(null)).toBe('n/a');
    expect(duration(0)).toBe('0 s');
    expect(duration(90_000)).toBe('1 min 30 s');
    expect(duration(3 * 3_600_000 + 60_000)).toBe('3 h 1 min');
  });

  it('renders the report as Markdown with its outages and gaps', () => {
    const samples = [...everyMinute(T0, 5, (i) => (i === 2 ? { meter: 'A2A hello answered | 502' } : {})), ...everyMinute(T0 + 10 * MIN, 2)];
    const md = reportMarkdown(uptimeReport(samples, opts(T0, T0 + 12 * MIN)));
    expect(md).toContain('| `meter.useopentab.com` | 87.500 % | 1 min | 1 | 7 |');
    expect(md).toContain('| `meter` | 2026-12-09T00:02:00.000Z | 2026-12-09T00:03:00.000Z | 1 min | A2A hello answered \\| 502 |');
    expect(md).toContain('| 2026-12-09T00:06:00.000Z | 2026-12-09T00:10:00.000Z | 4 min |');
    expect(md).toContain('All endpoints up at once: **87.500 %**');
  });
});
