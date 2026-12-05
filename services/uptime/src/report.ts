/**
 * Availability over a window, from stored probe rounds, time-weighted: a round's state holds from
 * the moment it started until the next round started, but never longer than two intervals (a
 * round that came late, or not at all, leaves the time after that unknown, not up). For each
 * endpoint, and for "all endpoints up at once":
 *
 * - availability = time up / time known (null when nothing is known);
 * - coverage = time known / the window (up to now): how much of the window the monitor saw.
 *
 * Unknown time is reported as gaps and never counted as up or down. A down endpoint's consecutive
 * rounds form one outage; a gap ends it.
 */
import type { Sample } from './samples.js';

export const REPORT_FORMAT = 'opentab-uptime-report/v1';

export interface Interval {
  readonly from: string;
  readonly to: string;
  readonly ms: number;
}

export interface Outage extends Interval {
  readonly rounds: number;
  /** The distinct problems the rounds reported (at most 5). */
  readonly problems: readonly string[];
}

export interface Tally {
  readonly knownMs: number;
  readonly upMs: number;
  readonly downMs: number;
  /** upMs / knownMs, or null when nothing is known. */
  readonly availability: number | null;
}

export interface EndpointReport extends Tally {
  readonly role: string;
  readonly rounds: number;
  readonly downRounds: number;
  readonly outages: readonly Outage[];
}

export interface UptimeReport {
  readonly format: typeof REPORT_FORMAT;
  readonly generatedAt: string;
  readonly domain: string;
  /** `to` is the requested end, cut at `generatedAt`. */
  readonly window: Interval;
  readonly intervalMs: number;
  /** The longest a round's state is held. */
  readonly holdMs: number;
  readonly rounds: number;
  readonly malformedLines: number;
  /** Time known / window, or null for an empty window. */
  readonly coverage: number | null;
  /** Every endpoint a round checked up at once. */
  readonly allUp: Tally;
  readonly endpoints: readonly EndpointReport[];
  /** Unknown time: no round held. */
  readonly gaps: readonly Interval[];
  readonly latest: Sample | null;
}

export interface ReportOptions {
  readonly from: number;
  readonly to: number;
  readonly now: number;
  readonly intervalMs: number;
  /** The roles to report, in order. */
  readonly roles: readonly string[];
  readonly domain: string;
  readonly malformedLines?: number;
}

const iso = (ms: number): string => new Date(ms).toISOString();
const interval = (from: number, to: number): Interval => ({ from: iso(from), to: iso(to), ms: to - from });
const ratio = (part: number, whole: number): number | null => (whole > 0 ? part / whole : null);

interface Running {
  from: number;
  to: number;
  rounds: number;
  readonly problems: Set<string>;
}

class EndpointTally {
  knownMs = 0;
  upMs = 0;
  rounds = 0;
  downRounds = 0;
  readonly outages: Outage[] = [];
  #open: Running | null = null;

  add(from: number, to: number, up: boolean, problems: readonly string[]): void {
    this.knownMs += to - from;
    this.rounds++;
    if (up) {
      this.upMs += to - from;
      this.close();
      return;
    }
    this.downRounds++;
    if (this.#open !== null && this.#open.to !== from) this.close();
    this.#open ??= { from, to, rounds: 0, problems: new Set() };
    this.#open.to = to;
    this.#open.rounds++;
    for (const p of problems) if (this.#open.problems.size < 5) this.#open.problems.add(p);
  }

  /** Time this endpoint was not known (missing from a round) ends an open outage. */
  unknown(): void {
    this.close();
  }

  close(): void {
    if (this.#open === null) return;
    const o = this.#open;
    this.outages.push({ ...interval(o.from, o.to), rounds: o.rounds, problems: [...o.problems] });
    this.#open = null;
  }

  tally(): Tally {
    return { knownMs: this.knownMs, upMs: this.upMs, downMs: this.knownMs - this.upMs, availability: ratio(this.upMs, this.knownMs) };
  }
}

/** One endpoint in one round, as the report reads it. */
export interface EndpointState {
  readonly up: boolean;
  readonly problems: readonly string[];
}

/**
 * Rounds in the order they started, read by index: parsed samples ({@link roundsOf}), or the compact
 * form of stored days that the HTTP API keeps between reports (rounds.ts).
 */
export interface Rounds {
  readonly length: number;
  /** When round `i` started (ms). */
  atMs(i: number): number;
  /** The state of `role` in round `i`, or undefined when that round did not check it. */
  endpoint(i: number, role: string): EndpointState | undefined;
}

/** `sorted` (by `at`) as {@link Rounds}. */
export function roundsOf(sorted: readonly Sample[]): Rounds {
  const at = sorted.map((s) => Date.parse(s.at));
  return {
    length: sorted.length,
    atMs: (i) => at[i]!,
    endpoint: (i, role) => sorted[i]!.endpoints.find((x) => x.role === role),
  };
}

/** The window's end: `to`, cut at `now` (never before `from`). */
export const reportEnd = (o: Pick<ReportOptions, 'from' | 'to' | 'now'>): number => Math.max(o.from, Math.min(o.to, o.now));

/**
 * The report of `[from, to)` (cut at `now`) from `samples`: pass the rounds that started in
 * `[from - 2 × intervalMs, to)`, so the round that was holding at `from` counts.
 */
export function uptimeReport(samples: readonly Sample[], o: ReportOptions): UptimeReport {
  const sorted = [...samples].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const end = reportEnd(o);
  return reportOfRounds(roundsOf(sorted), sorted.findLast((s) => Date.parse(s.at) < end) ?? null, o);
}

/**
 * {@link uptimeReport} over `rounds` (in start order, those that started in
 * `[from - 2 × intervalMs, to)`), with `latest` the newest of them that started before the window's end.
 */
export function reportOfRounds(rounds: Rounds, latest: Sample | null, o: ReportOptions): UptimeReport {
  const holdMs = 2 * o.intervalMs;
  const end = reportEnd(o);
  const tallies = new Map(o.roles.map((r) => [r, new EndpointTally()]));
  let knownMs = 0;
  let allUpMs = 0;
  const gaps: Interval[] = [];
  let cursor = o.from;
  let counted = 0;
  for (let i = 0; i < rounds.length; i++) {
    const at = rounds.atMs(i);
    const next = i + 1 < rounds.length ? rounds.atMs(i + 1) : Number.POSITIVE_INFINITY;
    const from = Math.max(at, o.from);
    const to = Math.min(next, at + holdMs, end);
    if (to <= from) continue;
    counted++;
    if (from > cursor) {
      gaps.push(interval(cursor, from));
      for (const t of tallies.values()) t.unknown();
    }
    cursor = to;
    knownMs += to - from;
    let allUp = true;
    for (const [role, t] of tallies) {
      const e = rounds.endpoint(i, role);
      // A round that did not check a role (one added since) leaves it unknown; "all up" means
      // every endpoint the round checked.
      if (e === undefined) {
        t.unknown();
        continue;
      }
      if (!e.up) allUp = false;
      t.add(from, to, e.up, e.problems);
    }
    if (allUp) allUpMs += to - from;
  }
  if (end > cursor) gaps.push(interval(cursor, end));
  for (const t of tallies.values()) t.close();
  return {
    format: REPORT_FORMAT,
    generatedAt: iso(o.now),
    domain: o.domain,
    window: interval(o.from, end),
    intervalMs: o.intervalMs,
    holdMs,
    rounds: counted,
    malformedLines: o.malformedLines ?? 0,
    coverage: ratio(knownMs, end - o.from),
    allUp: { knownMs, upMs: allUpMs, downMs: knownMs - allUpMs, availability: ratio(allUpMs, knownMs) },
    endpoints: [...tallies].map(([role, t]) => ({ role, ...t.tally(), rounds: t.rounds, downRounds: t.downRounds, outages: t.outages })),
    gaps,
    latest,
  };
}

/** A ratio as a percentage with three decimals, or "n/a". */
export const percent = (r: number | null): string => (r === null ? 'n/a' : `${(r * 100).toFixed(3)} %`);

/** A duration in h/min/s. */
export function duration(ms: number): string {
  const s = Math.round(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const parts = [h > 0 ? `${h} h` : '', m > 0 ? `${m} min` : '', s % 60 > 0 || s === 0 ? `${s % 60} s` : ''];
  return parts.filter(Boolean).join(' ');
}

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`;
const cell = (s: string): string => s.replaceAll('|', '\\|').replaceAll('\n', ' ');

/** The report as Markdown. */
export function reportMarkdown(r: UptimeReport): string {
  const lines = [
    `# Uptime of OpenTab's public endpoints`,
    '',
    `${r.window.from} to ${r.window.to} (${duration(r.window.ms)}), \`<role>.${r.domain}\`, one probe round every ${duration(r.intervalMs)}.`,
    `All endpoints up at once: **${percent(r.allUp.availability)}** of the time the monitor saw; it saw ${percent(r.coverage)} of the window (${plural(r.rounds, 'round')}, ${plural(r.gaps.length, 'gap')}).`,
    '',
    '| Endpoint | Availability | Down | Outages | Rounds |',
    '|---|---|---|---|---|',
    ...r.endpoints.map((e) => `| \`${e.role}.${r.domain}\` | ${percent(e.availability)} | ${duration(e.downMs)} | ${e.outages.length} | ${e.rounds} |`),
    '',
  ];
  const outages = r.endpoints.flatMap((e) => e.outages.map((o) => ({ role: e.role, ...o })));
  if (outages.length > 0) {
    lines.push('## Outages', '', '| Endpoint | From | To | Length | Problems |', '|---|---|---|---|---|');
    for (const o of outages.sort((a, b) => a.from.localeCompare(b.from))) lines.push(`| \`${o.role}\` | ${o.from} | ${o.to} | ${duration(o.ms)} | ${cell(o.problems.join('; '))} |`);
    lines.push('');
  }
  if (r.gaps.length > 0) {
    lines.push('## Gaps (no data, counted neither up nor down)', '', '| From | To | Length |', '|---|---|---|');
    for (const g of r.gaps) lines.push(`| ${g.from} | ${g.to} | ${duration(g.ms)} |`);
    lines.push('');
  }
  lines.push(
    "A round runs the checks of `scripts/ops/uptime.ts` (the GitHub uptime workflow's): `/healthz` 200 and not degraded, plus each agent's card, each seller's tab-gate terms and A2A relay, Meter's MCP tools and the web app's pages; a failing endpoint is tried once more after 5 s. A round's state holds until the next round, for at most two intervals.",
    '',
  );
  return lines.join('\n');
}
