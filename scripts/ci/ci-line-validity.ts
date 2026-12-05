/**
 * How long the recorded CI line (docs/deployments/testnet-ci.json `line`) stays valid, so the
 * nightly says so before the golden path fails on an expired line:
 *
 *   node scripts/ci/ci-line-validity.ts [--record docs/deployments/testnet-ci.json] [--warn-days 14] [--min-days 1]
 *
 * Exit 0 while the line is valid for more than `--min-days` (default 1, the runner's own margin
 * is 6 hours); below `--warn-days` (default 14) it also prints a GitHub `::warning::`. Exit 1 when
 * it is valid for `--min-days` or less, with an `::error::` that names the fix: a local run of
 * `e2e/testnet/golden-path.ts --execute --renew-line` opens a new CI line valid 180 days
 * (e2e/testnet/src/config.ts LINE_TERMS), closes the old one and records the new one in
 * testnet-ci.json (a plain local run does the same once the recorded line is within 6 hours of its
 * expiry). CI never opens a line. Reads one file; no chain, no secret, no install (plain Node runs
 * it: Node built-ins and erasable TypeScript only).
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';

const DAY_MS = 86_400_000;

export interface LineValidity {
  readonly lineId: string;
  readonly validUntil: string;
  /** Whole and part days left (negative once expired). */
  readonly daysLeft: number;
  readonly level: 'ok' | 'warning' | 'error';
  readonly message: string;
}

/** The validity of the CI line in a testnet-ci.json record at `nowMs`. */
export function lineValidity(recordJson: string, nowMs: number, warnDays = 14, minDays = 1): LineValidity {
  const record = JSON.parse(recordJson) as { line?: { lineId?: unknown; validUntil?: unknown } };
  const lineId = record.line?.lineId;
  const validUntil = record.line?.validUntil;
  if (typeof lineId !== 'string' || typeof validUntil !== 'string' || Number.isNaN(Date.parse(validUntil))) {
    throw new Error('the record has no line.lineId and line.validUntil (an ISO 8601 instant)');
  }
  const daysLeft = (Date.parse(validUntil) - nowMs) / DAY_MS;
  const left = daysLeft <= 0 ? 'expired' : `valid for ${daysLeft.toFixed(1)} more days`;
  const fix =
    'Open a new CI line valid 180 days with a local run of `pnpm exec tsx e2e/testnet/golden-path.ts --execute --renew-line` (e2e/testnet/README.md, "Renewing the CI line"), then commit docs/deployments/testnet-ci.json.';
  if (daysLeft <= minDays) return { lineId, validUntil, daysLeft, level: 'error', message: `CI line ${lineId} (valid until ${validUntil}) is ${left}; the nightly golden path cannot run on it. ${fix}` };
  if (daysLeft <= warnDays) return { lineId, validUntil, daysLeft, level: 'warning', message: `CI line ${lineId} expires ${validUntil}: ${left}. ${fix}` };
  return { lineId, validUntil, daysLeft, level: 'ok', message: `CI line ${lineId} is ${left} (until ${validUntil})` };
}

async function main(): Promise<number> {
  const { values } = parseArgs({ options: { record: { type: 'string' }, 'warn-days': { type: 'string' }, 'min-days': { type: 'string' } }, strict: true });
  const file = values.record ?? path.resolve(import.meta.dirname, '..', '..', 'docs', 'deployments', 'testnet-ci.json');
  const v = lineValidity(await readFile(file, 'utf8'), Date.now(), Number(values['warn-days'] ?? '14'), Number(values['min-days'] ?? '1'));
  const annotation = v.level === 'ok' ? '' : process.env.GITHUB_ACTIONS === 'true' ? `::${v.level}::` : `${v.level.toUpperCase()}: `;
  process.stdout.write(`${annotation}${v.message}\n`);
  return v.level === 'error' ? 1 : 0;
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  process.exitCode = await main();
}
