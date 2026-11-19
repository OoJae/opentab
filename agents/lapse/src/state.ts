/**
 * Lapse's durable state and its deterministic payment switch. The switch lets exactly N paid calls
 * through and then trips for good: the count is persisted before each call, so neither a crash
 * nor a restart can let call N + 1 through, and a tripped switch stays tripped.
 */
import { open, readFile, rename } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';

export const LapseStateSchema = z.strictObject({
  version: z.literal(1),
  /** The tab Lapse opened (decimal), once it has one. */
  tabId: z.string().regex(/^(0|[1-9][0-9]{0,19})$/).nullable(),
  /** Paid calls started so far. */
  calls: z.number().int().min(0),
  tripped: z.boolean(),
  /** The cure's settleTab transaction, once cured. */
  cureTx: z.string().regex(/^[0-9a-f]{64}$/).nullable(),
});
export type LapseState = z.infer<typeof LapseStateSchema>;

export const INITIAL_STATE: LapseState = Object.freeze({ version: 1, tabId: null, calls: 0, tripped: false, cureTx: null });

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
    return LapseStateSchema.parse(JSON.parse(text));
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

  get tripped(): boolean {
    return this.#state.tripped || this.#state.calls >= this.limit;
  }

  get state(): LapseState {
    return this.#state;
  }

  /** Records a state change (tab id, cure) without touching the count. */
  async update(change: Partial<Pick<LapseState, 'tabId' | 'cureTx'>>): Promise<void> {
    this.#state = { ...this.#state, ...change };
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
