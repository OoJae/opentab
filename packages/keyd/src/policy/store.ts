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
 */
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fromUtf8 } from '@opentab/codec';
import { z } from 'zod';
import { KeydError } from '../errors.js';
import { ensurePrivateDir, exists, readPrivateFile, writeFileAtomic } from '../fsutil.js';
import { emptyState, markRestored, type PolicyState, stateFromJson, stateToJson } from './state.js';

export interface LoadedState {
  state: PolicyState;
  /** Why the state counts as restored (null when it does not). */
  restoreReason: string | null;
}

export interface StateStore {
  /** Loads (or creates) the state and applies restore detection; `now` stamps a detected restore. */
  load(now: number): Promise<LoadedState>;
  /** Durably persists `state` before returning. */
  commit(state: PolicyState): Promise<void>;
}

export const MARKER_FORMAT = 'opentab-keyd-marker/v1';
const MAX_STATE_BYTES = 16 * 1024 * 1024;

const markerSchema = z.strictObject({
  format: z.literal(MARKER_FORMAT),
  generation: z.string().regex(/^[0-9a-f-]{8,64}$/),
  counter: z.number().int().min(0),
});
type Marker = z.infer<typeof markerSchema>;

function markerJson(state: PolicyState): string {
  return `${JSON.stringify({ format: MARKER_FORMAT, generation: state.generation, counter: state.counter })}\n`;
}

/** Restore detection over whatever was found on disk. */
export function restoreReason(state: PolicyState | null, marker: Marker | null, operatorFlag: boolean): string | null {
  if (operatorFlag) return 'the operator flagged a restore';
  if (state === null && marker === null) return null;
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
  /** The operator restored this state from a backup (`serve --restored`, KEYD_RESTORED=1). */
  restored?: boolean;
}

export class FileStateStore implements StateStore {
  readonly #stateFile: string;
  readonly #markerFile: string;
  readonly #dir: string;
  readonly #restored: boolean;

  constructor(opts: FileStateStoreOptions) {
    this.#dir = opts.dir;
    this.#stateFile = path.join(opts.dir, 'state.json');
    this.#markerFile = opts.markerPath ?? path.join(opts.dir, 'generation.json');
    this.#restored = opts.restored ?? false;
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
    return stateFromJson(fromUtf8(await readPrivateFile(this.#stateFile, MAX_STATE_BYTES, 'state_corrupt')));
  }

  async load(now: number): Promise<LoadedState> {
    await ensurePrivateDir(this.#dir);
    await ensurePrivateDir(path.dirname(this.#markerFile));
    const stored = await this.#readState();
    const marker = await this.#readMarker();
    const reason = restoreReason(stored, marker, this.#restored);
    let state: PolicyState;
    if (reason !== null) {
      const base = stored ?? emptyState(randomUUID());
      const counter = Math.max(base.counter, marker?.counter ?? 0) + 1;
      state = { ...markRestored(base, randomUUID(), now), counter };
    } else if (stored === null) {
      state = emptyState(randomUUID());
    } else {
      return { state: stored, restoreReason: null };
    }
    await this.commit(state);
    return { state, restoreReason: reason };
  }

  async commit(state: PolicyState): Promise<void> {
    await writeFileAtomic(this.#markerFile, markerJson(state));
    await writeFileAtomic(this.#stateFile, stateToJson(state));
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

  /** The last committed state as JSON. */
  snapshot(): string | null {
    return this.#json;
  }
}
