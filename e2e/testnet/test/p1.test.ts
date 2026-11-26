/**
 * Whether the golden path's tab-gates run the handshake's P1 checks (src/p1.ts): on once the CI
 * buyer's badge is valid and every run seller's policy on the bureau admits invalid badges, the
 * credential check only when every line owner's credentials outlast the lines, and a clear fallback
 * otherwise, so the nightly stays green either way.
 */
import { describe, expect, it } from 'vitest';
import { decideP1, observedLine, type P1Probe } from '../src/p1.js';

const DAY = 86_400_000n;
const LINE_END = BigInt(Date.parse('2026-12-19T22:11:18Z'));
const line = (expiries: readonly bigint[] | { error: string }, lineId = 0n, validUntil = LINE_END) => ({ lineId, validUntil, expiries });
const VALID = { valid: true, issues: [] };
/** The CI sellers as SELLER_POLICY registers them: invalid badges admitted. */
const ADMITTING: P1Probe['sellers'] = [
  { token: 1316n, admitBadgeInvalid: true },
  { token: 1317n, admitBadgeInvalid: true },
];
const probe = (p: Partial<P1Probe>): P1Probe => ({ badge: VALID, lines: [line([LINE_END + DAY])], sellers: ADMITTING, ...p });

describe('the P1 decision', () => {
  it('falls back to the P0 handshake while the CI buyer’s badge is not valid, saying why', () => {
    const d = decideP1(probe({ badge: { valid: false, issues: ['card not fetched: DNS_FAILED: cannot resolve ci.opentab.invalid'] } }));
    expect(d).toMatchObject({ badge: false, credentials: false });
    expect(d.reason).toMatch(/not valid \(card not fetched: DNS_FAILED.*P0 handshake only, as before; e2e\/testnet\/notary-repair\.ts repairs it/);
    expect(decideP1(probe({ badge: { error: 'node unavailable' }, lines: [] }))).toMatchObject({ badge: false, credentials: false, reason: expect.stringMatching(/could not be checked \(node unavailable\)/) });
  });

  it('turns the badge and credential checks on once the badge is valid and the credentials outlast the lines', () => {
    const d = decideP1(probe({ lines: [line([BigInt(Date.parse('2031-01-01T00:00:00Z'))]), line([LINE_END + 400n * DAY], 2n, LINE_END + 100n * DAY)] }));
    expect(d).toMatchObject({ badge: true, credentials: true });
    expect(d.reason).toMatch(/badge and credential checks on/);
  });

  it('keeps the badge check off unless every run seller’s policy admits invalid badges', () => {
    for (const sellers of [
      [{ token: 1316n, admitBadgeInvalid: true }, { token: 1317n, admitBadgeInvalid: false }],
      [{ token: 1316n, admitBadgeInvalid: { error: 'not registered with the bureau' } }],
    ] as const) {
      const d = decideP1(probe({ sellers }));
      expect(d).toMatchObject({ badge: false, credentials: false });
      expect(d.reason).toMatch(/badge is valid, but seller (1317's policy refuses invalid badges|1316's policy could not be read \(not registered with the bureau\)), so a badge check could fail the run: P0 handshake only$/);
    }
    // A dry run before the sellers are set up: the run would register them with SELLER_POLICY.
    expect(decideP1(probe({ sellers: [] })).badge).toBe(true);
  });

  it('keeps the credential check off when a gate with it would refuse a line, or cannot tell', () => {
    for (const expiries of [[LINE_END], [LINE_END - DAY, LINE_END + DAY], [], { error: 'timeout' }] as const) {
      const d = decideP1(probe({ lines: [line(expiries)] }));
      expect(d, JSON.stringify(expiries, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v))).toMatchObject({ badge: true, credentials: false });
      expect(d.reason).toMatch(/credential check stays off \(line 0: /);
    }
    // One line of the optional legs is enough to keep it off for all.
    expect(decideP1(probe({ lines: [line([LINE_END + DAY]), line([LINE_END], 2n)] })).credentials).toBe(false);
  });

  it('keeps the credential check off with no line to check it against', () => {
    const d = decideP1(probe({ lines: [] }));
    expect(d).toMatchObject({ badge: true, credentials: false });
    expect(d.reason).toBe("badge check on; the credential check stays off (no CI line to check the owner's credentials against yet)");
  });
});

describe('the record’s P1 line', () => {
  const on = decideP1(probe({}));

  it('says off and why when the run fell back', () => {
    const off = decideP1(probe({ badge: { valid: false, issues: ['x'] }, lines: [] }));
    expect(observedLine(off, [], 1307n)).toBe(`off: ${off.reason}`);
  });

  it('counts the gates’ checks of the CI buyer', () => {
    const line2 = observedLine(on, [
      { gate: 'seller 1', tokenId: 1307n, valid: true, error: null, ms: 812 },
      { gate: 'seller 1', tokenId: 1318n, valid: false, error: null, ms: 40 },
      { gate: 'seller 2', tokenId: 1307n, valid: true, error: null, ms: 0 },
    ], 1307n);
    expect(line2).toMatch(/checked the CI buyer's badge 2 time\(s\), 2 valid, slowest 812 ms$/);
    expect(observedLine(on, [], 1307n)).toMatch(/no handshake reached the badge check$/);
  });
});
