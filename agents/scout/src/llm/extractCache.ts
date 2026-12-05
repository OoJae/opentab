/**
 * Change-only extraction: a card whose bytes have not changed since an earlier run reuses that
 * run's RiskRecord instead of another Claude call. The key is the SHA-256 of the extraction's
 * version (its system prompt and card excerpt size), the agent token and the card bytes, so a new
 * prompt, another agent or any change to the card asks the model again. An entry older than
 * `maxAgeMs` (default 30 days) is asked again too, so a model update reaches every card in time.
 *
 * Entries live in `<OUTPUT_DIR>/extractions/<key>.json` (0600, in a 0700 directory): records hold
 * text from public cards only, but they stay on the private volume with the per-owner files.
 */
import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { concatBytes, sha256, toHex, utf8 } from '@opentab/codec';
import { z } from 'zod';
import { EXTRACT_CARD_BYTES, type RiskRecord, RiskRecordSchema } from './extract.js';
import { EXTRACT_SYSTEM } from './prompts.js';

/** Default age past which a cached record is extracted again. */
export const EXTRACTION_MAX_AGE_MS = 30 * 86_400_000;

/** Where extractions of unchanged cards are kept between runs. */
export interface ExtractionCache {
  /** The record saved under `key`, or null (none, too old, or unreadable). Never throws. */
  get(key: string): Promise<RiskRecord | null>;
  put(key: string, record: RiskRecord): Promise<void>;
}

/** Everything the extraction's answer depends on besides the card: changing any of it misses the cache. */
const VERSION = utf8(`scout.extract/1\n${EXTRACT_CARD_BYTES}\n${EXTRACT_SYSTEM}`);

/** The cache key of one agent's card (64 hex characters). */
export function extractionKey(token: bigint, card: Uint8Array): string {
  return toHex(sha256(concatBytes(sha256(VERSION), utf8(`\n${token}\n`), card)));
}

const KEY_RE = /^[0-9a-f]{64}$/;
const EntrySchema = z.strictObject({ version: z.literal(1), at: z.number().int().nonnegative(), record: RiskRecordSchema });

/** {@link ExtractionCache} in files under `<dir>/extractions`. */
export class FileExtractionCache implements ExtractionCache {
  readonly #dir: string;
  readonly #now: () => number;
  readonly #maxAgeMs: number;

  constructor(outputDir: string, opts: { readonly now?: () => number; readonly maxAgeMs?: number } = {}) {
    this.#dir = path.resolve(outputDir, 'extractions');
    this.#now = opts.now ?? Date.now;
    this.#maxAgeMs = opts.maxAgeMs ?? EXTRACTION_MAX_AGE_MS;
  }

  async get(key: string): Promise<RiskRecord | null> {
    if (!KEY_RE.test(key)) return null;
    try {
      const entry = EntrySchema.safeParse(JSON.parse(await readFile(path.join(this.#dir, `${key}.json`), 'utf8')));
      if (!entry.success || this.#now() - entry.data.at > this.#maxAgeMs) return null;
      return entry.data.record;
    } catch {
      return null;
    }
  }

  async put(key: string, record: RiskRecord): Promise<void> {
    if (!KEY_RE.test(key)) throw new TypeError('invalid extraction key');
    await mkdir(this.#dir, { recursive: true, mode: 0o700 });
    const file = path.join(this.#dir, `${key}.json`);
    const tmp = `${file}.${process.pid}.tmp`;
    try {
      await writeFile(tmp, `${JSON.stringify({ version: 1, at: this.#now(), record })}\n`, { mode: 0o600 });
      await chmod(tmp, 0o600);
      await rename(tmp, file);
    } catch (e) {
      await unlink(tmp).catch(() => undefined);
      throw e;
    }
  }
}
