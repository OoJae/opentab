import { describe, expect, it } from 'vitest';
import { INITIAL_STATE, isNewDrill, type LapseState, MAX_PAST_DRILLS, planDrillStart, previousTabToRead, renewedState } from '../src/index.js';
import { OPENED_AT, tabView } from './fixtures.js';

const CURE = 'ab'.repeat(32);
const at = (s: Partial<LapseState>): LapseState => ({ ...INITIAL_STATE, ...s });
const now = OPENED_AT;

describe('planDrillStart', () => {
  it('without a new DRILL_ID: opens when the drill has no tab, otherwise re-attaches', () => {
    expect(planDrillStart(at({}), null, undefined, now)).toEqual({ kind: 'open' });
    expect(planDrillStart(at({ tabId: '9', calls: 3 }), null, undefined, now)).toEqual({ kind: 'attach', tabId: 9n });
    expect(planDrillStart(at({ drillId: 'a', tabId: '9', tripped: true, cureTx: CURE }), 'a', undefined, now)).toEqual({ kind: 'attach', tabId: 9n });
    expect(planDrillStart(at({ drillId: 'a' }), 'a', undefined, now)).toEqual({ kind: 'open' });
  });

  it('a new DRILL_ID over a drill without a tab needs no read and retires nothing', () => {
    expect(previousTabToRead(at({ drillId: 'a' }), 'b')).toBeNull();
    expect(planDrillStart(at({ drillId: 'a' }), 'b', undefined, now)).toEqual({ kind: 'renew', retired: null });
  });

  it('retires a cured drill (the cure in the state, or curedAt on chain)', () => {
    const state = at({ tabId: '31', calls: 6, tripped: true, cureTx: CURE });
    expect(previousTabToRead(state, 'b')).toBe(31n);
    expect(planDrillStart(state, 'b', tabView({ settledTotal: 6n, reportedTotal: 5n }), now)).toEqual({
      kind: 'renew',
      retired: { drillId: null, tabId: '31', calls: 6, cureTx: CURE, tabStatus: 'Active', retiredAt: new Date(now).toISOString() },
    });
    const curedElsewhere = planDrillStart(at({ drillId: 'a', tabId: '31', calls: 6, tripped: true }), 'b', tabView({ curedAt: BigInt(now) }), now);
    expect(curedElsewhere).toMatchObject({ kind: 'renew', retired: { drillId: 'a', cureTx: null, tabStatus: 'Active' } });
  });

  it('retires a drill whose tab is Closed or gone, or that never made a paid call', () => {
    const state = at({ drillId: 'a', tabId: '31', calls: 6, tripped: true });
    expect(planDrillStart(state, 'b', tabView({ status: 'Closed' }), now)).toMatchObject({ kind: 'renew', retired: { tabStatus: 'Closed' } });
    expect(planDrillStart(state, 'b', null, now)).toMatchObject({ kind: 'renew', retired: { tabStatus: null } });
    expect(planDrillStart(at({ drillId: 'a', tabId: '31', calls: 0 }), 'b', tabView(), now)).toMatchObject({ kind: 'renew', retired: { calls: 0 } });
  });

  it('refuses while the previous tab is Defaulted: cure it first', () => {
    const plan = planDrillStart(at({ drillId: 'a', tabId: '31', calls: 6, tripped: true }), 'b', tabView({ status: 'Defaulted' }), now);
    expect(plan).toMatchObject({ kind: 'refuse', code: 'previous_drill_defaulted' });
    expect(plan.kind === 'refuse' && plan.message).toMatch(/tab 31 of drill a is Defaulted: cure it first/);
  });

  it('refuses while a drill with paid calls is neither cured nor reported', () => {
    const plan = planDrillStart(at({ tabId: '31', calls: 2 }), 'b', tabView(), now);
    expect(plan).toMatchObject({ kind: 'refuse', code: 'previous_drill_unfinished' });
    expect(plan.kind === 'refuse' && plan.message).toMatch(/the drill before drill ids has 2 paid call/);
  });

  it('wants the previous tab read before it judges it', () => {
    expect(() => planDrillStart(at({ tabId: '31', calls: 2 }), 'b', undefined, now)).toThrow(RangeError);
  });

  it('a configured id equal to the state\'s is not a new drill; no id never is', () => {
    expect(isNewDrill({ drillId: 'a' }, 'a')).toBe(false);
    expect(isNewDrill({ drillId: 'a' }, null)).toBe(false);
    expect(isNewDrill({ drillId: null }, 'a')).toBe(true);
  });
});

describe('renewedState', () => {
  it('starts from zero, keeps the probe record and appends the retired drill', () => {
    const retired = { drillId: 'a', tabId: '31', calls: 6, cureTx: CURE, tabStatus: 'Active' as const, retiredAt: new Date(now).toISOString() };
    const next = renewedState(at({ drillId: 'a', tabId: '31', calls: 6, tripped: true, cureTx: CURE, probeTabId: '50' }), 'b', retired);
    expect(next).toEqual({ ...INITIAL_STATE, drillId: 'b', probeTabId: '50', past: [retired] });
  });

  it(`keeps the last ${MAX_PAST_DRILLS} drills`, () => {
    let s = at({});
    for (let i = 0; i < MAX_PAST_DRILLS + 3; i++) {
      s = renewedState(s, `d${i + 1}`, { drillId: `d${i}`, tabId: String(i), calls: 2, cureTx: null, tabStatus: 'Closed', retiredAt: new Date(now).toISOString() });
    }
    expect(s.past).toHaveLength(MAX_PAST_DRILLS);
    expect(s.past[0]?.tabId).toBe('3');
  });
});
