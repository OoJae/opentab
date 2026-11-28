/**
 * The probe loop: one round right away, then one at every interval boundary (minute :00 at the
 * default interval). A round runs `checkEndpoint` (scripts/ops/uptime.ts) on every public endpoint at
 * once and appends the outcome to the store. A round that overruns its interval skips the boundaries
 * it overran (rounds never overlap); the report counts that time from the round's own state for at
 * most two intervals. Transitions are logged: `endpoint down` at warn, `endpoint up again` at info.
 */
import type { Logger } from '@opentab/agent-kit';
import { checkEndpoint, type Endpoint } from '../../../scripts/ops/uptime.js';
import type { Sample, SampleStore } from './samples.js';

/** A problem is cut to this many characters before it is stored. */
const MAX_PROBLEM_CHARS = 300;

export interface RoundOptions {
  readonly endpoints: readonly Endpoint[];
  readonly domain: string;
  readonly committedCards: (role: string) => ReadonlySet<string>;
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
}

/** One probe round. */
export async function probeRound(o: RoundOptions): Promise<Sample> {
  const now = o.now ?? Date.now;
  const started = now();
  const outcomes = await Promise.all(
    o.endpoints.map((e) =>
      checkEndpoint(e, {
        domain: o.domain,
        committedCards: o.committedCards,
        ...(o.fetch === undefined ? {} : { fetch: o.fetch }),
        ...(o.sleep === undefined ? {} : { sleep: o.sleep }),
        now,
      }),
    ),
  );
  return {
    v: 1,
    at: new Date(started).toISOString(),
    ms: now() - started,
    endpoints: outcomes.map((x) => ({
      role: x.endpoint.role,
      up: x.problems.length === 0,
      ms: x.ms,
      retried: x.retried,
      problems: x.problems.map((p) => p.slice(0, MAX_PROBLEM_CHARS)),
    })),
  };
}

export interface MonitorOptions extends RoundOptions {
  readonly store: SampleStore;
  readonly intervalMs: number;
  readonly log: Logger;
  /** The newest stored sample, so the first round's transitions compare with it. */
  readonly initial?: Sample | null;
  readonly setTimeout?: (fn: () => void, ms: number) => unknown;
  readonly clearTimeout?: (handle: unknown) => void;
}

export interface Monitor {
  /** The newest round (stored or not). */
  latest(): Sample | null;
  /** Stops scheduling; resolves when a round in flight has finished. */
  stop(): Promise<void>;
}

/** The first interval boundary strictly after `t`. */
export const nextBoundary = (t: number, intervalMs: number): number => (Math.floor(t / intervalMs) + 1) * intervalMs;

/** Logs each endpoint that went down or came back since `prev`. */
export function logTransitions(prev: Sample | null, cur: Sample, log: Logger): void {
  for (const e of cur.endpoints) {
    const before = prev?.endpoints.find((x) => x.role === e.role);
    if (!e.up && (before === undefined || before.up)) log('warn', 'endpoint down', { role: e.role, at: cur.at, problems: e.problems });
    if (e.up && before !== undefined && !before.up) log('info', 'endpoint up again', { role: e.role, at: cur.at, downSince: prev?.at });
  }
}

export function startMonitor(o: MonitorOptions): Monitor {
  const now = o.now ?? Date.now;
  const later = o.setTimeout ?? ((fn: () => void, ms: number) => setTimeout(fn, ms).unref());
  const cancel = o.clearTimeout ?? ((h: unknown) => clearTimeout(h as NodeJS.Timeout));
  let last: Sample | null = o.initial ?? null;
  let stopped = false;
  let timer: unknown = null;
  let inFlight: Promise<void> | null = null;

  const schedule = (): void => {
    if (stopped) return;
    const t = now();
    timer = later(round, nextBoundary(t, o.intervalMs) - t);
  };
  const round = (): void => {
    timer = null;
    inFlight = (async () => {
      try {
        const s = await probeRound(o);
        logTransitions(last, s, o.log);
        last = s;
        const down = s.endpoints.filter((e) => !e.up).map((e) => e.role);
        o.log('debug', 'round', { at: s.at, ms: s.ms, down });
        await o.store.append(s);
      } catch (e) {
        o.log('error', 'probe round failed', { error: e instanceof Error ? e.message : String(e) });
      }
    })().finally(() => {
      inFlight = null;
      schedule();
    });
  };
  round();
  return {
    latest: () => last,
    async stop() {
      stopped = true;
      if (timer !== null) cancel(timer);
      await inFlight;
    },
  };
}
