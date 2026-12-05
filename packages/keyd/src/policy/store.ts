/**
 * Durable storage for the policy state, with restore detection.
 *
 * `state.json` holds the state with a `generation` id and a `counter`. A small generation marker
 * (by default `generation.json` beside it; point KEYD_MARKER_PATH outside your backups for full
 * protection) holds the same generation and counter. Each commit writes the marker with the new
 * counter first, then the state; both writes are atomic (temp file, fsync, rename, fsync dir).
 *
 * On load, any of these means the state was restored from an older copy, and every lane becomes
 * unsynced until a seller receipt resyncs it: the marker or the state is missing while the other
 * exists, the generations differ, the marker's counter is neither the state's nor one ahead (one
 * ahead is a crash between the two writes, which released no signature), or the operator says so.
 * The operator's flag (`KEYD_RESTORED=<restore date and time>`) is one-shot: the state records the
 * value it applied, and the same value is not applied again (so each restore needs a new one).
 *
 * Neither file present is a first start only when the operator says so (`serve --init`,
 * KEYD_INIT=1). Otherwise it is treated like a restore from nothing (a lost, detached or unmounted
 * volume, or a renamed KEYD_STATE_DIR): the new state is stamped `restoredAt`, so lanes of tabs
 * opened before it are unsynced, and a seller receipt can resync them so their tabs can be closed.
 * Tabs opened later are unaffected.
 */
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fromUtf8 } from '@opentab/codec';
import { z } from 'zod';
import { KeydError } from '../errors.js';
import { ensurePrivateDir, exists, readPrivateFile, writeFileAtomic } from '../fsutil.js';
import { emptyState, isRestoreFlag, markRestored, type PolicyState, stateFromJson, stateToJson } from './state.js';

export interface LoadedState {
  state: PolicyState;
  /** Why the state counts as restored (null when it does not). */
  restoreReason: string | null;
  /** Operator-facing notes from the load (for example a restore flag that did not apply). */
  notices?: readonly string[];
}

export interface StateStore {
  /** Loads (or creates) the state and applies restore detection; `now` stamps a detected restore. */
  load(now: number): Promise<LoadedState>;
  /** Durably persists `state` before returning. */
  commit(state: PolicyState): Promise<void>;
  /** Size of the state last read or written, bytes (stores that keep one). */
  bytes?(): number;
}

export const MARKER_FORMAT = 'opentab-keyd-marker/v1';
/** Largest state file keyd reads at startup; a larger one is `state_corrupt` (keyd warns from half of it). */
export const MAX_STATE_BYTES = 16 * 1024 * 1024;

/** A restore flag as an operator would write it (`RESTORE_FLAG_RE`). */
export const RESTORE_FLAG_EXAMPLE = '2026-11-29T10:00Z';

/** The restore reason when neither the state nor the marker exists and the operator did not say this is a first start. */
export const NO_STATE_REASON =
  'no policy state was found (a lost, detached or unmounted volume, or a first start without --init / KEYD_INIT=1)';

const markerSchema = z.strictObject({
  format: z.literal(MARKER_FORMAT),
  generation: z.string().regex(/^[0-9a-f-]{8,64}$/),
  counter: z.number().int().min(0),
});
type Marker = z.infer<typeof markerSchema>;

function markerJson(state: PolicyState): string {
  return `${JSON.stringify({ format: MARKER_FORMAT, generation: state.generation, counter: state.counter })}\n`;
}

/**
 * Restore detection over whatever was found on disk. Neither file present counts as restored
 * unless `firstStart` says the operator is starting keyd for the first time.
 */
export function restoreReason(state: PolicyState | null, marker: Marker | null, operatorFlag: boolean, firstStart = false): string | null {
  if (operatorFlag) return 'the operator flagged a restore';
  if (state === null && marker === null) return firstStart ? null : NO_STATE_REASON;
  if (marker === null) return 'the generation marker is missing';
  if (state === null) return 'the state file is missing';
  if (state.generation !== marker.generation) return 'the state and marker generations differ';
  if (marker.counter !== state.counter && marker.counter !== state.counter + 1) {
    return `the state counter ${state.counter} does not match the marker counter ${marker.counter}`;
  }
  return null;
}

export interface FileStateStoreOptions {
  /** Private (0700) directory for `state.json`. */
  dir: string;
  /** Generation marker path (default `<dir>/generation.json`). */
  markerPath?: string;
  /** The operator restored this state from a backup: every load marks it restored (in-process keyrings and tests). */
  restored?: boolean;
  /**
   * One-shot restore flag (`serve --restored <when>`, KEYD_RESTORED=<when>): the restore's date and
   * time (`RESTORE_FLAG_RE`, for example `2026-11-29T10:00Z`). The state counts as restored
   * unless it records that it already applied this value. Marking the restore records it, so a flag
   * left set does nothing on later starts, and a notice says so. A backup taken after a restore
   * records the value too: restoring it under the same value is not detected by the flag, which is
   * why each restore needs a new date and time.
   */
  restoreFlag?: string;
  /**
   * Neither the state nor the marker exists because this is keyd's first start (`serve --init`,
   * KEYD_INIT=1; in-process keyrings, which make their state directory themselves): start from an
   * empty state. Without it, that case counts as a restore from nothing. It has no effect once a
   * state or a marker exists.
   */
  firstStart?: boolean;
}

/** Whether `opts` names a state or a marker that exists on disk (the daemon warns about a KEYD_INIT left set). */
export async function stateExists(opts: Pick<FileStateStoreOptions, 'dir' | 'markerPath'>): Promise<boolean> {
  return (await exists(path.join(opts.dir, 'state.json'))) || (await exists(opts.markerPath ?? path.join(opts.dir, 'generation.json')));
}

export class FileStateStore implements StateStore {
  readonly #stateFile: string;
  readonly #markerFile: string;
  readonly #dir: string;
  readonly #restored: boolean;
  readonly #restoreFlag: string | undefined;
  readonly #firstStart: boolean;
  #bytes = 0;

  constructor(opts: FileStateStoreOptions) {
    if (opts.restoreFlag !== undefined && !isRestoreFlag(opts.restoreFlag)) {
      throw new KeydError('invalid_params', `the restore flag must be the restore's date and time, for example ${RESTORE_FLAG_EXAMPLE}`);
    }
    this.#dir = opts.dir;
    this.#stateFile = path.join(opts.dir, 'state.json');
    this.#markerFile = opts.markerPath ?? path.join(opts.dir, 'generation.json');
    this.#restored = opts.restored ?? false;
    this.#restoreFlag = opts.restoreFlag;
    this.#firstStart = opts.firstStart ?? false;
  }

  bytes(): number {
    return this.#bytes;
  }

  async #readMarker(): Promise<Marker | null> {
    if (!(await exists(this.#markerFile))) return null;
    let json: unknown;
    try {
      json = JSON.parse(fromUtf8(await readPrivateFile(this.#markerFile, 4096, 'state_corrupt')));
    } catch (err) {
      if (err instanceof KeydError) throw err;
      throw new KeydError('state_corrupt', 'the generation marker is not valid JSON');
    }
    const parsed = markerSchema.safeParse(json);
    if (!parsed.success) throw new KeydError('state_corrupt', 'the generation marker is malformed');
    return parsed.data;
  }

  async #readState(): Promise<PolicyState | null> {
    if (!(await exists(this.#stateFile))) return null;
    const bytes = await readPrivateFile(this.#stateFile, MAX_STATE_BYTES, 'state_corrupt');
    this.#bytes = bytes.length;
    return stateFromJson(fromUtf8(bytes));
  }

  async load(now: number): Promise<LoadedState> {
    await ensurePrivateDir(this.#dir);
    await ensurePrivateDir(path.dirname(this.#markerFile));
    const stored = await this.#readState();
    const marker = await this.#readMarker();
    const notices: string[] = [];
    const flag = this.#restoreFlag;
    const applied = flag !== undefined && stored?.restoreFlag === flag;
    if (applied) {
      notices.push(
        `the restore flag ${flag} was already applied to this state, so it was ignored. ` +
          'If this volume was just restored again, that restore was NOT applied: set KEYD_RESTORED to the new restore\'s date and time and restart keyd. ' +
          'Otherwise remove KEYD_RESTORED',
      );
    }
    const flagged = this.#restored || (flag !== undefined && !applied);
    const reason = restoreReason(stored, marker, flagged, this.#firstStart);
    let state: PolicyState;
    if (reason !== null) {
      const base = stored ?? emptyState(randomUUID());
      const counter = Math.max(base.counter, marker?.counter ?? 0) + 1;
      state = { ...markRestored(base, randomUUID(), now, flagged ? flag : undefined), counter };
    } else if (stored === null) {
      state = emptyState(randomUUID());
    } else {
      return { state: stored, restoreReason: null, notices };
    }
    await this.commit(state);
    return { state, restoreReason: reason, notices };
  }

  async commit(state: PolicyState): Promise<void> {
    const json = stateToJson(state);
    await writeFileAtomic(this.#markerFile, markerJson(state));
    await writeFileAtomic(this.#stateFile, json);
    this.#bytes = Buffer.byteLength(json);
  }
}

/**
 * In-memory store for tests and in-process signers without a state directory. It keeps the
 * serialized JSON, so a test can copy `snapshot()` into another store to simulate a restore.
 */
export class MemoryStateStore implements StateStore {
  #json: string | null;
  readonly #restored: boolean;

  constructor(opts: { snapshot?: string; restored?: boolean } = {}) {
    this.#json = opts.snapshot ?? null;
    this.#restored = opts.restored ?? false;
  }

  async load(now: number): Promise<LoadedState> {
    const stored = this.#json === null ? null : stateFromJson(this.#json);
    if (!this.#restored) {
      if (stored !== null) return { state: stored, restoreReason: null };
      const fresh = emptyState(randomUUID());
      await this.commit(fresh);
      return { state: fresh, restoreReason: null };
    }
    const base = stored ?? emptyState(randomUUID());
    const state = { ...markRestored(base, randomUUID(), now), counter: base.counter + 1 };
    await this.commit(state);
    return { state, restoreReason: 'the operator flagged a restore' };
  }

  async commit(state: PolicyState): Promise<void> {
    this.#json = stateToJson(state);
  }

  bytes(): number {
    return this.#json === null ? 0 : Buffer.byteLength(this.#json);
  }

  /** The last committed state as JSON. */
  snapshot(): string | null {
    return this.#json;
  }
}
