/**
 * The probe loop: one round right away, then one at every interval boundary (minute :00 at the
 * default interval). A round runs `checkEndpoint` (scripts/ops/uptime.ts) on every public endpoint at
 * once and appends the outcome to the store. A round that overruns its interval skips the boundaries
 * it overran (rounds never overlap); the report counts that time from the round's own state for at
 * most two intervals. Transitions are logged (`endpoint down` at warn, `endpoint up again` at info)
 * and, with an alerter, pushed (alert.ts). A round that cannot be stored is logged at error, makes
 * `/healthz` degraded and is pushed too.
 *
 * The committed cards (`infra/cards/<role>/`) are read again before every round when `loadCards` is
 * given, so a card committed after the monitor started counts as soon as it is on disk. On Railway
 * the cards are those in the monitor's own image: deploy it from the card commit, with the agents.
 */
import type { Logger } from '@opentab/agent-kit';
import { checkEndpoint, type Endpoint } from '../../../scripts/ops/uptime.js';
import type { AlertEvent, Alerter } from './alert.js';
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
  /** Reads the committed cards again before each round (a failed read keeps the last ones). */
  readonly loadCards?: () => Promise<ReadonlyMap<string, ReadonlySet<string>>>;
  /** Pushes transitions and store failures (ALERT_WEBHOOK). */
  readonly alerter?: Alerter | null;
  readonly setTimeout?: (fn: () => void, ms: number) => unknown;
  readonly clearTimeout?: (handle: unknown) => void;
}

/** Why rounds are not being stored: since when, and the last error. */
export interface StoreFailure {
  readonly since: string;
  readonly error: string;
}

export interface Monitor {
  /** The newest round (stored or not). */
  latest(): Sample | null;
  /** Null while rounds are stored; otherwise since when they are not, and why. */
  storeFailure(): StoreFailure | null;
  /** Stops scheduling; resolves when a round in flight has finished. */
  stop(): Promise<void>;
}

/** The first interval boundary strictly after `t`. */
export const nextBoundary = (t: number, intervalMs: number): number => (Math.floor(t / intervalMs) + 1) * intervalMs;

/** One endpoint that went down or came back since the previous round. */
export type Transition =
  | { readonly kind: 'down'; readonly role: string; readonly at: string; readonly problems: readonly string[] }
  | { readonly kind: 'up'; readonly role: string; readonly at: string; readonly downSince: string | null };

/** The endpoints that went down or came back since `prev`. */
export function transitions(prev: Sample | null, cur: Sample): Transition[] {
  const out: Transition[] = [];
  for (const e of cur.endpoints) {
    const before = prev?.endpoints.find((x) => x.role === e.role);
    if (!e.up && (before === undefined || before.up)) out.push({ kind: 'down', role: e.role, at: cur.at, problems: e.problems });
    if (e.up && before !== undefined && !before.up) out.push({ kind: 'up', role: e.role, at: cur.at, downSince: prev?.at ?? null });
  }
  return out;
}

/** Logs each endpoint that went down or came back since `prev`. */
export function logTransitions(prev: Sample | null, cur: Sample, log: Logger): Transition[] {
  const list = transitions(prev, cur);
  for (const t of list) {
    if (t.kind === 'down') log('warn', 'endpoint down', { role: t.role, at: t.at, problems: t.problems });
    else log('info', 'endpoint up again', { role: t.role, at: t.at, downSince: t.downSince });
  }
  return list;
}

/** A transition as an alert, naming the endpoint by its host; `downSince` is when the outage began, if known. */
export function alertOf(t: Transition, domain: string, downSince?: string): AlertEvent {
  const host = `${t.role}.${domain}`;
  return t.kind === 'down' ? { kind: 'down', host, at: t.at, problems: t.problems } : { kind: 'up', host, at: t.at, downSince: downSince ?? t.downSince };
}

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export function startMonitor(o: MonitorOptions): Monitor {
  const now = o.now ?? Date.now;
  const later = o.setTimeout ?? ((fn: () => void, ms: number) => setTimeout(fn, ms).unref());
  const cancel = o.clearTimeout ?? ((h: unknown) => clearTimeout(h as NodeJS.Timeout));
  let last: Sample | null = o.initial ?? null;
  let stopped = false;
  let timer: unknown = null;
  let inFlight: Promise<void> | null = null;
  let failure: StoreFailure | null = null;
  let cards: (role: string) => ReadonlySet<string> = o.committedCards;
  /** When each endpoint that is down went down (from the stored round when it was down already). */
  const downAt = new Map<string, string>();
  for (const e of last?.endpoints ?? []) if (!e.up && last !== null) downAt.set(e.role, last.at);

  const reloadCards = async (): Promise<void> => {
    if (o.loadCards === undefined) return;
    try {
      const map = await o.loadCards();
      cards = (role) => map.get(role) ?? new Set();
    } catch (e) {
      o.log('warn', 'committed cards not read again; the last ones are kept', { error: message(e) });
    }
  };
  const schedule = (): void => {
    if (stopped) return;
    const t = now();
    timer = later(round, nextBoundary(t, o.intervalMs) - t);
  };
  const round = (): void => {
    timer = null;
    inFlight = (async () => {
      let s: Sample;
      try {
        await reloadCards();
        s = await probeRound({ ...o, committedCards: cards });
      } catch (e) {
        o.log('error', 'probe round failed', { error: message(e) });
        return;
      }
      const changed = logTransitions(last, s, o.log);
      o.alerter?.notify(changed.map((t) => alertOf(t, o.domain, downAt.get(t.role))));
      for (const t of changed) {
        if (t.kind === 'down') downAt.set(t.role, t.at);
        else downAt.delete(t.role);
      }
      last = s;
      const down = s.endpoints.filter((e) => !e.up).map((e) => e.role);
      o.log('debug', 'round', { at: s.at, ms: s.ms, down });
      try {
        await o.store.append(s);
        if (failure !== null) {
          o.log('info', 'rounds are stored again', { since: failure.since });
          o.alerter?.notify([{ kind: 'store-ok', at: s.at }]);
          failure = null;
        }
      } catch (e) {
        const error = message(e);
        o.log('error', 'round not stored', { at: s.at, error });
        if (failure === null) o.alerter?.notify([{ kind: 'store-failing', at: s.at, error }]);
        failure = { since: failure?.since ?? s.at, error };
      }
    })().finally(() => {
      inFlight = null;
      schedule();
    });
  };
  round();
  return {
    latest: () => last,
    storeFailure: () => failure,
    async stop() {
      stopped = true;
      if (timer !== null) cancel(timer);
      await inFlight;
    },
  };
}
