/**
 * Report files. Under `<dir>/reports/<runId>/`:
 * - `report.json` (the canonical public report; its SHA-256 is the report hash) and `report.md`;
 * - `private/<owner>.json` and `.md`, one per owner, in a 0700 directory with 0600 files. They are
 *   never served or published by Scout; the operator shares each with its owner.
 * - `anchor.json` once the hash is anchored, and `anchor-sent.json` once an anchor transaction was
 *   sent (before its finalization is seen; a later attempt checks it before sending another).
 * `<dir>/reports/latest.json` points at the newest public report that met the quality bar
 * (`report/quality.ts`); a run below it is written but not promoted.
 */
import { chmod, mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises';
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

/** A run's `anchor.json`: the RegisterData transaction and the data it carries (`"OTRPT1" ‖ hash`). */
export interface ReportAnchor {
  readonly txHash: string;
  readonly dataHex: string;
}
const AnchorSchema = z.strictObject({ txHash: z.string().regex(/^[0-9a-f]{64}$/i), dataHex: z.string().regex(/^[0-9a-f]{76}$/i) });
/** A run's `anchor-sent.json`: an anchor transaction the node took, whose finalization was not seen yet. */
export interface SentReportAnchor extends ReportAnchor {
  /** When the transaction expires (ms since the epoch). */
  readonly expiresAt: number;
}
const SentAnchorSchema = AnchorSchema.extend({ expiresAt: z.number().int().nonnegative() });
/** `"OTRPT1"` in hex: the first 6 bytes of an anchor's data (report/anchor.ts `REPORT_ANCHOR_TAG`). */
const ANCHOR_TAG_HEX = toHex(new TextEncoder().encode('OTRPT1'));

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

  /**
   * Writes one run's public and private files and, unless `promote` is false (a run below the
   * quality bar), moves `latest.json` to it.
   */
  async save(runId: string, publicJson: Uint8Array, publicMarkdown: string, owners: readonly OwnerFiles[], opts: { readonly promote?: boolean } = {}): Promise<SavedReport> {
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
    if (opts.promote !== false) await atomicWrite(path.join(this.#root, 'latest.json'), `${JSON.stringify({ runId, hash: toHex(sha256(publicJson)) })}\n`, 0o644);
    return { dir, publicJson: publicJsonPath, publicMarkdown: publicMarkdownPath, privateDir, privateFiles: owners.length * 2 };
  }

  /** Records the anchor transaction of a run. */
  async saveAnchor(runId: string, anchor: { readonly txHash: string; readonly dataHex: string }): Promise<void> {
    await atomicWrite(path.join(this.#runDir(runId), 'anchor.json'), `${JSON.stringify(anchor)}\n`, 0o644);
  }

  /** Records an anchor transaction of a run that the node took, before its finalization is seen. */
  async saveAnchorSent(runId: string, sent: SentReportAnchor): Promise<void> {
    await atomicWrite(path.join(this.#runDir(runId), 'anchor-sent.json'), `${JSON.stringify(sent)}\n`, 0o644);
  }

  /** The last anchor transaction sent for a run, or null (none, unreadable, or not a run id). */
  async anchorSentOf(runId: string): Promise<SentReportAnchor | null> {
    if (!RUN_ID_RE.test(runId)) return null;
    try {
      const parsed = SentAnchorSchema.safeParse(JSON.parse(await readFile(path.join(this.#runDir(runId), 'anchor-sent.json'), 'utf8')));
      return parsed.success ? parsed.data : null;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT' || e instanceof SyntaxError) return null;
      throw e;
    }
  }

  /** The anchor of a run, or null when it was not anchored, its record is unreadable, or the run id is not a run id. */
  async anchorOf(runId: string): Promise<ReportAnchor | null> {
    if (!RUN_ID_RE.test(runId)) return null;
    let text: string;
    try {
      text = await readFile(path.join(this.#runDir(runId), 'anchor.json'), 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw e;
    }
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      return null;
    }
    const parsed = AnchorSchema.safeParse(json);
    return parsed.success ? parsed.data : null;
  }

  /**
   * A published run's public report: the latest one, or an earlier one whose hash was anchored
   * (anyone holding the anchor transaction can fetch the bytes it commits to). Null for any other
   * run id. The bytes are checked against the anchored hash.
   */
  async published(runId: string): Promise<(LatestReport & { readonly anchor: ReportAnchor | null }) | null> {
    if (!RUN_ID_RE.test(runId)) return null;
    const latest = await this.latest();
    if (latest !== null && latest.runId === runId) return { ...latest, anchor: await this.anchorOf(runId) };
    const anchor = await this.anchorOf(runId);
    if (anchor === null) return null;
    const dir = this.#runDir(runId);
    let json: Uint8Array;
    let markdown: string;
    try {
      json = new Uint8Array(await readFile(path.join(dir, 'report.json')));
      markdown = await readFile(path.join(dir, 'report.md'), 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw e;
    }
    const hash = toHex(sha256(json));
    if (anchor.dataHex.toLowerCase() !== `${ANCHOR_TAG_HEX}${hash}`) throw new Error(`report ${runId} does not match its anchor`);
    return { runId, hash, json, markdown, anchor };
  }

  /** The published runs (the latest and every anchored one), newest first. */
  async publishedRuns(limit = 100): Promise<{ readonly runId: string; readonly hash: string; readonly anchorTx: string | null }[]> {
    let names: string[];
    try {
      names = await readdir(this.#root);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw e;
    }
    const latest = await this.latest().catch(() => null);
    const out: { runId: string; hash: string; anchorTx: string | null }[] = [];
    for (const runId of names.filter((n) => RUN_ID_RE.test(n)).sort().reverse()) {
      if (out.length >= limit) break;
      const anchor = await this.anchorOf(runId).catch(() => null);
      const hash = anchor === null ? null : anchor.dataHex.toLowerCase().slice(ANCHOR_TAG_HEX.length);
      if (latest !== null && latest.runId === runId) out.push({ runId, hash: latest.hash, anchorTx: anchor?.txHash ?? null });
      else if (anchor !== null && hash !== null && /^[0-9a-f]{64}$/.test(hash)) out.push({ runId, hash, anchorTx: anchor.txHash });
    }
    return out;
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
