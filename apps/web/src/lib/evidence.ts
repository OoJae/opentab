/**
 * Run records and how the page and the server name them. A run record is an `opentab-evidence/v1`
 * bundle in e2e/runs as `<id>.json`, where the id is
 *
 * - `YYYY-MM-DD-golden-path-HHMMSSZ`: the CI golden path's default path (e2e/testnet);
 * - `YYYY-MM-DD-golden-path-extended-HHMMSSZ`: a golden-path run with optional legs;
 * - `YYYY-MM-DD-hosted-HHMMSSZ`: the hosted agents' own activity, not CI, built from transaction
 *   hashes by scripts/evidence/hosted-bundle.ts (the time is its newest transaction's);
 * - `YYYY-MM-DD-notary-repair-HHMMSSZ`: a CI agent's badge repair bought from the hosted Notary and
 *   pinned with setAgentURI (e2e/testnet/notary-repair.ts);
 * - `YYYY-MM-DD-contract-ops-HHMMSSZ`: a CI run of the bureau entrypoints the golden path does not
 *   call (closeLine, pruneExpired, raiseLimit, closeTab; e2e/testnet/contract-ops.ts), on CI
 *   accounts and lines only;
 * - `YYYY-MM-DD-evm-line-HHMMSSZ`: the CI line whose session key is an EVM key (spec §1.2): tabs on
 *   EIP-191 vouchers, a settlement, a default proven from EVM-signed vouchers and its cure
 *   (e2e/testnet/evm-line.ts), on CI accounts only;
 * - `YYYY-MM-DD-kill-switch-HHMMSSZ`: the owner's closeLine on a fresh CI line with an open tab, the
 *   next paid call refused, and the tab still settled (e2e/testnet/kill-switch.ts), on CI accounts only.
 *
 * A partial record (`<id>-partial.json`, a run that stopped part way) is not a run id, so it is
 * never listed or served.
 *
 * The server serves them from one directory (server/evidence.ts):
 *
 *   GET /evidence/latest.json   the newest hosted record, else the newest default-path record
 *   GET /evidence/index.json    every record, newest first ({@link EvidenceIndex})
 *   GET /evidence/<id>.json     one record by id
 *
 * Only ids that match {@link EVIDENCE_ID} exist, so a request can never name another file. The
 * page opens a record at `/verify/<id>`.
 */
import { z } from 'zod';

/**
 * Run ids: the golden-path runner's (e2e/testnet/src/evidence.ts `runIdFor`), the hosted records'
 * (e2e/testnet/src/hosted.ts `hostedRunId`), the repair runner's (e2e/testnet/src/notaryRepair)
 * the contract-ops runner's (e2e/testnet/src/contractOps/plan.ts `opsRunIdFor`), the EVM line's
 * (e2e/testnet/src/evmLine/plan.ts `evmRunIdFor`) and the kill switch's (e2e/testnet/src/killSwitch).
 * Groups: 1 date, 2 `extended-`, 3 `hosted`, 4 `notary-repair`, 5 `contract-ops`, 6 `evm-line`,
 * 7 `kill-switch`, 8 time.
 */
export const EVIDENCE_ID = /^(\d{4}-\d{2}-\d{2})-(?:golden-path-(extended-)?|(hosted)-|(notary-repair)-|(contract-ops)-|(evm-line)-|(kill-switch)-)(\d{6})Z$/;

export const EVIDENCE_INDEX_FORMAT = 'opentab-evidence-index/v1';

export const EVIDENCE_KINDS = ['default', 'extended', 'hosted', 'repair', 'ops', 'evm', 'kill'] as const;
export type EvidenceKind = (typeof EVIDENCE_KINDS)[number];

export function isEvidenceId(id: string): boolean {
  return EVIDENCE_ID.test(id);
}

/** Whether a run id names a default-path run, one with optional legs, hosted activity, a badge repair, contract operations, the EVM line or the kill switch. Call with a valid id. */
export function evidenceKind(id: string): EvidenceKind {
  const m = EVIDENCE_ID.exec(id);
  if (m?.[3] !== undefined) return 'hosted';
  if (m?.[4] !== undefined) return 'repair';
  if (m?.[5] !== undefined) return 'ops';
  if (m?.[6] !== undefined) return 'evm';
  if (m?.[7] !== undefined) return 'kill';
  return m?.[2] === undefined ? 'default' : 'extended';
}

/**
 * The record `latest.json` serves: the newest hosted record, the activity of the deployed agents,
 * else the newest default-path record (what the nightly workflow verifies). Never an extended one.
 * `ids` must be newest first.
 */
export function latestOf(ids: readonly string[]): string | null {
  return ids.find((id) => evidenceKind(id) === 'hosted') ?? ids.find((id) => evidenceKind(id) === 'default') ?? null;
}

/** Newest first, by the run's date and time (the id's kind part is not part of the order). */
export function newestFirst(a: string, b: string): number {
  const at = (id: string): string => {
    const m = EVIDENCE_ID.exec(id);
    return m === null ? '' : `${m[1]}T${m[8]}`;
  };
  const ka = at(a);
  const kb = at(b);
  if (ka !== kb) return ka < kb ? 1 : -1;
  return a < b ? 1 : a > b ? -1 : 0;
}

const evidenceIdSchema = z.string().max(64).refine(isEvidenceId, 'a run record id');

export const evidenceIndexSchema = z.strictObject({
  format: z.literal(EVIDENCE_INDEX_FORMAT),
  /** What `latest.json` serves ({@link latestOf}), or null when there is no such record. */
  latest: evidenceIdSchema.nullable(),
  records: z
    .array(
      z.strictObject({
        id: evidenceIdSchema,
        kind: z.enum(EVIDENCE_KINDS),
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
