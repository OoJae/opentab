/**
 * Whether the golden path's tab-gates run the handshake's P1 checks (src/p1.ts): on once the CI
 * buyer's badge is valid, the credential check only when every line owner's credentials outlast the
 * lines, and a clear fallback otherwise, so the nightly stays green either way.
 */
import { describe, expect, it } from 'vitest';
import { decideP1, observedLine } from '../src/p1.js';

const DAY = 86_400_000n;
const LINE_END = BigInt(Date.parse('2026-12-19T22:11:18Z'));
const line = (expiries: readonly bigint[] | { error: string }, lineId = 0n, validUntil = LINE_END) => ({ lineId, validUntil, expiries });
const VALID = { valid: true, issues: [] };

describe('the P1 decision', () => {
  it('falls back to the P0 handshake while the CI buyer’s badge is not valid, saying why', () => {
    const d = decideP1({ badge: { valid: false, issues: ['card not fetched: DNS_FAILED: cannot resolve ci.opentab.invalid'] }, lines: [line([LINE_END + DAY])] });
    expect(d).toMatchObject({ badge: false, credentials: false });
    expect(d.reason).toMatch(/not valid \(card not fetched: DNS_FAILED.*P0 handshake only, as before; e2e\/testnet\/notary-repair\.ts repairs it/);
    expect(decideP1({ badge: { error: 'node unavailable' }, lines: [] })).toMatchObject({ badge: false, credentials: false, reason: expect.stringMatching(/could not be checked \(node unavailable\)/) });
  });

  it('turns the badge and credential checks on once the badge is valid and the credentials outlast the lines', () => {
    const d = decideP1({ badge: VALID, lines: [line([BigInt(Date.parse('2031-01-01T00:00:00Z'))]), line([LINE_END + 400n * DAY], 2n, LINE_END + 100n * DAY)] });
    expect(d).toMatchObject({ badge: true, credentials: true });
    expect(d.reason).toMatch(/badge and credential checks on/);
  });

  it('keeps the credential check off when a gate with it would refuse a line, or cannot tell', () => {
    for (const expiries of [[LINE_END], [LINE_END - DAY, LINE_END + DAY], [], { error: 'timeout' }] as const) {
      const d = decideP1({ badge: VALID, lines: [line(expiries)] });
      expect(d, JSON.stringify(expiries, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v))).toMatchObject({ badge: true, credentials: false });
      expect(d.reason).toMatch(/credential check stays off \(line 0: /);
    }
    // One line of the optional legs is enough to keep it off for all.
    expect(decideP1({ badge: VALID, lines: [line([LINE_END + DAY]), line([LINE_END], 2n)] }).credentials).toBe(false);
  });
});

describe('the record’s P1 line', () => {
  const on = decideP1({ badge: VALID, lines: [line([LINE_END + DAY])] });

  it('says off and why when the run fell back', () => {
    const off = decideP1({ badge: { valid: false, issues: ['x'] }, lines: [] });
    expect(observedLine(off, [], 1307n)).toBe(`off: ${off.reason}`);
  });

  it('counts the gates’ checks of the CI buyer', () => {
    const line2 = observedLine(on, [
      { tokenId: 1307n, valid: true, error: null, ms: 812 },
      { tokenId: 1318n, valid: false, error: null, ms: 40 },
      { tokenId: 1307n, valid: true, error: null, ms: 0 },
    ], 1307n);
    expect(line2).toMatch(/checked the CI buyer's badge 2 time\(s\), 2 valid, slowest 812 ms$/);
    expect(observedLine(on, [], 1307n)).toMatch(/no handshake reached the badge check$/);
  });
});
