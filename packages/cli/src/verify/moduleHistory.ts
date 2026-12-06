/**
 * Which module the testnet bureau ran at each block, from its deployment record
 * (docs/deployments/testnet.json). Browser-safe: it imports only the record and common.ts.
 *
 * The instance runs the module it was created with (`upgrades[0].from`, or `moduleRef` when it was
 * never upgraded), then the `to` of each entry of `upgrades`, oldest first, each from the block of
 * its `upgradeTx` on. `moduleRef` must be the last of them, and `previousModuleRefs` must list
 * exactly the ones before it; a record whose fields disagree is refused. The record names each
 * upgrade by its transaction, and `verifyBureauModule` (common.ts) finds that transaction on the
 * chain to learn its block and to see that it upgraded this bureau to that module. So an upgrade
 * needs nothing here: scripts/testnet/upgrade-bureau.ts appends it to `upgrades` and sets
 * `moduleRef`, and every transaction from its block on is checked against the new module.
 *
 * The note of each module says what build it is (for the builds this file knows) and the days it
 * ran, from `deployedAt` and each upgrade's `upgradedAt`.
 */
import deployment from '../../../../docs/deployments/testnet.json' with { type: 'json' };
import { CliError } from '../errors.js';
import type { BureauModuleHistory, ModuleRun } from './common.js';

/** The builds the testnet bureau has run, by module reference: what each is, for the report. */
const BUILDS: Readonly<Record<string, string>> = {
  ab406c91f7f46490222bea01101c9d0cc7185f01052bf08499300f263907d96d: 'the verifiable build that accepts EVM buyer keys (ccd-tab 0.8), with its source link',
  '1d75944dfd9882a0b8f3b6106f1718529b6ad5164ad5c53c5d883f7fe2730ab0': 'the verifiable build with its source link',
  '0e9c412788dad6453cf8b0a366e07c977608da2b6b3b780d229b38a6c6671229': 'the same verifiable build before its source link',
  cca64e76e757abc08a8b24c8f481a5a43253f4478ae04942457ea13fc421a93d: 'a host build with no build info, so not checkable as a verifiable build',
};

const REF = /^[0-9a-f]{64}$/;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;

/** The day of an ISO time, `26 Nov 2026`; null when it is not a time. */
function day(iso: unknown): { d: number; m: string; y: number } | null {
  if (typeof iso !== 'string') return null;
  const t = new Date(iso);
  return Number.isNaN(t.getTime()) ? null : { d: t.getUTCDate(), m: MONTHS[t.getUTCMonth()]!, y: t.getUTCFullYear() };
}

/** `run since 26 Nov 2026`, `run from 20 to 26 Nov 2026`, `run from 28 Nov to 2 Dec 2026`; null without a start. */
function ran(from: unknown, to: unknown): string | null {
  const a = day(from);
  if (a === null) return null;
  const b = day(to);
  if (b === null) return `run since ${a.d} ${a.m} ${a.y}`;
  if (a.y !== b.y) return `run from ${a.d} ${a.m} ${a.y} to ${b.d} ${b.m} ${b.y}`;
  if (a.m !== b.m) return `run from ${a.d} ${a.m} to ${b.d} ${b.m} ${b.y}`;
  return `run from ${a.d} to ${b.d} ${b.m} ${b.y}`;
}

interface UpgradeEntry {
  readonly from: string;
  readonly to: string;
  readonly upgradeTx: string;
  readonly upgradedAt?: unknown;
}

/**
 * The module history of a bureau deployment record (the shape of docs/deployments/testnet.json),
 * named `source` in reports. Throws `bad_config` when the record does not say which module ran when.
 */
export function bureauModuleHistory(record: unknown, source: string): BureauModuleHistory {
  const bad = (why: string): CliError => new CliError('bad_config', `${source}: ${why}`);
  if (record === null || typeof record !== 'object') throw bad('not a deployment record');
  const r = record as { moduleRef?: unknown; previousModuleRefs?: unknown; upgrades?: unknown; deployedAt?: unknown };
  if (typeof r.moduleRef !== 'string' || !REF.test(r.moduleRef)) throw bad('moduleRef is not a module reference');
  const previous = r.previousModuleRefs ?? [];
  if (!Array.isArray(previous) || !previous.every((p): p is string => typeof p === 'string' && REF.test(p))) throw bad('previousModuleRefs is not a list of module references');
  const upgrades = r.upgrades ?? [];
  if (!Array.isArray(upgrades)) throw bad('upgrades is not a list');
  upgrades.forEach((u: unknown, i) => {
    const e = u as Partial<UpgradeEntry> | null;
    if (e === null || typeof e !== 'object' || ![e.from, e.to, e.upgradeTx].every((v) => typeof v === 'string' && REF.test(v))) {
      throw bad(`upgrades[${i}] needs from, to and upgradeTx (64 lowercase hex digits each)`);
    }
  });
  const entries = upgrades as UpgradeEntry[];
  const refs = [entries[0]?.from ?? r.moduleRef, ...entries.map((u) => u.to)];
  entries.forEach((u, i) => {
    if (u.from !== refs[i]) throw bad(`upgrades[${i}] starts from ${u.from}, but the instance ran ${refs[i]} before it`);
  });
  if (refs.at(-1) !== r.moduleRef) throw bad(`moduleRef ${r.moduleRef} is not the module of the last upgrade (${refs.at(-1)})`);
  if (new Set(entries.map((u) => u.upgradeTx)).size !== entries.length) throw bad('upgrades names one upgradeTx twice');
  const earlier = [...new Set(refs.slice(0, -1))].sort();
  if ([...new Set(previous)].sort().join() !== earlier.join()) throw bad(`previousModuleRefs does not list exactly the modules the upgrades replaced (${earlier.join(', ') || 'none'})`);
  const starts = [r.deployedAt, ...entries.map((u) => u.upgradedAt)];
  const runs: ModuleRun[] = refs.map((ref, i) => ({
    ref,
    upgradeTx: i === 0 ? null : entries[i - 1]!.upgradeTx,
    note: [BUILDS[ref], ran(starts[i], starts[i + 1])].filter((s): s is string => s !== undefined && s !== null).join(', ') || 'a module the deployment record lists',
  }));
  return { source, runs };
}

/**
 * The testnet bureau `<13064,0>`'s modules, as docs/deployments/testnet.json records them: the
 * per-block history `opentab verify` checks each bureau transaction against.
 */
export const TESTNET_BUREAU_HISTORY: BureauModuleHistory = bureauModuleHistory(deployment, 'docs/deployments/testnet.json');
