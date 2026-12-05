/**
 * The exporter's state file: the posts it made (and the one in flight), so that a restart never
 * sends a post twice. One writer per key (one process). Written atomically (temporary file, then
 * rename) with mode 0600. Holds no secret.
 */
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

export const STATE_FORMAT = 'opentab-erc8004-export-state/v1';

export interface PostRecord {
  readonly buyerToken: string;
  readonly agentId: string;
  /** The window's end, ISO (the idempotency key with the seller and the buyer). */
  readonly windowTo: string;
  /** 0x-prefixed keccak-256 of the feedback bytes. */
  readonly feedbackHash: string;
  readonly settledCycles: number;
  readonly txHash: string | null;
  readonly status: 'pending' | 'confirmed' | 'reverted';
  readonly feedbackIndex: string | null;
  readonly updatedAt: string;
}

export interface ExportState {
  readonly format: typeof STATE_FORMAT;
  /** The seller token the state belongs to. */
  readonly seller: string;
  /** The poster address. */
  readonly poster: string;
  readonly posts: readonly PostRecord[];
}

export interface StateStore {
  load(): Promise<ExportState | null>;
  save(state: ExportState): Promise<void>;
}

export const emptyState = (seller: bigint, poster: string): ExportState => ({ format: STATE_FORMAT, seller: seller.toString(), poster, posts: [] });

export function parseState(text: string): ExportState {
  const v = JSON.parse(text) as Partial<ExportState> | null;
  if (v === null || typeof v !== 'object' || v.format !== STATE_FORMAT || typeof v.seller !== 'string' || typeof v.poster !== 'string' || !Array.isArray(v.posts)) {
    throw new Error(`not an ${STATE_FORMAT} state file`);
  }
  return v as ExportState;
}

export class FileStateStore implements StateStore {
  readonly file: string;
  constructor(file: string) {
    this.file = file;
  }

  async load(): Promise<ExportState | null> {
    let text: string;
    try {
      text = await readFile(this.file, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw e;
    }
    return parseState(text);
  }

  async save(state: ExportState): Promise<void> {
    await mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${process.pid}.tmp`;
    await writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
    await chmod(tmp, 0o600);
    await rename(tmp, this.file);
  }
}

export class MemoryStateStore implements StateStore {
  state: ExportState | null;
  constructor(initial: ExportState | null = null) {
    this.state = initial;
  }
  async load(): Promise<ExportState | null> {
    return this.state;
  }
  async save(state: ExportState): Promise<void> {
    this.state = state;
  }
}

/** The state with `post` replacing the record of the same window and buyer (or added). */
export function withPost(state: ExportState, post: PostRecord): ExportState {
  const others = state.posts.filter((p) => !(p.buyerToken === post.buyerToken && p.windowTo === post.windowTo));
  return { ...state, posts: [...others, post] };
}
