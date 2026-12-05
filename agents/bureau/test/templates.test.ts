import { describe, expect, it } from 'vitest';
import {
  classify,
  emptyFacts,
  explainStanding,
  formatCcd,
  IncompleteStandingError,
  parseStandingKey,
  STANDING_STATES,
  standingFacts,
  usesBannedWording,
} from '../src/index.js';
import { event, NOW, OWNER, STATE_RECORDS, standing, SUBJECT } from './fixtures.js';

const ownerKey = { key: OWNER, kind: 'account' as const };

describe('parseStandingKey', () => {
  it('accepts a checksummed base58 account or 32 bytes of lowercase hex', () => {
    expect(parseStandingKey(OWNER)).toEqual({ key: OWNER, kind: 'account' });
    expect(parseStandingKey(SUBJECT)).toEqual({ key: SUBJECT, kind: 'subject' });
  });

  it('refuses everything else', () => {
    const badChecksum = `${OWNER.slice(0, -1)}${OWNER.endsWith('2') ? '3' : '2'}`;
    for (const k of [badChecksum, SUBJECT.toUpperCase(), SUBJECT.slice(2), '', '../x', `${OWNER} `]) expect(parseStandingKey(k)).toBeNull();
  });
});

describe('standingFacts', () => {
  it('needs the openDefaults, defaultsTotal and onTimeCycles counters', () => {
    expect(() => standingFacts(ownerKey, standing({ counters: { openDefaults: '0', defaultsTotal: '0' } }))).toThrow(IncompleteStandingError);
    expect(() => standingFacts(ownerKey, standing({}, { onTimeCycles: '99999999999999999999' }))).toThrow(IncompleteStandingError);
  });

  it('orders history and keeps only well-formed tab ids and hashes', () => {
    const f = standingFacts(
      ownerKey,
      standing({
        history: [
          event('DefaultCured', NOW, { tabId: 'seven' }),
          event('DefaultReported', NOW - 1000, { tabId: '7', evidenceHash: 'not a hash' }),
        ],
      }),
    );
    expect(f.history.map((h) => [h.kind, h.tabId, h.evidenceHash])).toEqual([
      ['DefaultReported', '7', null],
      ['DefaultCured', null, null],
    ]);
  });

  it('treats a zero flag time as no flag', () => {
    expect(standingFacts(ownerKey, standing({ flagUntil: '1970-01-01T00:00:00.000Z' })).flagUntil).toBeNull();
  });
});

describe('templates', () => {
  it.each(STANDING_STATES)('classifies and explains the %s state', (state) => {
    const f = standingFacts(ownerKey, STATE_RECORDS[state]);
    expect(classify(f, NOW)).toBe(state);
    const t = explainStanding(f, NOW);
    expect(t.state).toBe(state);
    expect(t.explanation).toMatch(/^Payment standing of owner account /);
    expect(t.explanation).toContain('no AI scores it');
    expect(usesBannedWording(t.explanation)).toBe(false);
    expect(usesBannedWording(t.facts.join(' '))).toBe(false);
    expect(t.facts[0]).toBe(`Standing key: owner account ${OWNER}.`);
  });

  it('is deterministic', () => {
    const f = standingFacts(ownerKey, STATE_RECORDS.flagged);
    expect(explainStanding(f, NOW)).toEqual(explainStanding(standingFacts(ownerKey, structuredClone(STATE_RECORDS.flagged)), NOW));
  });

  it('flagged: says who refuses, until when, how to cure and how to ask for review', () => {
    const t = explainStanding(standingFacts(ownerKey, STATE_RECORDS.flagged), NOW);
    expect(t.explanation).toContain('every seller that reads the bureau refuses new credit for this owner account');
    expect(t.explanation).toContain('2026-11-20T08:00:00.000Z');
    expect(t.explanation).toContain('tab 7');
    expect(t.explanation).toContain('settleTab');
    expect(t.explanation).toContain('Exact pay-as-you-go payments remain possible');
    expect(t.explanation).toContain('request a human review');
    expect(t.facts).toContain('Flag: in effect until 2026-11-20T08:00:00.000Z.');
  });

  it('flagged under a subject key names the verified subject', () => {
    const t = explainStanding(standingFacts({ key: SUBJECT, kind: 'subject' }, { ...STATE_RECORDS.flagged, key: SUBJECT }), NOW);
    expect(t.explanation).toContain('refuses new credit for this verified subject');
    expect(t.facts[0]).toBe(`Standing key: verified subject key ${SUBJECT}.`);
  });

  it('flag_expired and cured: chain history is permanent; flags stop affecting decisions after the TTL', () => {
    for (const s of ['flag_expired', 'cured', 'flag_cleared'] as const) {
      expect(explainStanding(standingFacts(ownerKey, STATE_RECORDS[s]), NOW).explanation).toContain(
        'Chain history is permanent; flags stop affecting decisions after the TTL.',
      );
    }
  });

  it('flag_cleared: names the review time and keeps the evidence hash in the facts', () => {
    const t = explainStanding(standingFacts(ownerKey, STATE_RECORDS.flag_cleared), NOW);
    expect(t.explanation).toContain('cleared at 2026-11-19T11:00:00.000Z after a human review');
    expect(t.facts.at(-1)).toMatch(/^Last flag cleared after human review: .* evidence hash [0-9a-f]{64}\)\.$/);
  });

  it('a later default after a cleared flag is flag_expired again', () => {
    const r = STATE_RECORDS.flag_cleared;
    const again = { ...r, history: [...r.history, event('DefaultReported', NOW - 1000, { tabId: '9' })] };
    expect(classify(standingFacts(ownerKey, again), NOW)).toBe('flag_expired');
  });

  it('cured: the flag time no longer means a flag', () => {
    const t = explainStanding(standingFacts(ownerKey, STATE_RECORDS.cured), NOW);
    expect(t.facts).toContain('Flag: not in effect; no default is open.');
    expect(t.facts).toContain('Last cure: tab 7 at 2026-11-19T11:00:00.000Z (transaction ' + STATE_RECORDS.cured.history[1]?.txHash + ').');
  });

  it('a default resolved by the admin is not called a cure', () => {
    const r = STATE_RECORDS.cured;
    const reported = r.history[0];
    if (reported === undefined) throw new Error('no report');
    // resolveDefault: DefaultCured then FlagCleared in one transaction.
    const cured = { ...event('DefaultCured', NOW - 1000, { tabId: '7' }), txHash: 'cd'.repeat(32) };
    const cleared = { ...event('FlagCleared', NOW - 1000, { evidenceHash: 'ee'.repeat(32) }), txHash: 'cd'.repeat(32) };
    const t = explainStanding(standingFacts(ownerKey, { ...r, history: [reported, cured, cleared] }), NOW);
    expect(t.facts).toContain(`Last default resolved after a human review, without payment: tab 7 at ${cured.at} (transaction ${'cd'.repeat(32)}).`);
    expect(t.facts.join(' ')).not.toContain('Last cure:');
  });

  it('says what a review decision puts on chain: one hash, and nothing for no change', () => {
    const t = explainStanding(standingFacts(ownerKey, STATE_RECORDS.flagged), NOW);
    expect(t.explanation).not.toContain('each decision is published on chain');
    expect(t.explanation).toContain('carrying only the SHA-256 of the written decision as its evidence hash');
    expect(t.explanation).toContain('a decision to change nothing sends no transaction');
  });

  it('says which cycles count as on time', () => {
    const f = standingFacts(ownerKey, STATE_RECORDS.clean);
    expect(explainStanding(f, NOW).facts).toContain('Cycles counted as on time (the first settlement in the cycle was on time and acknowledged by the seller): 3.');
    expect(explainStanding(f, NOW).explanation).toContain('3 cycle(s) counted as on time (settled on time and acknowledged by the seller)');
  });

  it('climbing and clean report limits in CCD', () => {
    expect(explainStanding(standingFacts(ownerKey, STATE_RECORDS.climbing), NOW).explanation).toContain('climbed 2 step(s)');
    expect(explainStanding(standingFacts(ownerKey, STATE_RECORDS.clean), NOW).facts).toContain('Open tab limits under this key: 50 CCD.');
    expect(explainStanding(standingFacts(ownerKey, STATE_RECORDS.climbing), NOW).facts).toContain('Open tab limits under this key: 120.5 CCD.');
  });

  it('an unknown key is no_record', () => {
    const t = explainStanding(emptyFacts(ownerKey), NOW);
    expect(t.state).toBe('no_record');
    expect(t.facts).toContain('Tier: not set; no credit line names this key yet.');
  });
});

describe('formatCcd', () => {
  it.each([
    [0n, '0'],
    [1n, '0.000001'],
    [1_000_000n, '1'],
    [1_500_000n, '1.5'],
    [123_456_789n, '123.456789'],
    [18_446_744_073_709_551_615n, '18446744073709.551615'],
  ])('%s microCCD is %s CCD', (micro, text) => {
    expect(formatCcd(micro)).toBe(text);
  });
});
