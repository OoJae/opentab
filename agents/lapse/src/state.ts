/**
 * Lapse's durable state and its deterministic payment switch. The switch lets exactly N paid calls
 * through and then trips for good: the count is persisted before each call, so neither a crash
 * nor a restart can let call N + 1 through, and a tripped switch stays tripped.
 *
 * The state belongs to one drill (`drillId`, set from `DRILL_ID`). A new drill starts only when the
 * configured id changes and the previous drill is finished (`drill.ts`); its tab, call count and
 * cure then move to `past`, so a cured tab is never reused. Once the drill's tab id is saved, a
 * restart re-attaches to it instead of opening a second tab. The id is saved right after `openTab`
 * returns: an openTab that lands on chain while the client fails before returning leaves the drill
 * with no tab id, and the next start opens another (the first holds no voucher, so nothing on it can
 * be reported). A cured drill is finished: its switch counts as tripped, so it never pays again.
 */
import { open, readFile, rename } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';

const TabIdSchema = z.string().regex(/^(0|[1-9][0-9]{0,19})$/);
const TxHashSchema = z.string().regex(/^[0-9a-f]{64}$/);

/** `DRILL_ID`: names one drill, e.g. `2026-11-27`; printable, so it can go in logs and the status page. */
export const DrillIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/, 'letters, digits, ".", "_" or "-", at most 64');

/** At most this many earlier drills are kept in the state file (oldest dropped first). */
export const MAX_PAST_DRILLS = 20;

export const PastDrillSchema = z.strictObject({
  drillId: DrillIdSchema.nullable(),
  tabId: TabIdSchema,
  calls: z.number().int().min(0),
  cureTx: TxHashSchema.nullable(),
  /** The tab's status on chain when the drill was retired; null when the tab did not exist. */
  tabStatus: z.enum(['Active', 'Defaulted', 'Closed']).nullable(),
  retiredAt: z.iso.datetime(),
});
export type PastDrill = z.infer<typeof PastDrillSchema>;

export const LapseStateSchema = z.strictObject({
  version: z.literal(2),
  /** The drill this state belongs to (`DRILL_ID`); null for a state written before drill ids. */
  drillId: DrillIdSchema.nullable(),
  /** The tab Lapse opened for this drill (decimal), once it has one. */
  tabId: TabIdSchema.nullable(),
  /** Paid calls started so far in this drill. */
  calls: z.number().int().min(0),
  tripped: z.boolean(),
  /** The cure's settleTab transaction, once cured. */
  cureTx: TxHashSchema.nullable(),
  /** A tab a `probe` opened (the seller did not refuse): no further probe runs while it is set. */
  probeTabId: TabIdSchema.nullable(),
  /** Earlier drills, oldest first. */
  past: z.array(PastDrillSchema).max(MAX_PAST_DRILLS),
});
export type LapseState = z.infer<typeof LapseStateSchema>;

/** The state file before drill ids (25 Nov 2026); read and upgraded on load. */
const LapseStateV1Schema = z.strictObject({
  version: z.literal(1),
  tabId: TabIdSchema.nullable(),
  calls: z.number().int().min(0),
  tripped: z.boolean(),
  cureTx: TxHashSchema.nullable(),
});

export const INITIAL_STATE: LapseState = Object.freeze({ version: 2, drillId: null, tabId: null, calls: 0, tripped: false, cureTx: null, probeTabId: null, past: [] });

/** Parses a state document, upgrading a version 1 file (its drill has no id). Throws on anything else. */
export function parseLapseState(json: unknown): LapseState {
  const v1 = LapseStateV1Schema.safeParse(json);
  if (v1.success) return { ...v1.data, version: 2, drillId: null, probeTabId: null, past: [] };
  return LapseStateSchema.parse(json);
}

export interface LapseStateStore {
  load(): Promise<LapseState>;
  save(state: LapseState): Promise<void>;
}

export class MemoryStateStore implements LapseStateStore {
  #state: LapseState;
  /** Every saved state, oldest first (tests). */
  readonly saves: LapseState[] = [];

  constructor(initial: LapseState = INITIAL_STATE) {
    this.#state = initial;
  }

  async load(): Promise<LapseState> {
    return this.#state;
  }

  async save(state: LapseState): Promise<void> {
    this.#state = LapseStateSchema.parse(state);
    this.saves.push(this.#state);
  }
}

/** JSON in one file, replaced atomically (write, fsync, rename). A missing file is the initial state. */
export class FileStateStore implements LapseStateStore {
  readonly #file: string;

  constructor(file: string) {
    this.#file = path.resolve(file);
  }

  async load(): Promise<LapseState> {
    let text: string;
    try {
      text = await readFile(this.#file, 'utf8');
    } catch (e) {
      if ((e as { code?: unknown }).code === 'ENOENT') return INITIAL_STATE;
      throw e;
    }
    return parseLapseState(JSON.parse(text));
  }

  async save(state: LapseState): Promise<void> {
    const valid = LapseStateSchema.parse(state);
    const tmp = `${this.#file}.tmp`;
    const f = await open(tmp, 'w', 0o600);
    try {
      await f.writeFile(`${JSON.stringify(valid)}\n`);
      await f.sync();
    } finally {
      await f.close();
    }
    await rename(tmp, this.#file);
  }
}

/**
 * The state of a new drill `drillId` after `state`'s drill is retired as `retired` (null when
 * `state` had no tab: nothing to keep). The probe's record stays: it belongs to the agent, not to
 * one drill.
 */
export function renewedState(state: LapseState, drillId: string, retired: PastDrill | null): LapseState {
  const past = retired === null ? state.past : [...state.past, retired].slice(-MAX_PAST_DRILLS);
  return { ...INITIAL_STATE, drillId, probeTabId: state.probeTabId, past };
}

/** Lets exactly `limit` calls through, persisting each before it happens. */
export class PaymentSwitch {
  readonly limit: number;
  readonly #store: LapseStateStore;
  #state: LapseState;

  private constructor(limit: number, store: LapseStateStore, state: LapseState) {
    this.limit = limit;
    this.#store = store;
    this.#state = state;
  }

  static async open(limit: number, store: LapseStateStore): Promise<PaymentSwitch> {
    if (!Number.isInteger(limit) || limit < 1) throw new RangeError('the switch needs a positive call limit');
    return new PaymentSwitch(limit, store, await store.load());
  }

  get calls(): number {
    return this.#state.calls;
  }

  /**
   * Tripped for good at the limit, and once the drill is cured even if it stopped short of the
   * limit (a refusal or an error): paying again would default a cured tab a second time.
   */
  get tripped(): boolean {
    return this.#state.tripped || this.#state.cureTx !== null || this.#state.calls >= this.limit;
  }

  get state(): LapseState {
    return this.#state;
  }

  /** Records a state change (tab id, drill id, cure) without touching the count. */
  async update(change: Partial<Pick<LapseState, 'tabId' | 'drillId' | 'cureTx'>>): Promise<void> {
    this.#state = { ...this.#state, ...change };
    await this.#store.save(this.#state);
  }

  /** Starts drill `drillId` from a zero count (see {@link renewedState}), persisted before any tab is opened. */
  async renew(drillId: string, retired: PastDrill | null): Promise<void> {
    this.#state = renewedState(this.#state, drillId, retired);
    await this.#store.save(this.#state);
  }

  /**
   * Takes one call slot: true when the call may go ahead (the count is persisted first), false
   * once the switch has tripped (it then persists `tripped`).
   */
  async take(): Promise<boolean> {
    if (this.tripped) {
      if (!this.#state.tripped) {
        this.#state = { ...this.#state, tripped: true };
        await this.#store.save(this.#state);
      }
      return false;
    }
    this.#state = { ...this.#state, calls: this.#state.calls + 1 };
    await this.#store.save(this.#state);
    return true;
  }
}
