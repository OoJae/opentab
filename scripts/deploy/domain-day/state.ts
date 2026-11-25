/**
 * domain-day's resume point: one JSON file per domain under ~/.opentab/domain-day/, replaced
 * atomically after every step. It holds public values only (step outcomes, the commit deployed,
 * token ids, card hashes, DNS records), never a secret.
 */
import { randomBytes } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import type { DnsRecord } from './ports.js';

export const STATE_FORMAT = 'opentab-domain-day/v1';

export type StepStatus = 'done' | 'waiting' | 'failed';

export interface StepRecord {
  readonly status: StepStatus;
  readonly at: string;
  readonly note: string | null;
}

export interface DomainDayState {
  readonly format: typeof STATE_FORMAT;
  readonly domain: string;
  readonly createdAt: string;
  updatedAt: string;
  steps: Record<string, StepRecord>;
  /** Facts later steps and later runs read. */
  data: {
    /** The DNS provider the name servers point at, and the records adapter chosen for it. */
    dnsProvider?: string;
    recordsProvider?: string;
    /** Per fully qualified domain name: the records Railway asked for. */
    records?: Record<string, DnsRecord[]>;
    /** Per agent slug: its token id and pinned card. */
    registrations?: Record<string, { tokenId: string; cardSha256: string }>;
  };
}

export function freshState(domain: string, now: Date): DomainDayState {
  const at = now.toISOString();
  return { format: STATE_FORMAT, domain, createdAt: at, updatedAt: at, steps: {}, data: {} };
}

export interface StateStore {
  load(): Promise<DomainDayState | null>;
  save(state: DomainDayState): Promise<void>;
}

/** Keeps the state in memory (tests). */
export class MemoryStateStore implements StateStore {
  #json: string | null = null;

  async load(): Promise<DomainDayState | null> {
    return this.#json === null ? null : (JSON.parse(this.#json) as DomainDayState);
  }

  async save(state: DomainDayState): Promise<void> {
    this.#json = JSON.stringify(state);
  }

  clear(): void {
    this.#json = null;
  }
}

/** `<dir>/<domain>.json`, written to a temp file, synced and renamed into place. */
export class FileStateStore implements StateStore {
  readonly file: string;

  constructor(dir: string, domain: string) {
    this.file = path.join(dir, `${domain}.json`);
  }

  async load(): Promise<DomainDayState | null> {
    let text: string;
    try {
      text = await fsp.readFile(this.file, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw e;
    }
    const state = JSON.parse(text) as DomainDayState;
    if (state.format !== STATE_FORMAT) throw new Error(`${this.file} is not a ${STATE_FORMAT} file`);
    return state;
  }

  async save(state: DomainDayState): Promise<void> {
    const dir = path.dirname(this.file);
    await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
    const tmp = path.join(dir, `.${path.basename(this.file)}.${randomBytes(6).toString('hex')}.tmp`);
    const handle = await fsp.open(tmp, 'wx', 0o600);
    try {
      await handle.writeFile(`${JSON.stringify(state, null, 2)}\n`, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fsp.rename(tmp, this.file);
  }
}

/** One run at a time per domain: `<dir>/<domain>.lock`, created exclusively, removed by `release`. */
export async function acquireLock(dir: string, domain: string): Promise<{ readonly file: string; release(): Promise<void> }> {
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `${domain}.lock`);
  let handle;
  try {
    handle = await fsp.open(file, 'wx', 0o600);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') throw new Error(`another domain-day run holds ${file}; delete it if no run is active`);
    throw e;
  }
  await handle.writeFile(`${process.pid}\n`);
  await handle.close();
  return { file, release: () => fsp.rm(file, { force: true }) };
}
