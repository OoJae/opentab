/**
 * Which tab a `run` uses. A state file names one drill and its tab; restarts re-attach to that tab
 * (and pay nothing once the switch has tripped or the drill is cured), so a hosted
 * `RUN_ON_START=run` left in place does not open a second tab or default twice. (The one gap: an
 * openTab that lands on chain while the client fails before Lapse saves the tab id; see `state.ts`.)
 * A new drill starts only when the operator sets a new `DRILL_ID`, never one an earlier drill used,
 * and only once the previous drill can no longer flag the owner:
 *
 * - its tab is cured (the state holds the cure, or the chain shows `curedAt`), Closed or gone, or
 * - no paid call was ever started on it (no voucher exists, so nothing can be reported).
 *
 * A Defaulted tab must be cured first, and a tab with paid calls that is neither reported nor cured
 * (the report window has not opened, or the seller's reporter has not run yet) must be waited for:
 * a new tab beside it would leave its default to land later with no drill to cure it.
 */
import type { TabView } from '@opentab/codec';
import type { LapseState, PastDrill } from './state.js';

/**
 * Why a run does not start: the previous drill is Defaulted or unfinished, the `DRILL_ID` names an
 * earlier drill (`drill_id_used`), or the agent is Lapse-3, which only probes (`probe_agent`).
 */
export type DrillRefusal = 'previous_drill_defaulted' | 'previous_drill_unfinished' | 'drill_id_used' | 'probe_agent';

export type DrillStart =
  /** This drill has no tab yet: open one. */
  | { readonly kind: 'open' }
  /** Re-attach to this drill's tab (a restart). */
  | { readonly kind: 'attach'; readonly tabId: bigint }
  /** A new `DRILL_ID`: retire the previous drill (null when it never had a tab) and open a fresh tab. */
  | { readonly kind: 'renew'; readonly retired: PastDrill | null }
  /** A new `DRILL_ID`, but the previous drill is not finished. */
  | { readonly kind: 'refuse'; readonly code: DrillRefusal; readonly message: string };

/** A drill that cannot start, with the reason the operator acts on. */
export class DrillError extends Error {
  override readonly name = 'DrillError';
  readonly code: DrillRefusal;

  constructor(code: DrillRefusal, message: string) {
    super(message);
    this.code = code;
  }
}

/** Whether `drillId` starts a new drill over `state` (a configured id that differs from the state's). */
export function isNewDrill(state: Pick<LapseState, 'drillId'>, drillId: string | null): drillId is string {
  return drillId !== null && drillId !== state.drillId;
}

/** The earlier drill that used `drillId`, if any: reusing its id would mix two drills in the records. */
export function usedBy(state: Pick<LapseState, 'past'>, drillId: string): PastDrill | undefined {
  return state.past.find((p) => p.drillId === drillId);
}

/** The tab whose chain record {@link planDrillStart} needs, or null when it needs none. */
export function previousTabToRead(state: Pick<LapseState, 'drillId' | 'tabId' | 'past'>, drillId: string | null): bigint | null {
  return isNewDrill(state, drillId) && usedBy(state, drillId) === undefined && state.tabId !== null ? BigInt(state.tabId) : null;
}

const label = (id: string | null): string => (id === null ? 'the drill before drill ids' : `drill ${id}`);

/**
 * Decides how a `run` starts. `previous` is the chain record of the state's tab (`tabOf`, null when
 * the tab does not exist), read only when {@link previousTabToRead} names one; `nowMs` dates a retired drill.
 */
export function planDrillStart(state: LapseState, drillId: string | null, previous: TabView | null | undefined, nowMs: number): DrillStart {
  if (!isNewDrill(state, drillId)) return state.tabId === null ? { kind: 'open' } : { kind: 'attach', tabId: BigInt(state.tabId) };
  const used = usedBy(state, drillId);
  if (used !== undefined) {
    return {
      kind: 'refuse',
      code: 'drill_id_used',
      message: `drill ${drillId} already ran (tab ${used.tabId}, retired ${used.retiredAt}): name a DRILL_ID no earlier drill used`,
    };
  }
  if (state.tabId === null) return { kind: 'renew', retired: null };
  if (previous === undefined) throw new RangeError(`tab ${state.tabId} must be read before drill ${drillId} can start`);
  const retired: PastDrill = {
    drillId: state.drillId,
    tabId: state.tabId,
    calls: state.calls,
    cureTx: state.cureTx,
    tabStatus: previous?.status ?? null,
    retiredAt: new Date(nowMs).toISOString(),
  };
  const what = `tab ${state.tabId} of ${label(state.drillId)}`;
  if (previous === null || previous.status === 'Closed') return { kind: 'renew', retired };
  if (previous.status === 'Defaulted') {
    return {
      kind: 'refuse',
      code: 'previous_drill_defaulted',
      message: `${what} is Defaulted: cure it first (RUN_ON_START=cure), then start drill ${drillId}`,
    };
  }
  if (state.cureTx !== null || previous.curedAt !== null || state.calls === 0) return { kind: 'renew', retired };
  return {
    kind: 'refuse',
    code: 'previous_drill_unfinished',
    message:
      `${what} has ${state.calls} paid call(s) and is neither cured nor reported: wait for the seller's DefaultReported ` +
      `and cure it before starting drill ${drillId}`,
  };
}
