/**
 * The read-only preflight of the STAGED refusal drill (docs/runbooks/lapse-drill.md): Lapse-1
 * defaults on a Meter tab, the bureau flags its owner O3, and Lapse-3 (O3's second agent, on a line
 * of its own) is refused by Meter with 403 `owner_defaulted`; then Lapse-1 cures. Each phase says
 * whether the next step can run:
 *
 * - `start`: Lapse-3's line exists and shares Lapse-1's standing key, the owner is not flagged (Meter
 *   would refuse Lapse-1 itself otherwise), Meter's handshake would admit Lapse-1's line, the line has
 *   room with Meter for at least two calls, and Lapse-1's state file will open a fresh tab;
 * - `probe`: the owner is flagged, Lapse-1's drill tab is Defaulted, and Meter's handshake would
 *   refuse Lapse-3's line with OwnerDefaulted while the buyer client still lets the probe reach it;
 * - `cured`: the drill tab is Active again with its cure recorded, and the owner is not flagged.
 *
 * {@link gatherDrillFacts} makes the reads (node reads and HTTPS GETs only: nothing is signed or
 * sent); {@link drillChecks} evaluates them. `scripts/preflight.ts` wires both to testnet.
 */
import { type OpenTabPlan, type OpenTabReads, planOpenTab, readOpenTabFacts } from '@opentab/client';
import { type AgentView, bytesEqual, type ExternalKeyId, isFlagged, type LineView, type Registration, type Standing, type StandingKey, type TabView } from '@opentab/codec';
import { type LineSpendDecision, lineSpendDecision, linkedStandingKey } from '@opentab/handshake';
import { accountToBase58 } from '@opentab/registry';
import { type LapseStatus, LapseStatusSchema } from './app.js';
import { planDrillStart, previousTabToRead } from './drill.js';
import { INITIAL_STATE, type LapseState } from './state.js';

export type DrillPhase = 'start' | 'probe' | 'cured';
export const DRILL_PHASES: readonly DrillPhase[] = ['start', 'probe', 'cured'];

type Failed = { readonly error: string };
const failed = (x: unknown): x is Failed => typeof x === 'object' && x !== null && 'error' in x;

export interface LineFacts {
  readonly token: bigint;
  readonly lineId: bigint;
  readonly line: LineView | null;
  /** What a seller's handshake decides for the line before any tab (`lineSpendDecision`); null without a line. */
  readonly spend: LineSpendDecision | null;
  /** The room for a new tab with Meter (`planOpenTab`, the buyer client's own check), or why it was not computed. */
  readonly room: OpenTabPlan | Failed | null;
}

export interface DrillFacts {
  readonly nowMs: number;
  readonly meterToken: bigint;
  readonly lapse1: LineFacts;
  /** Null when Lapse-3 has no line (none named and none found). */
  readonly lapse3: LineFacts | null;
  /** `standingOf` Lapse-1's line standing key (O3's account at T0); null without the line. */
  readonly ownerStanding: Standing | null;
  /** Lapse-1's status page (its state file), or why it could not be read. */
  readonly status: LapseStatus | Failed;
  /** `tabOf` the status page's tab: null when it does not exist, undefined when the status names none. */
  readonly statusTab: TabView | null | undefined;
  /** The `DRILL_ID` the operator will set on `lapse` (phase start). */
  readonly nextDrillId: string | null;
  /** Meter's price per call (its 402 offer's `maxPricePerCall`), or why it could not be read. */
  readonly pricePerCall: bigint | Failed;
  /** P1 at Meter: the line owner's credential expiries; null when not read. */
  readonly ownerCredentialExpiries: readonly bigint[] | Failed | null;
  /** P1 at Meter: Lapse-1's badge recomputed; null when not read. */
  readonly lapse1Badge: { readonly valid: boolean; readonly issues: readonly string[] } | Failed | null;
}

export interface PreflightCheck {
  readonly id: string;
  readonly ok: boolean;
  readonly detail: string;
}

/** microCCD as CCD, e.g. `10 CCD`, `0.005 CCD`. */
export function ccd(micro: bigint): string {
  const whole = micro / 1_000_000n;
  const frac = micro % 1_000_000n;
  return frac === 0n ? `${whole} CCD` : `${whole}.${frac.toString().padStart(6, '0').replace(/0+$/, '')} CCD`;
}

const iso = (ms: bigint | number): string => new Date(Number(ms)).toISOString();

function sameKey(a: StandingKey, b: StandingKey): boolean {
  if (a.kind === 'account' && b.kind === 'account') return bytesEqual(a.account, b.account);
  if (a.kind === 'subject' && b.kind === 'subject') return bytesEqual(a.subjectKey, b.subjectKey);
  return false;
}

/** The standing keys a default on `line` flags, which are also the keys a seller reads for it. */
function standingKeysOf(line: LineView): StandingKey[] {
  const linked = linkedStandingKey(line);
  return linked === null ? [line.standingKey] : [line.standingKey, linked];
}

/** Whether a default on line `a` refuses line `b`: they share a standing key. */
export function sharesStanding(a: LineView, b: LineView): boolean {
  return standingKeysOf(a).some((k) => standingKeysOf(b).some((l) => sameKey(k, l)));
}

function lineCheck(id: string, who: string, f: LineFacts | null, nowMs: number): PreflightCheck {
  if (f === null) return { id, ok: false, detail: `${who} has no line: the owner opens one in Browser Wallet (consent) before the drill` };
  const l = f.line;
  if (l === null) return { id, ok: false, detail: `line ${f.lineId} does not exist` };
  const what = `line ${f.lineId}: ${l.status}, buyer ${l.buyerToken}, owner ${accountToBase58(l.owner)}, T${l.tier}, valid until ${iso(l.validUntil)}`;
  if (l.status !== 'Active') return { id, ok: false, detail: `${what}: not Active` };
  if (l.buyerToken !== f.token) return { id, ok: false, detail: `${what}: not ${who}'s (${f.token}) line` };
  if (BigInt(nowMs) >= l.validUntil) return { id, ok: false, detail: `${what}: expired` };
  return { id, ok: true, detail: what };
}

function roomCheck(id: string, f: LineFacts | null, purpose: string): PreflightCheck {
  if (f === null || f.room === null) return { id, ok: false, detail: 'no line to compute the room on' };
  if (failed(f.room)) return { id, ok: false, detail: `the room could not be computed: ${f.room.error}` };
  if (!f.room.ok) return { id, ok: false, detail: `${f.room.code}: ${f.room.message}` };
  const counted = f.room.counted.map((t) => `tab ${t.tabId} ${ccd(t.limit)}`).join(', ') || 'none';
  return { id, ok: true, detail: `${purpose}: opens at ${ccd(f.room.limit)} (room ${ccd(f.room.bounds.ceiling)}; tabs counted against Meter: ${counted})` };
}

function standingDetail(s: Standing, nowMs: number): string {
  const flagged = isFlagged(s, BigInt(nowMs));
  return `${flagged ? `flagged until ${iso(s.flagUntil)}` : 'not flagged'}, open defaults ${s.openDefaults}, defaults in total ${s.defaultsTotal}, k ${s.k}`;
}

/** Lapse-1's state as far as its status page shows it (what `planDrillStart` needs). */
function stateFromStatus(s: LapseStatus): LapseState {
  return { ...INITIAL_STATE, drillId: s.drillId ?? null, tabId: s.tabId, calls: s.calls, tripped: s.switchTripped, cureTx: s.cureTx, past: s.pastDrills ?? [] };
}

function freshTabCheck(f: DrillFacts): PreflightCheck {
  const id = 'lapse1-state-opens-fresh-tab';
  if (failed(f.status)) return { id, ok: false, detail: `Lapse-1's status could not be read: ${f.status.error}` };
  const state = stateFromStatus(f.status);
  const held = `the state file holds ${state.tabId === null ? 'no tab' : `tab ${state.tabId}`} (drill ${state.drillId ?? 'without id'}, ${state.calls} calls, switch ${state.tripped ? 'tripped' : 'not tripped'}, ${state.cureTx === null ? 'not cured' : 'cured'})`;
  if (previousTabToRead(state, f.nextDrillId) !== null && f.statusTab === undefined) return { id, ok: false, detail: `${held}, but its tab was not read` };
  const plan = planDrillStart(state, f.nextDrillId, f.statusTab, f.nowMs);
  switch (plan.kind) {
    case 'open':
      return { id, ok: true, detail: `${held}: RUN_ON_START=run opens a fresh tab` };
    case 'renew':
      return { id, ok: true, detail: `${held}: DRILL_ID=${f.nextDrillId} retires it and opens a fresh tab` };
    case 'attach':
      return {
        id,
        ok: false,
        detail: `${held}: RUN_ON_START=run would re-attach to it${f.nextDrillId === null ? '; name a new DRILL_ID (--drill-id) for this drill' : ''}`,
      };
    case 'refuse':
      return { id, ok: false, detail: `${held}: ${plan.message}` };
  }
}

function startChecks(f: DrillFacts): PreflightCheck[] {
  const out: PreflightCheck[] = [];
  const s = f.ownerStanding;
  const now = BigInt(f.nowMs);
  out.push(
    s === null
      ? { id: 'owner-not-flagged', ok: false, detail: 'no standing read (no Lapse-1 line)' }
      : {
          id: 'owner-not-flagged',
          ok: !isFlagged(s, now) && s.openDefaults === 0,
          detail: `${standingDetail(s, f.nowMs)}${isFlagged(s, now) ? ': Meter would refuse Lapse-1 itself' : s.openDefaults > 0 ? ': an earlier default is still open; cure it first' : ''}`,
        },
  );
  const spend = f.lapse1.spend;
  out.push({
    id: 'lapse1-line-admitted',
    ok: spend?.go === true,
    detail: spend === null ? 'no line' : spend.go ? "Meter's handshake admits the line (lineSpendDecision: go)" : `Meter's handshake would refuse the line: ${spend.reason}`,
  });
  out.push(roomCheck('lapse1-room', f.lapse1, 'Lapse-1 can open its drill tab with Meter'));
  out.push(freshTabCheck(f));
  const l3spend = f.lapse3?.spend ?? null;
  out.push({
    id: 'lapse3-line-admitted',
    ok: l3spend?.go === true,
    detail:
      l3spend === null
        ? 'no line'
        : l3spend.go
          ? 'today Meter would admit the line: only the flag will change'
          : `Meter would refuse the line already, before any default: ${l3spend.reason}`,
  });
  out.push(roomCheck('lapse3-room', f.lapse3, "the probe reaches Meter's handshake"));
  const exp = f.ownerCredentialExpiries;
  const validUntil = f.lapse1.line?.validUntil ?? null;
  if (exp !== null && validUntil !== null) {
    out.push(
      failed(exp)
        ? { id: 'lapse1-owner-credentials', ok: false, detail: `could not be read: ${exp.error}` }
        : {
            id: 'lapse1-owner-credentials',
            ok: exp.length > 0 && exp.every((e) => e > validUntil),
            detail:
              exp.length === 0
                ? 'the owner account has no credentials'
                : `first credential expiry ${iso(exp.reduce((a, b) => (a < b ? a : b)))}, line valid until ${iso(validUntil)} (Meter refuses owner_credential_expired otherwise)`,
          },
    );
  }
  const badge = f.lapse1Badge;
  if (badge !== null) {
    out.push(
      failed(badge)
        ? { id: 'lapse1-badge', ok: false, detail: `could not be checked: ${badge.error}` }
        : { id: 'lapse1-badge', ok: badge.valid, detail: badge.valid ? 'recomputes valid (Meter refuses an invalid badge)' : badge.issues.slice(0, 3).join('; ') },
    );
  }
  return out;
}

function drillTabDetail(f: DrillFacts): string {
  if (failed(f.status)) return `Lapse-1's status could not be read: ${f.status.error}`;
  if (f.status.tabId === null) return "Lapse-1's state file holds no tab";
  const t = f.statusTab;
  if (t === null || t === undefined) return `tab ${f.status.tabId} does not exist`;
  return `tab ${f.status.tabId} (drill ${f.status.drillId ?? 'without id'}): ${t.status}, reported ${ccd(t.reportedTotal)}, settled ${ccd(t.settledTotal)}${t.curedAt === null ? '' : `, cured ${iso(t.curedAt)}`}`;
}

function probeChecks(f: DrillFacts): PreflightCheck[] {
  const s = f.ownerStanding;
  const now = BigInt(f.nowMs);
  const spend = f.lapse3?.spend ?? null;
  return [
    s === null
      ? { id: 'owner-flagged', ok: false, detail: 'no standing read (no Lapse-1 line)' }
      : { id: 'owner-flagged', ok: isFlagged(s, now), detail: standingDetail(s, f.nowMs) },
    { id: 'lapse1-tab-defaulted', ok: !failed(f.status) && f.statusTab?.status === 'Defaulted', detail: drillTabDetail(f) },
    {
      id: 'lapse3-refused-owner-defaulted',
      ok: spend !== null && !spend.go && spend.reason === 'OwnerDefaulted',
      detail:
        spend === null
          ? 'no line'
          : spend.go
            ? "Meter's handshake would admit the line: the owner is not flagged under any of its standing keys"
            : `lineSpendDecision: ${spend.reason}${spend.reason === 'OwnerDefaulted' ? ' (Meter answers 403 owner_defaulted)' : ''}`,
    },
    roomCheck('lapse3-room', f.lapse3, "the probe reaches Meter's handshake"),
  ];
}

function curedChecks(f: DrillFacts): PreflightCheck[] {
  const s = f.ownerStanding;
  const t = f.statusTab;
  return [
    {
      id: 'lapse1-tab-cured',
      ok: t !== null && t !== undefined && t.status === 'Active' && t.curedAt !== null && t.settledTotal >= t.reportedTotal,
      detail: drillTabDetail(f),
    },
    {
      id: 'lapse1-cure-recorded',
      ok: !failed(f.status) && f.status.cureTx !== null,
      detail: failed(f.status) ? f.status.error : f.status.cureTx === null ? "Lapse-1's state records no cure" : `cure ${f.status.cureTx}`,
    },
    s === null
      ? { id: 'owner-not-flagged', ok: false, detail: 'no standing read (no Lapse-1 line)' }
      : { id: 'owner-not-flagged', ok: !isFlagged(s, BigInt(f.nowMs)) && s.openDefaults === 0, detail: standingDetail(s, f.nowMs) },
  ];
}

/** Evaluates `facts` for `phase`: every check, failing ones included. The drill step may run when all pass. */
export function drillChecks(phase: DrillPhase, f: DrillFacts): PreflightCheck[] {
  const lines = [lineCheck('lapse1-line', 'Lapse-1', f.lapse1, f.nowMs)];
  if (phase !== 'cured') {
    const l3 = lineCheck('lapse3-line', 'Lapse-3', f.lapse3, f.nowMs);
    const l1line = f.lapse1.line;
    const l3line = f.lapse3?.line ?? null;
    if (l3.ok && l1line !== null && l3line !== null && !sharesStanding(l1line, l3line)) {
      lines.push({ id: 'lapse3-line', ok: false, detail: `${l3.detail}: no standing key in common with line ${f.lapse1.lineId}, so Lapse-1's default would not refuse it` });
    } else {
      lines.push(l3.ok ? { ...l3, detail: `${l3.detail}; shares its standing key with line ${f.lapse1.lineId}` } : l3);
    }
  }
  if (phase !== 'cured' && failed(f.pricePerCall)) lines.push({ id: 'meter-offer', ok: false, detail: `Meter's 402 offer could not be read: ${f.pricePerCall.error}` });
  const rest = phase === 'start' ? startChecks(f) : phase === 'probe' ? probeChecks(f) : curedChecks(f);
  return [...lines, ...rest];
}

// --- reads -------------------------------------------------------------------------------------

/** The reads the preflight makes: tab_bureau, CIS-8004 and CIS-8 views, two HTTPS GETs, and P1's reads. */
export interface DrillReads extends OpenTabReads {
  agentOf(tokenId: bigint): Promise<AgentView | null>;
  ownerOfKey(key: ExternalKeyId): Promise<Registration | null>;
  registryModulesOk(): Promise<boolean>;
  /** Lapse-1's `GET /v1/status` body. */
  lapse1Status(): Promise<unknown>;
  /** Meter's price per call: the `maxPricePerCall` of the 402 offer on Lapse-1's first menu URL. */
  meterPricePerCall(): Promise<bigint>;
  credentialExpiries?(account: Uint8Array): Promise<readonly bigint[]>;
  verifyBadge?(tokenId: bigint): Promise<{ readonly valid: boolean; readonly issues: readonly string[] }>;
}

export interface DrillPreflightOptions {
  readonly phase: DrillPhase;
  readonly nowMs: number;
  readonly meterToken: bigint;
  readonly lapse1Token: bigint;
  readonly lapse1LineId: bigint;
  readonly lapse3Token: bigint;
  /** Lapse-3's line; null: the newest Active line whose buyer is Lapse-3. */
  readonly lapse3LineId: bigint | null;
  readonly nextDrillId: string | null;
  /** `TAB_LIMIT_MICROCCD` of `lapse` and of `lapse-3`. */
  readonly lapse1TabLimit: bigint;
  readonly lapse3TabLimit: bigint;
  readonly cycleMs: bigint;
  readonly maxLanes: number;
}

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e)).slice(0, 300);

async function settle<T>(run: () => Promise<T>): Promise<T | Failed> {
  try {
    return await run();
  } catch (e) {
    return { error: message(e) };
  }
}

/** The newest Active line of `token` (line ids are dense from 0), or null. */
export async function findLine(reads: Pick<OpenTabReads, 'lineOf'>, token: bigint, maxLines = 10_000n): Promise<bigint | null> {
  let found: bigint | null = null;
  for (let id = 0n; id < maxLines; id++) {
    const line = await reads.lineOf(id);
    if (line === null) break;
    if (line.buyerToken === token && line.status === 'Active') found = id;
  }
  return found;
}

async function lineFacts(reads: DrillReads, o: DrillPreflightOptions, token: bigint, lineId: bigint, limit: bigint, minLimit: bigint | null): Promise<LineFacts> {
  const line = await reads.lineOf(lineId);
  if (line === null) return { token, lineId, line, spend: null, room: null };
  const now = BigInt(o.nowMs);
  const linked = linkedStandingKey(line);
  const [lineStanding, linkedStanding, registryOk, buyerAgent, buyerKey, sellerAgent] = await Promise.all([
    reads.standingOf(line.standingKey),
    linked === null ? null : reads.standingOf(linked),
    reads.registryModulesOk(),
    reads.agentOf(line.buyerToken),
    reads.ownerOfKey(line.sessionKey),
    reads.agentOf(o.meterToken),
  ]);
  const spend = lineSpendDecision({ line, nowMs: now, lineStanding, linkedStanding, registryOk, buyerAgent, buyerKey, sellerAgent });
  const room =
    minLimit === null
      ? { error: "Meter's price per call is unknown" }
      : await settle(async () => planOpenTab(await readOpenTabFacts(reads, lineId, o.meterToken, now), { limit, minLimit, cycleMs: o.cycleMs, maxLanes: o.maxLanes }));
  return { token, lineId, line, spend, room };
}

/** Makes every read the checks of `o.phase` need. Chain read failures propagate; HTTP ones become facts. */
export async function gatherDrillFacts(reads: DrillReads, o: DrillPreflightOptions): Promise<DrillFacts> {
  const [pricePerCall, statusBody] = await Promise.all([settle(() => reads.meterPricePerCall()), settle(() => reads.lapse1Status())]);
  const price = failed(pricePerCall) ? null : pricePerCall;
  let status: LapseStatus | Failed;
  if (failed(statusBody)) status = statusBody;
  else {
    const parsed = LapseStatusSchema.safeParse(statusBody);
    status = parsed.success ? parsed.data : { error: 'the status page is not a Lapse status document' };
  }
  // Lapse-1 needs room for two calls: one call's voucher acknowledges nothing, so it proves no default.
  const lapse1 = await lineFacts(reads, o, o.lapse1Token, o.lapse1LineId, o.lapse1TabLimit, price === null ? null : 2n * price);
  const lapse3Id = o.phase === 'cured' ? null : (o.lapse3LineId ?? (await findLine(reads, o.lapse3Token)));
  const lapse3 = lapse3Id === null ? null : await lineFacts(reads, o, o.lapse3Token, lapse3Id, o.lapse3TabLimit, price);
  const ownerStanding = lapse1.line === null ? null : await reads.standingOf(lapse1.line.standingKey);
  const statusTab = failed(status) || status.tabId === null ? undefined : await reads.tabOf(BigInt(status.tabId));
  // Meter's P1 checks of Lapse-1 matter only before it opens its tab.
  const owner = lapse1.line?.owner;
  const expiries = o.phase === 'start' ? reads.credentialExpiries?.bind(reads) : undefined;
  const badge = o.phase === 'start' ? reads.verifyBadge?.bind(reads) : undefined;
  const ownerCredentialExpiries = expiries === undefined || owner === undefined ? null : await settle(() => expiries(owner));
  const lapse1Badge = badge === undefined ? null : await settle(() => badge(o.lapse1Token));
  return {
    nowMs: o.nowMs,
    meterToken: o.meterToken,
    lapse1,
    lapse3,
    ownerStanding,
    status,
    statusTab,
    nextDrillId: o.nextDrillId,
    pricePerCall,
    ownerCredentialExpiries,
    lapse1Badge,
  };
}
