/**
 * Stored rounds in the compact form a report reads, kept between reports so that what a report
 * costs does not depend on its query. A per-query cache alone did not do that: a client changing
 * `from` by a millisecond on each request made every 31-day report parse about 45 MB of rounds.
 *
 * Each day file is digested once: for every round its start, each endpoint's state (up, down, or
 * not checked; the problems of a down one) and where its line is in the file, about 20 bytes a
 * round instead of the 1 KB line and its parsed objects. A digest is used again while the file's
 * size and modification time are the same (the files only grow), so once the days of a window have
 * been read, a report reads only the file being written, and only after a new round was appended.
 * At most {@link MAX_DIGESTS} digests are kept, the least recently used dropped first. A report's
 * `latest` is the stored line itself, read back by its position.
 */
import type { EndpointState, Rounds } from './report.js';
import { daysBetween, type DayStamp, parseSample, type Sample, type SampleStore } from './samples.js';

/** More than the days a 31-day window plus the hold before it can touch. */
export const MAX_DIGESTS = 40;

const NOT_CHECKED = 0;
const UP = 1;
const DOWN = 2;
const NO_PROBLEMS: readonly string[] = Object.freeze([]);
const UP_STATE: EndpointState = Object.freeze({ up: true, problems: NO_PROBLEMS });

/** One day file, digested. Rounds are in start order. */
export interface DayDigest {
  readonly day: string;
  readonly stamp: DayStamp;
  readonly at: Float64Array;
  /** Every role a round of the day checked. */
  readonly roles: readonly string[];
  /** Round `i`, role `j` at `i × roles.length + j`: 0 not checked, 1 up, 2 down. */
  readonly state: Uint8Array;
  /** The problems of the entries that have any, by the same index. */
  readonly problems: ReadonlyMap<number, readonly string[]>;
  /** Where round `i`'s line is in the file. */
  readonly offset: Float64Array;
  readonly length: Uint32Array;
  /** Lines that were not samples. */
  readonly malformed: number;
}

/** Digests the bytes of one day file. */
export function digestDay(day: string, bytes: Buffer, stamp: DayStamp): DayDigest {
  const rows: { readonly at: number; readonly sample: Sample; readonly offset: number; readonly length: number }[] = [];
  let malformed = 0;
  let start = 0;
  while (start < bytes.length) {
    const nl = bytes.indexOf(0x0a, start);
    const end = nl === -1 ? bytes.length : nl;
    if (end > start) {
      const sample = parseSample(bytes.toString('utf8', start, end));
      if (sample === null) malformed++;
      else rows.push({ at: Date.parse(sample.at), sample, offset: start, length: end - start });
    }
    start = end + 1;
  }
  rows.sort((a, b) => a.at - b.at);
  const roles = [...new Set(rows.flatMap((r) => r.sample.endpoints.map((e) => e.role)))];
  const column = new Map(roles.map((r, j) => [r, j]));
  const state = new Uint8Array(rows.length * roles.length);
  const problems = new Map<number, readonly string[]>();
  // The same problem text on many rounds is kept once.
  const texts = new Map<string, string>();
  for (const [i, r] of rows.entries()) {
    for (const e of r.sample.endpoints) {
      const k = i * roles.length + column.get(e.role)!;
      if (state[k] !== NOT_CHECKED) continue; // a role listed twice in one round: the first counts, as in roundsOf
      state[k] = e.up ? UP : DOWN;
      if (e.problems.length > 0) problems.set(k, e.problems.map((p) => texts.get(p) ?? (texts.set(p, p), p)));
    }
  }
  return {
    day,
    stamp,
    at: Float64Array.from(rows, (r) => r.at),
    roles,
    state,
    problems,
    offset: Float64Array.from(rows, (r) => r.offset),
    length: Uint32Array.from(rows, (r) => r.length),
    malformed,
  };
}

/** The first index of sorted `at` whose value is at least `t`. */
function lowerBound(at: Float64Array, t: number): number {
  let lo = 0;
  let hi = at.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (at[mid]! < t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export interface StoredRounds {
  /** The rounds that started in `[from, to)`, in start order. */
  readonly rounds: Rounds;
  /** Lines that were not samples, in the days read. */
  readonly malformed: number;
  /** Round `i` as stored, read back from its line; null if the line is gone or no longer parses. */
  sample(i: number): Promise<Sample | null>;
}

/** Reads windows of stored rounds through day digests (see the module comment). */
export class RoundsReader {
  readonly #store: SampleStore;
  readonly #max: number;
  readonly #digests = new Map<string, DayDigest>();
  /** Digests being made, by day and stamp: reports at once share one read of a file. */
  readonly #pending = new Map<string, Promise<DayDigest | null>>();

  constructor(store: SampleStore, maxDigests = MAX_DIGESTS) {
    this.#store = store;
    this.#max = maxDigests;
  }

  /** The digest of `day` as its file is now, or null when nothing is stored for it. */
  async digest(day: string): Promise<DayDigest | null> {
    const stamp = await this.#store.stamp(day);
    if (stamp === null) {
      this.#digests.delete(day);
      return null;
    }
    const kept = this.#digests.get(day);
    if (kept !== undefined && kept.stamp.size === stamp.size && kept.stamp.mtimeMs === stamp.mtimeMs) {
      // Most recently used last.
      this.#digests.delete(day);
      this.#digests.set(day, kept);
      return kept;
    }
    const key = `${day} ${stamp.size} ${stamp.mtimeMs}`;
    let pending = this.#pending.get(key);
    if (pending === undefined) {
      pending = this.#store.readDay(day).then((read) => {
        if (read === null) return null;
        const d = digestDay(day, read.bytes, read.stamp);
        this.#digests.delete(day);
        this.#digests.set(day, d);
        while (this.#digests.size > this.#max) this.#digests.delete(this.#digests.keys().next().value as string);
        return d;
      });
      this.#pending.set(key, pending);
      void pending.then(
        () => this.#pending.delete(key),
        () => this.#pending.delete(key),
      );
    }
    return pending;
  }

  /** The rounds that started in `[from, to)`. */
  async read(from: number, to: number): Promise<StoredRounds> {
    const parts: { readonly d: DayDigest; readonly column: ReadonlyMap<string, number> }[] = [];
    const part: number[] = [];
    const row: number[] = [];
    let malformed = 0;
    for (const day of daysBetween(from, to)) {
      // A day outside the years 0000 to 9999 names no file (SampleStore.file): nothing is stored for it.
      const d = this.#store.file(day) === null ? null : await this.digest(day);
      if (d === null) continue;
      malformed += d.malformed;
      const lo = lowerBound(d.at, from);
      const hi = lowerBound(d.at, to);
      if (hi <= lo) continue;
      parts.push({ d, column: new Map(d.roles.map((r, j) => [r, j])) });
      for (let i = lo; i < hi; i++) {
        part.push(parts.length - 1);
        row.push(i);
      }
    }
    const rounds: Rounds = {
      length: row.length,
      atMs: (i) => parts[part[i]!]!.d.at[row[i]!]!,
      endpoint: (i, role) => {
        const p = parts[part[i]!]!;
        const j = p.column.get(role);
        if (j === undefined) return undefined;
        const k = row[i]! * p.d.roles.length + j;
        const st = p.d.state[k];
        if (st === NOT_CHECKED) return undefined;
        const problems = p.d.problems.get(k);
        return st === UP && problems === undefined ? UP_STATE : { up: st === UP, problems: problems ?? NO_PROBLEMS };
      },
    };
    return {
      rounds,
      malformed,
      sample: async (i) => {
        const p = parts[part[i]!];
        if (p === undefined) return null;
        const r = row[i]!;
        const bytes = await this.#store.readRange(p.d.day, p.d.offset[r]!, p.d.length[r]!);
        return bytes === null ? null : parseSample(bytes.toString('utf8'));
      },
    };
  }
}
