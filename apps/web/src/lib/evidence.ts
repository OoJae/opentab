/**
 * Run records and how the page and the server name them. A run record is an `opentab-evidence/v1`
 * bundle the golden-path runner writes to e2e/runs as `<id>.json`, where the id is
 * `YYYY-MM-DD-golden-path-HHMMSSZ` (the default path) or `YYYY-MM-DD-golden-path-extended-HHMMSSZ`
 * (a run with optional legs). The server serves them from one directory (server/evidence.ts):
 *
 *   GET /evidence/latest.json   the newest default-path record
 *   GET /evidence/index.json    every record, newest first ({@link EvidenceIndex})
 *   GET /evidence/<id>.json     one record by id
 *
 * Only ids that match {@link EVIDENCE_ID} exist, so a request can never name another file. The
 * page opens a record at `/verify/<id>`.
 */
import { z } from 'zod';

/** The golden-path runner's run ids (e2e/testnet/src/evidence.ts `runIdFor`). */
export const EVIDENCE_ID = /^(\d{4}-\d{2}-\d{2})-golden-path-(extended-)?(\d{6})Z$/;

export const EVIDENCE_INDEX_FORMAT = 'opentab-evidence-index/v1';

export type EvidenceKind = 'default' | 'extended';

export function isEvidenceId(id: string): boolean {
  return EVIDENCE_ID.test(id);
}

/** Whether a run id names a default-path run or one with optional legs. Call with a valid id. */
export function evidenceKind(id: string): EvidenceKind {
  return EVIDENCE_ID.exec(id)?.[2] === undefined ? 'default' : 'extended';
}

/** Newest first, by the run's date and time (the id's kind part is not part of the order). */
export function newestFirst(a: string, b: string): number {
  const at = (id: string): string => {
    const m = EVIDENCE_ID.exec(id);
    return m === null ? '' : `${m[1]}T${m[3]}`;
  };
  const ka = at(a);
  const kb = at(b);
  if (ka !== kb) return ka < kb ? 1 : -1;
  return a < b ? 1 : a > b ? -1 : 0;
}

const evidenceIdSchema = z.string().max(64).refine(isEvidenceId, 'a run record id');

export const evidenceIndexSchema = z.strictObject({
  format: z.literal(EVIDENCE_INDEX_FORMAT),
  /** The newest default-path record (what `latest.json` serves), or null when there is none. */
  latest: evidenceIdSchema.nullable(),
  records: z
    .array(
      z.strictObject({
        id: evidenceIdSchema,
        kind: z.enum(['default', 'extended']),
        bytes: z.number().int().min(0),
      }),
    )
    .max(10_000),
});
export type EvidenceIndex = z.infer<typeof evidenceIndexSchema>;

/** The directory part of the configured evidence location (`/evidence/latest.json` → `/evidence/`). */
export function evidenceBase(evidenceUrl: string): string {
  return evidenceUrl.slice(0, evidenceUrl.lastIndexOf('/') + 1);
}

/** Where the record list lives, next to the configured bundle. */
export function evidenceIndexUrl(evidenceUrl: string): string {
  return `${evidenceBase(evidenceUrl)}index.json`;
}

/** Where one record lives, next to the configured bundle. Throws for anything but a run id. */
export function evidenceRecordUrl(evidenceUrl: string, id: string): string {
  if (!isEvidenceId(id)) throw new TypeError('not a run record id');
  return `${evidenceBase(evidenceUrl)}${id}.json`;
}
