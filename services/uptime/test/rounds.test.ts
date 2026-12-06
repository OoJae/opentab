/**
 * The compact day digests the HTTP API reports from (rounds.ts): a report made from them is exactly
 * the report made from the parsed rounds, and a day file is read again only when it changed.
 */
import { appendFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type ReportOptions, reportEnd, reportOfRounds, uptimeReport } from '../src/report.js';
import { digestDay, RoundsReader } from '../src/rounds.js';
import { type Sample, SampleStore } from '../src/samples.js';

const MIN = 60_000;
const DAY = 86_400_000;
const T0 = Date.parse('2026-12-09T00:00:00.000Z');
const ROLES = ['app', 'index', 'meter'];

function round(at: number, down: Record<string, string> = {}, roles: readonly string[] = ['app', 'index'], ms = 400): Sample {
  return {
    v: 1,
    at: new Date(at).toISOString(),
    ms: 900 + (at / MIN) % 7,
    endpoints: roles.map((role) => ({ role, up: down[role] === undefined, ms, retried: down[role] !== undefined, problems: down[role] === undefined ? [] : [down[role]] })),
  };
}

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'uptime-rounds-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** Two days of rounds: outages across midnight, a gap, Meter checked from noon on, rounds written out of order, a torn line. */
async function twoDays(store: SampleStore): Promise<void> {
  const start = T0 - DAY;
  const rounds: Sample[] = [];
  for (let i = 0; i < 2 * 1440; i += 7) {
    const at = start + i * MIN;
    if (i > 300 && i < 360) continue; // a gap
    const down: Record<string, string> = {};
    if (i % 140 < 21) down.index = i % 2 === 0 ? '/healthz answered HTTP 503' : 'unreachable';
    if (i >= 1430 && i < 1450) down.app = '/healthz answered HTTP 502';
    rounds.push(round(at, down, i >= 1440 + 720 ? ROLES : ['app', 'index'], 100 + (i % 50)));
  }
  // Out of order within a day: each pair swapped.
  for (let i = 0; i + 1 < rounds.length; i += 2) [rounds[i], rounds[i + 1]] = [rounds[i + 1]!, rounds[i]!];
  for (const r of rounds) await store.append(r);
  await appendFile(store.file('2026-12-08')!, '{"v":1,"at":"2026-12-08T23:5');
  await appendFile(store.file('2026-12-08')!, '\n');
}

async function fromDigests(reader: RoundsReader, o: ReportOptions) {
  const { rounds, malformed, sample } = await reader.read(o.from - 2 * o.intervalMs, o.to);
  const end = reportEnd(o);
  let last = rounds.length - 1;
  while (last >= 0 && rounds.atMs(last) >= end) last--;
  return reportOfRounds(rounds, last < 0 ? null : await sample(last), { ...o, malformedLines: malformed });
}

async function fromSamples(store: SampleStore, o: ReportOptions) {
  const { samples, malformed } = await store.read(o.from - 2 * o.intervalMs, o.to);
  return uptimeReport(samples, { ...o, malformedLines: malformed });
}

describe('RoundsReader', () => {
  it('gives exactly the report the parsed rounds give, for any window', async () => {
    const store = new SampleStore(dir);
    await twoDays(store);
    const reader = new RoundsReader(store);
    const now = T0 + DAY - 3 * MIN;
    const windows: [number, number][] = [
      [T0 - DAY, T0 + DAY],
      [T0 - DAY - 5 * MIN, T0],
      [T0 - 37 * MIN + 1, T0 + 51 * MIN - 1],
      [T0 - DAY + 299 * MIN, T0 - DAY + 400 * MIN],
      [T0 + 700 * MIN, T0 + 800 * MIN],
      [T0 + DAY - 10 * MIN, T0 + DAY + 10 * MIN],
      [T0 + 2 * DAY, T0 + 3 * DAY],
    ];
    for (const [from, to] of windows) {
      const o: ReportOptions = { from, to, now, intervalMs: 7 * MIN, roles: ROLES, domain: 'useopentab.com' };
      const expected = await fromSamples(store, o);
      expect(await fromDigests(reader, o), `${new Date(from).toISOString()} to ${new Date(to).toISOString()}`).toEqual(expected);
    }
    // The torn line is counted, the stored round given back as it was written.
    const whole = await fromDigests(reader, { from: T0 - DAY, to: T0 + DAY, now, intervalMs: 7 * MIN, roles: ROLES, domain: 'x' });
    expect(whole.malformedLines).toBe(1);
    expect(whole.latest?.endpoints.map((e) => e.role)).toEqual(ROLES);
    expect(whole.endpoints.find((e) => e.role === 'meter')?.rounds).toBeGreaterThan(0);
  });

  it('reads a day file again only when it changed, and keeps at most the digests it is given', async () => {
    const store = new SampleStore(dir);
    for (let d = 0; d < 3; d++) await store.append(round(T0 + d * DAY));
    const read: string[] = [];
    const counted = Object.assign(Object.create(store) as SampleStore, { readDay: async (day: string) => (read.push(day), store.readDay(day)) });
    const reader = new RoundsReader(counted, 2);
    await reader.read(T0, T0 + 2 * DAY);
    await reader.read(T0 + 1, T0 + 2 * DAY - 1);
    expect(read).toEqual(['2026-12-09', '2026-12-10']);
    await store.append(round(T0 + DAY + MIN));
    expect((await reader.read(T0, T0 + 2 * DAY)).rounds.length).toBe(3);
    expect(read).toEqual(['2026-12-09', '2026-12-10', '2026-12-10']);
    // A third day pushes out the least recently used one.
    await reader.read(T0 + DAY, T0 + 3 * DAY);
    await reader.read(T0, T0 + DAY);
    expect(read.slice(3)).toEqual(['2026-12-11', '2026-12-09']);
    // A day with no file is no rounds, and nothing is read for it.
    expect((await reader.read(T0 + 5 * DAY, T0 + 6 * DAY)).rounds.length).toBe(0);
    expect(read).toHaveLength(5);
  });

  it('keeps a round in about twenty bytes, and one copy of a problem text however many rounds repeat it', () => {
    const lines = Array.from({ length: 1440 }, (_, i) => JSON.stringify(round(T0 + i * MIN, i < 720 ? { index: 'unreachable' } : {}, ROLES)));
    const bytes = Buffer.from(`${lines.join('\n')}\n`);
    const d = digestDay('2026-12-09', bytes, { size: bytes.length, mtimeMs: 0 });
    expect(d.at.length).toBe(1440);
    expect(d.at.byteLength + d.state.byteLength + d.offset.byteLength + d.length.byteLength).toBeLessThan(1440 * 24);
    const texts = new Set([...d.problems.values()].flatMap((p) => p));
    expect([...texts]).toEqual(['unreachable']);
    // Every line's position gives it back.
    expect(bytes.toString('utf8', d.offset[100]!, d.offset[100]! + d.length[100]!)).toBe(lines[100]);
  });
});
