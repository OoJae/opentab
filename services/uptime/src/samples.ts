/**
 * Probe rounds as the monitor stores them: one JSON line per round in
 * `<dataDir>/samples-<YYYY-MM-DD>.jsonl`, the file of the UTC day the round started. The files only
 * grow (a round is about 1 KB, so about 1.5 MB a day at one round a minute) and are served as they
 * are (`GET /v1/samples/<day>.jsonl`), so anyone can recompute a report from them.
 */
import { appendFile, mkdir, open, readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';

/** One endpoint in one round: the outcome of `checkEndpoint` (scripts/ops/uptime.ts). */
export interface EndpointSample {
  /** The public role, `https://<role>.<domain>`. */
  readonly role: string;
  /** Every check passed (on the first attempt, or on the one retry 5 s later). */
  readonly up: boolean;
  readonly ms: number;
  /** The result is that of the retry. */
  readonly retried: boolean;
  /** Why it is down; empty when up. */
  readonly problems: readonly string[];
}

export interface Sample {
  readonly v: 1;
  /** When the round started (ISO 8601, UTC). */
  readonly at: string;
  /** How long the round took. */
  readonly ms: number;
  readonly endpoints: readonly EndpointSample[];
}

const SampleSchema = z.object({
  v: z.literal(1),
  at: z.iso.datetime(),
  ms: z.number().int().nonnegative(),
  endpoints: z.array(
    z.object({
      role: z.string().regex(/^[a-z]+$/),
      up: z.boolean(),
      ms: z.number().int().nonnegative(),
      retried: z.boolean(),
      problems: z.array(z.string()),
    }),
  ),
});

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const FILE = /^samples-(\d{4}-\d{2}-\d{2})\.jsonl$/;
const DAY_MS = 86_400_000;

/** The UTC day (`YYYY-MM-DD`) of an instant. */
export const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/** The UTC days that overlap `[from, to)`, oldest first. */
export function daysBetween(from: number, to: number): string[] {
  const out: string[] = [];
  for (let t = Math.floor(from / DAY_MS) * DAY_MS; t < to; t += DAY_MS) out.push(dayOf(t));
  return out;
}

/** Parses one stored line, or null when it is not a sample (a torn last line after a crash). */
export function parseSample(line: string): Sample | null {
  let json: unknown;
  try {
    json = JSON.parse(line);
  } catch {
    return null;
  }
  const parsed = SampleSchema.safeParse(json);
  return parsed.success ? (parsed.data as Sample) : null;
}

/** A day file's size and modification time: it only grows, so the two say whether it changed. */
export interface DayStamp {
  readonly size: number;
  readonly mtimeMs: number;
}

const missing = <T>(e: unknown, value: T): T => {
  if ((e as NodeJS.ErrnoException).code === 'ENOENT') return value;
  throw e;
};

export interface ReadResult {
  /** Sorted by `at`. */
  readonly samples: Sample[];
  /** Lines that were not samples. */
  readonly malformed: number;
}

export class SampleStore {
  readonly dir: string;

  constructor(dir: string) {
    this.dir = dir;
  }

  /** The file of a day, or null for anything that is not `YYYY-MM-DD`. */
  file(day: string): string | null {
    return DAY.test(day) ? path.join(this.dir, `samples-${day}.jsonl`) : null;
  }

  async append(s: Sample): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    await appendFile(this.file(dayOf(Date.parse(s.at)))!, `${JSON.stringify(s)}\n`);
  }

  /** The samples that started in `[from, to)`. */
  async read(from: number, to: number): Promise<ReadResult> {
    const samples: Sample[] = [];
    let malformed = 0;
    for (const day of daysBetween(from, to)) {
      // A day outside the years 0000 to 9999 (`+012345-…`) names no file: nothing is stored for it.
      const file = this.file(day);
      if (file === null) continue;
      const text = await readFile(file, 'utf8').catch((e: unknown) => {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') return '';
        throw e;
      });
      for (const line of text.split('\n')) {
        if (line === '') continue;
        const s = parseSample(line);
        if (s === null) {
          malformed++;
          continue;
        }
        const at = Date.parse(s.at);
        if (at >= from && at < to) samples.push(s);
      }
    }
    samples.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    return { samples, malformed };
  }

  /** The stamp of a day's file, or null when nothing is stored for it. */
  async stamp(day: string): Promise<DayStamp | null> {
    const file = this.file(day);
    if (file === null) return null;
    const st = await stat(file).catch((e: unknown) => missing(e, null));
    return st === null ? null : { size: st.size, mtimeMs: st.mtimeMs };
  }

  /** A day's file as bytes, with its stamp taken before the read; null when nothing is stored for it. */
  async readDay(day: string): Promise<{ readonly bytes: Buffer; readonly stamp: DayStamp } | null> {
    const file = this.file(day);
    if (file === null) return null;
    const before = await stat(file).catch((e: unknown) => missing(e, null));
    if (before === null) return null;
    const bytes = await readFile(file).catch((e: unknown) => missing(e, null));
    // The size is what was read: a line appended after the stat makes the next stamp differ.
    return bytes === null ? null : { bytes, stamp: { size: bytes.length, mtimeMs: before.mtimeMs } };
  }

  /** `length` bytes of a day's file from `offset` (a stored line), or null when they are not there. */
  async readRange(day: string, offset: number, length: number): Promise<Buffer | null> {
    const file = this.file(day);
    if (file === null) return null;
    const handle = await open(file, 'r').catch((e: unknown) => missing(e, null));
    if (handle === null) return null;
    try {
      const out = Buffer.alloc(length);
      const { bytesRead } = await handle.read(out, 0, length, offset);
      return bytesRead === length ? out : null;
    } finally {
      await handle.close();
    }
  }

  /** The stored days, oldest first, with their sizes. */
  async days(): Promise<{ readonly day: string; readonly bytes: number }[]> {
    const names = await readdir(this.dir).catch(() => [] as string[]);
    const days = names.flatMap((n) => FILE.exec(n)?.slice(1, 2) ?? []).sort();
    return Promise.all(days.map(async (day) => ({ day, bytes: (await stat(this.file(day)!)).size })));
  }

  /** The newest stored sample (the last good line of the newest day), or null. */
  async latest(): Promise<Sample | null> {
    const days = await this.days();
    for (const { day } of days.reverse()) {
      const lines = (await readFile(this.file(day)!, 'utf8')).split('\n').reverse();
      for (const line of lines) {
        const s = line === '' ? null : parseSample(line);
        if (s !== null) return s;
      }
    }
    return null;
  }
}
