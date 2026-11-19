/**
 * Report files. Under `<dir>/reports/<runId>/`:
 * - `report.json` (the canonical public report; its SHA-256 is the report hash) and `report.md`;
 * - `private/<owner>.json` and `.md`, one per owner, in a 0700 directory with 0600 files. They are
 *   never served or published by Scout; the operator shares each with its owner.
 * - `anchor.json` once the hash is anchored.
 * `<dir>/reports/latest.json` points at the newest public report.
 */
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { sha256, toHex } from '@opentab/codec';
import { z } from 'zod';

const RUN_ID_RE = /^[0-9]{8}T[0-9]{6}Z-[0-9a-f]{6}$/;
const ACCOUNT_RE = /^[1-9A-HJ-NP-Za-km-z]{50}$/;

export interface OwnerFiles {
  readonly owner: string;
  readonly json: Uint8Array;
  readonly markdown: string;
}

export interface SavedReport {
  readonly dir: string;
  readonly publicJson: string;
  readonly publicMarkdown: string;
  readonly privateDir: string;
  readonly privateFiles: number;
}

export interface LatestReport {
  readonly runId: string;
  readonly hash: string;
  /** The canonical public report bytes. */
  readonly json: Uint8Array;
  readonly markdown: string;
}

const LatestSchema = z.strictObject({ runId: z.string().regex(RUN_ID_RE), hash: z.string().regex(/^[0-9a-f]{64}$/) });

async function atomicWrite(file: string, data: string | Uint8Array, mode: number): Promise<void> {
  const tmp = `${file}.tmp`;
  await writeFile(tmp, data, { mode });
  await chmod(tmp, mode);
  await rename(tmp, file);
}

export class FileReportStore {
  readonly #root: string;

  constructor(outputDir: string) {
    this.#root = path.resolve(outputDir, 'reports');
  }

  #runDir(runId: string): string {
    if (!RUN_ID_RE.test(runId)) throw new TypeError('invalid run id');
    return path.join(this.#root, runId);
  }

  /** Writes one run's public and private files and moves `latest.json` to it. */
  async save(runId: string, publicJson: Uint8Array, publicMarkdown: string, owners: readonly OwnerFiles[]): Promise<SavedReport> {
    const dir = this.#runDir(runId);
    const privateDir = path.join(dir, 'private');
    await mkdir(dir, { recursive: true, mode: 0o755 });
    await mkdir(privateDir, { recursive: true, mode: 0o700 });
    await chmod(privateDir, 0o700);
    for (const o of owners) {
      if (!ACCOUNT_RE.test(o.owner)) throw new TypeError('owner file names must be base58 account addresses');
      await atomicWrite(path.join(privateDir, `${o.owner}.json`), o.json, 0o600);
      await atomicWrite(path.join(privateDir, `${o.owner}.md`), o.markdown, 0o600);
    }
    const publicJsonPath = path.join(dir, 'report.json');
    const publicMarkdownPath = path.join(dir, 'report.md');
    await atomicWrite(publicJsonPath, publicJson, 0o644);
    await atomicWrite(publicMarkdownPath, publicMarkdown, 0o644);
    await atomicWrite(path.join(this.#root, 'latest.json'), `${JSON.stringify({ runId, hash: toHex(sha256(publicJson)) })}\n`, 0o644);
    return { dir, publicJson: publicJsonPath, publicMarkdown: publicMarkdownPath, privateDir, privateFiles: owners.length * 2 };
  }

  /** Records the anchor transaction of a run. */
  async saveAnchor(runId: string, anchor: { readonly txHash: string; readonly dataHex: string }): Promise<void> {
    await atomicWrite(path.join(this.#runDir(runId), 'anchor.json'), `${JSON.stringify(anchor)}\n`, 0o644);
  }

  /** The newest public report, or null when none was saved. The bytes are checked against the hash. */
  async latest(): Promise<LatestReport | null> {
    let pointer;
    try {
      pointer = LatestSchema.parse(JSON.parse(await readFile(path.join(this.#root, 'latest.json'), 'utf8')));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw e;
    }
    const dir = this.#runDir(pointer.runId);
    const json = new Uint8Array(await readFile(path.join(dir, 'report.json')));
    if (toHex(sha256(json)) !== pointer.hash) throw new Error(`report ${pointer.runId} does not match its hash`);
    return { runId: pointer.runId, hash: pointer.hash, json, markdown: await readFile(path.join(dir, 'report.md'), 'utf8') };
  }
}
