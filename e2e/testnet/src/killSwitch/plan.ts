/**
 * The kill switch on testnet (kill-switch.ts; see e2e/testnet/README.md, "Kill switch"): the pure
 * parts. The arguments, the run's line and tab, the lines a run must never close, the check that
 * the line it closes is the one it opened, the refusal the tab-gate must answer once the line is
 * closed (derived from what `check_spend` answers on chain), the nightly check, the lines of
 * `opentab watch` that belong to the run, the dry run's report and the run state. Nothing here
 * talks to a chain, a service or a key.
 */
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import {
  accountAddressToBase58,
  type AgentView,
  decodeVoucherV1,
  externalKeyIdEqual,
  type ExternalKeyId,
  fromHex,
  type LineView,
  type Registration,
  SPEND_NOGO_REASONS,
  type SpendDecision,
  toHex,
} from '@opentab/codec';
import { z } from 'zod';
import { ACCOUNTS, BUYER, CCD, type LineTerms, PRICE, SELLERS } from '../config.js';
import type { CiRecord } from '../record.js';

export const USAGE = 'usage: kill-switch.ts [--execute]   (without --execute: a dry run that reads the chain only, and signs and sends nothing)';

export interface KillSwitchArgs {
  readonly execute: boolean;
}

/** The parsed arguments, or null when they are not valid (no positionals, no other flag). */
export function parseKillSwitchArgs(argv: readonly string[]): KillSwitchArgs | null {
  try {
    const { values } = parseArgs({ args: [...argv], options: { execute: { type: 'boolean', default: false } }, strict: true, allowPositionals: false });
    return { execute: values.execute === true };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------------------------
// The run's line and tab

/**
 * The fresh line's terms: small, and valid 3 hours. That is less than the 6 hours the golden path
 * wants left on a line (`LINE_TERMS.minRemainingMs`), so no golden-path run, the nightly included,
 * ever takes this line for its own, even if a run stopped before closing it; a local golden-path
 * run that opens a line closes it as stale.
 */
export const KS_LINE_TERMS: LineTerms = {
  lineLimit: 2n * CCD,
  perSellerMax: 1n * CCD,
  maxCycleMs: 86_400_000n,
  validForMs: 3n * 3_600_000n,
  // Never reused: every run opens its own line.
  minRemainingMs: 0n,
};

/** The tab with CI seller 1: one-hour cycle, so its settlement is on time; three paid calls before the close. */
export const KS_TAB = { limit: 1n * CCD, cycleMs: 3_600_000n, maxLanes: 2, calls: 3 } as const;

/** The seller of the run's tab (docs/deployments/testnet-ci.json). */
export const KS_SELLER = SELLERS[0];

/** The run's line spec: agent 1307 of CI_OWNER, its `ci-probe` session key (as line 0), {@link KS_LINE_TERMS}. */
export const KS_LINE_SPEC = { buyerToken: BUYER.token, owner: 'CI_OWNER' as const, sessionPublicKey: BUYER.sessionPublicKey, terms: KS_LINE_TERMS };

/**
 * Lines no run may close, whatever else holds: line 0, the CI line the nightly uses, and lines 3, 4
 * and 5, Scout's and the staged agents' lines (docs/decisions.md). The line the CI record names and
 * the optional legs' lines are added from the record ({@link protectedLines}).
 */
export const PROTECTED_LINES: readonly bigint[] = [0n, 3n, 4n, 5n];

/** {@link PROTECTED_LINES} with every line docs/deployments/testnet-ci.json records. */
export function protectedLines(record: CiRecord | null): bigint[] {
  const ids = new Set<bigint>(PROTECTED_LINES);
  if (record !== null && record.line !== null) ids.add(BigInt(record.line.lineId));
  for (const l of record?.extraLines ?? []) ids.add(BigInt(l.lineId));
  return [...ids].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * Why the run must not close `lineId`, or null: it must be the line this run's own openLine logged,
 * outside {@link protectedLines}, and on chain an Active CI line of agent 1307 and CI_OWNER that
 * pins the `ci-probe` key with the run's terms.
 */
export function closeLineProblem(o: {
  readonly lineId: bigint;
  /** The line id this run's openLine logged (LineOpened), or null when it opened none. */
  readonly openedByRun: bigint | null;
  readonly protectedIds: readonly bigint[];
  readonly line: LineView | null;
}): string | null {
  if (o.openedByRun === null || o.lineId !== o.openedByRun) return `line ${o.lineId} is not the line this run opened${o.openedByRun === null ? '' : ` (${o.openedByRun})`}`;
  if (o.protectedIds.includes(o.lineId)) return `line ${o.lineId} is protected (${o.protectedIds.join(', ')}): a run never closes it`;
  const l = o.line;
  if (l === null) return `line ${o.lineId} does not exist`;
  if (l.status !== 'Active') return `line ${o.lineId} is ${l.status}`;
  if (!l.ci) return `line ${o.lineId} is not a CI line`;
  if (l.buyerToken !== BUYER.token || accountAddressToBase58(l.owner) !== ACCOUNTS.CI_OWNER) return `line ${o.lineId} is not agent ${BUYER.token}'s line of CI_OWNER`;
  if (toHex(l.sessionKey.publicKey) !== BUYER.sessionPublicKey) return `line ${o.lineId} does not pin the ci-probe key`;
  if (l.lineLimit !== KS_LINE_TERMS.lineLimit || l.perSellerMax !== KS_LINE_TERMS.perSellerMax) return `line ${o.lineId} does not have the run's terms`;
  return null;
}

// ---------------------------------------------------------------------------------------------
// The refusal

/** `OwnerDefaulted` -> `owner_defaulted` (the seller SDK's error code of a check_spend NoGo). */
export function noGoCode(reason: string): string {
  return reason.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
}

/** The answer tab-gate gives a paid call when `check_spend` answers NoGo: 403 with the reason's code (seller SDK `noGoError`). */
export interface ExpectedRefusal {
  readonly status: 403;
  readonly error: string;
  readonly reason: string;
  readonly reasonCode: number;
}

/**
 * What the gate must answer a paid call on the tab, given `check_spend` on chain for it, or null
 * when the chain answers Go. After closeLine, an open tab has a close request (closeLine stops new
 * credit on every tab it leaves open), so `check_spend` answers TabNotActive (1) before it reaches
 * the line's LineNotActive (2); the gate's own check on `close_requested_at` gives the same answer.
 */
export function expectedRefusal(decision: SpendDecision): ExpectedRefusal | null {
  if (decision.go) return null;
  const code = Number(Object.entries(SPEND_NOGO_REASONS).find(([, name]) => name === decision.reason)?.[0]);
  return { status: 403, error: noGoCode(decision.reason), reason: decision.reason, reasonCode: code };
}

/** What the gate answered a paid call: its status and JSON body (null when it was not JSON). */
export interface ObservedAnswer {
  readonly status: number;
  readonly body: Readonly<Record<string, unknown>> | null;
}

/** Where the gate's answer differs from the refusal `check_spend` implies (empty when it matches). */
export function refusalProblems(observed: ObservedAnswer, expected: ExpectedRefusal | null): string[] {
  if (expected === null) return ['check_spend answers Go on chain: the close stopped nothing'];
  const out: string[] = [];
  if (observed.status !== expected.status) out.push(`status ${observed.status}, expected ${expected.status}`);
  const b = observed.body;
  if (b === null) return [...out, 'the answer is not a JSON body'];
  if (b['error'] !== expected.error) out.push(`error ${JSON.stringify(b['error'])}, expected ${JSON.stringify(expected.error)}`);
  if (b['reason'] !== expected.reason) out.push(`reason ${JSON.stringify(b['reason'])}, expected ${JSON.stringify(expected.reason)}`);
  if (b['reasonCode'] !== expected.reasonCode) out.push(`reasonCode ${JSON.stringify(b['reasonCode'])}, expected ${expected.reasonCode}`);
  return out;
}

/** The `issued_at` (ms) of the voucher an x402 `PAYMENT-SIGNATURE` header carries, or null when it carries none. */
export function voucherIssuedAtOf(paymentSignature: string | null): bigint | null {
  if (paymentSignature === null) return null;
  try {
    const sig = JSON.parse(Buffer.from(paymentSignature, 'base64').toString('utf8')) as { payload?: { voucher?: unknown } };
    const voucher = sig.payload?.voucher;
    return typeof voucher === 'string' && /^(?:[0-9a-f]{2})+$/.test(voucher) ? decodeVoucherV1(fromHex(voucher)).issuedAt : null;
  } catch {
    return null;
  }
}

/** Checks passed and failed in a verify report, over it and every nested report (a demo bundle's items). */
export function checkCounts(r: { readonly checks: readonly { readonly ok: boolean }[]; readonly children: readonly unknown[] }): { passed: number; failed: number } {
  let passed = 0;
  let failed = 0;
  for (const c of r.checks) if (c.ok) passed++;
  else failed++;
  for (const child of r.children) {
    const n = checkCounts(child as typeof r);
    passed += n.passed;
    failed += n.failed;
  }
  return { passed, failed };
}

/** The JSON object of a response body, or null when it is not one. */
export function jsonObjectOf(text: string): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(text);
    return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------------------------
// The nightly

/** One workflow run as `gh run list --json databaseId,status,createdAt,event` lists it. */
const ghRunSchema = z.object({ databaseId: z.number(), status: z.string(), createdAt: z.string().optional(), event: z.string().optional() });

/**
 * The nightly-testnet runs that have not completed, from the JSON `gh run list --workflow
 * nightly-testnet.yml --json databaseId,status,createdAt,event` printed; throws when it is not that.
 */
export function activeNightlies(ghJson: string): { readonly id: number; readonly status: string }[] {
  const runs = z.array(ghRunSchema).parse(JSON.parse(ghJson));
  return runs.filter((r) => r.status !== 'completed').map((r) => ({ id: r.databaseId, status: r.status }));
}

// ---------------------------------------------------------------------------------------------
// opentab watch

/** A line `opentab watch` prints for an event: `<ISO time>  <text>  <CCDExplorer link>`. */
const WATCH_EVENT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z {2}.+ {2}https:\/\/ccdexplorer\.io\/testnet\/transaction\/[0-9a-f]{64}$/;

/** The event lines of `opentab watch` that name the run's line or tab, in the order printed. */
export function watchEventsOf(lines: readonly string[], lineId: bigint, tabId: bigint | null): string[] {
  const line = new RegExp(`(^|\\s|\\()line ${lineId}(\\)|:|\\s|$)`);
  const tab = tabId === null ? null : new RegExp(`(^|\\s)tab ${tabId}(\\s|:|$)`);
  return lines.filter((l) => WATCH_EVENT.test(l) && (line.test(l) || (tab !== null && tab.test(l))));
}

/** The watch line of the run's LineClosed (`line <id> closed: ...` with the closeLine's link), or null. */
export function watchLineClosed(lines: readonly string[], lineId: bigint, closeTx: string): string | null {
  return lines.find((l) => WATCH_EVENT.test(l) && l.includes(`  line ${lineId} closed:`) && l.endsWith(`/transaction/${closeTx}`)) ?? null;
}

// ---------------------------------------------------------------------------------------------
// The dry run's report

/** Why agent 1307 cannot be the buyer, or null: Active, owned by CI_OWNER, agentWallet CI_WALLET. */
export function buyerAgentProblem(agent: AgentView | null): string | null {
  if (agent === null || agent.status !== 'Active') return `agent ${BUYER.token} is not Active`;
  if (accountAddressToBase58(agent.ownerAccount) !== BUYER.owner) return `agent ${BUYER.token} is not owned by CI_OWNER`;
  if (agent.agentWallet === null || accountAddressToBase58(agent.agentWallet) !== BUYER.wallet) return `agent ${BUYER.token}'s agentWallet is not CI_WALLET`;
  return null;
}

/** Why the `ci-probe` session key cannot sign for a new line of CI_OWNER, or null: CIS-8 holds it Active for CI_OWNER, as this key id. */
export function probeKeyProblem(reg: Registration | null, keyId: ExternalKeyId): string | null {
  if (reg === null) return 'the ci-probe session key is not registered in CIS-8';
  if (!externalKeyIdEqual(reg.externalKey, keyId)) return 'CIS-8 holds the ci-probe session key under another form of the key';
  if (reg.status !== 'Active') return 'the ci-probe session key is revoked in CIS-8';
  if (accountAddressToBase58(reg.owner) !== ACCOUNTS.CI_OWNER) return 'the ci-probe session key is bound to another account than CI_OWNER';
  return null;
}

/**
 * Why the bureau would refuse the run's openLine, or why its tab would be refused, or null: a
 * flagged owner (openLine `Flagged`, and sellers refuse its handshakes with `owner_defaulted`), and
 * every credential of the owner must outlast the new line (`PolicyValidity`).
 */
export function ownerProblem(o: { readonly flagged: boolean; readonly openDefaults: number; readonly expiries: readonly bigint[]; readonly validUntil: bigint }): string | null {
  const day = (ms: bigint): string => new Date(Number(ms)).toISOString().slice(0, 10);
  if (o.flagged || o.openDefaults > 0) return `CI_OWNER is ${o.flagged ? 'flagged' : 'not flagged'} with ${o.openDefaults} open default(s): cure it first (e2e/testnet/README.md)`;
  if (o.expiries.length === 0) return 'CI_OWNER has no credential on chain; the bureau would refuse openLine';
  const first = o.expiries.reduce((m, e) => (e < m ? e : m));
  if (first <= o.validUntil) return `a credential of CI_OWNER expires ${day(first)}, before the new line would (${day(o.validUntil)}); the bureau would refuse openLine (PolicyValidity)`;
  return null;
}

/** Everything the dry run read, for {@link killSwitchReadiness}. */
export interface KillSwitchSurvey {
  readonly ci: boolean;
  /** Nightly runs not completed (from gh), or why gh could not tell. */
  readonly nightly: { readonly active: readonly { readonly id: number; readonly status: string }[] } | { readonly error: string };
  readonly buyerProblem: string | null;
  readonly keyProblem: string | null;
  readonly sellerProblem: string | null;
  readonly ownerProblem: string | null;
  /** The id the next openLine gets (lines are numbered from 0 and never deleted). */
  readonly nextLineId: bigint;
  readonly protectedIds: readonly bigint[];
  readonly files: readonly { readonly what: string; readonly file: string; readonly exists: boolean }[];
  readonly balances: readonly { readonly name: string; readonly balance: bigint; readonly min: bigint; readonly forWhat: string }[];
}

const ccdText = (micro: bigint): string => `${micro / CCD}.${(micro % CCD).toString().padStart(6, '0')}`;

/** What would stop an `--execute` run (blockers) and what it would do (notes). */
export function killSwitchReadiness(s: KillSwitchSurvey): { readonly blockers: string[]; readonly notes: string[] } {
  const blockers: string[] = [];
  const notes: string[] = [];
  if (s.ci) blockers.push('the kill switch runs locally only: CI holds no CI_OWNER key');
  if ('error' in s.nightly) blockers.push(`cannot tell whether a nightly-testnet run is going (gh run list: ${s.nightly.error}); a run must not overlap it`);
  else if (s.nightly.active.length > 0) blockers.push(`a nightly-testnet run is going (${s.nightly.active.map((r) => `${r.id} ${r.status}`).join(', ')}); wait until it ends`);
  else notes.push('no nightly-testnet run is going (gh run list)');
  for (const p of [s.buyerProblem, s.keyProblem, s.ownerProblem]) if (p !== null) blockers.push(p);
  if (s.buyerProblem === null) notes.push(`agent ${BUYER.token} is Active, owned by CI_OWNER, with agentWallet CI_WALLET`);
  if (s.keyProblem === null) notes.push(`the ci-probe session key ${BUYER.sessionPublicKey.slice(0, 8)}… is bound Active to CI_OWNER in CIS-8`);
  if (s.ownerProblem === null) notes.push('CI_OWNER is not flagged, has no open default, and its credentials outlast the new line');
  if (s.sellerProblem !== null) blockers.push(`${KS_SELLER.slug}: ${s.sellerProblem}`);
  else notes.push(`${KS_SELLER.slug} is registered with the bureau as recorded`);
  if (s.protectedIds.includes(s.nextLineId)) blockers.push(`the next line id ${s.nextLineId} is a protected line id; the chain is not what the run expects`);
  notes.push(
    `--execute would open line ${s.nextLineId} (or the next free id) for agent ${BUYER.token} from CI_OWNER, attested by the CI attestor (${ccdText(KS_LINE_TERMS.lineLimit)} CCD, ` +
      `${ccdText(KS_LINE_TERMS.perSellerMax)} CCD per seller, valid ${KS_LINE_TERMS.validForMs / 3_600_000n} hours), open a ${ccdText(KS_TAB.limit)} CCD tab with ${KS_SELLER.slug}, ` +
      `pay ${KS_TAB.calls} calls of ${ccdText(PRICE)} CCD, close the line through the facilitator's /sponsor/build as the web app's /close page does, ` +
      'make one more paid call (it must be refused), settle the tab, close it by seller 1\'s wallet, and verify the record',
  );
  notes.push(`lines a run never closes: ${s.protectedIds.join(', ')}; it closes only the line its own openLine logged`);
  for (const f of s.files) {
    if (f.exists) notes.push(`${f.what}: ${f.file} exists (not opened)`);
    else blockers.push(`${f.what}: ${f.file} is missing`);
  }
  for (const b of s.balances) {
    const text = `${b.name} holds ${ccdText(b.balance)} CCD (${b.forWhat}; at least ${ccdText(b.min)} CCD)`;
    if (b.balance < b.min) blockers.push(text);
    else notes.push(text);
  }
  return { blockers, notes };
}

/** Each sender's estimate: a bureau transaction costs about 15 to 50 CCD in fees at testnet rates (README "Duration and cost"). */
export const FEE_ESTIMATE = 50n * CCD;

/** `YYYY-MM-DD-kill-switch-HHMMSSZ`: the date leads the file name. */
export function killSwitchRunIdFor(at: Date): string {
  const iso = at.toISOString();
  return `${iso.slice(0, 10)}-kill-switch-${iso.slice(11, 19).replace(/:/g, '')}Z`;
}

// ---------------------------------------------------------------------------------------------
// The run state (public values only): <GP_STATE_DIR>/kill-switch/<runId>.json

export const KS_STATE_FORMAT = 'opentab-kill-switch-state/v1';

const hex32 = z.string().regex(/^[0-9a-f]{64}$/);
const decimalId = z.string().regex(/^(0|[1-9][0-9]{0,19})$/);

export const killSwitchStateSchema = z
  .object({
    format: z.literal(KS_STATE_FORMAT),
    runId: z.string().max(64),
    lineId: decimalId.nullable(),
    tabId: decimalId.nullable(),
    /** Every transaction the run sent, in order, as soon as its hash is known. */
    txs: z.array(z.object({ kind: z.string().max(32), hash: hex32 }).strict()).max(32),
    /** Where the run stopped, when it failed. */
    failed: z.string().max(2_000).nullable(),
    updatedAt: z.string().max(64),
  })
  .strict();
export type KillSwitchState = z.infer<typeof killSwitchStateSchema>;

/** Writes the state (validated) atomically, 0600 in a 0700 directory. */
export async function writeKillSwitchState(file: string, state: KillSwitchState): Promise<void> {
  const body = `${JSON.stringify(killSwitchStateSchema.parse(state), null, 2)}\n`;
  await fsp.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.tmp`);
  await fsp.writeFile(tmp, body, { encoding: 'utf8', mode: 0o600 });
  await fsp.rename(tmp, file);
}
