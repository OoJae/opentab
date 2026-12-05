/**
 * The feedback file (src/feedback.ts): deterministic JCS bytes, the data: URI, keccak256, the
 * giveFeedback calldata, and that nothing below 95.00 % is ever built.
 */
import { fromHex, keccak256, secp256k1KeyId, toHex } from '@opentab/codec';
import { describe, expect, it } from 'vitest';
import { decodeCall } from '../src/abi.js';
import { AGENT_REGISTRY_ID, MIN_VALUE } from '../src/constants.js';
import { buildFeedback, caip10, type FeedbackInput, newestSettlements, settlementsRoot } from '../src/feedback.js';
import { parseJcs, parseJsonDataUri } from '../src/jcs.js';
import { computeStanding, type Settlement, type StandingResult } from '../src/standing.js';
import { AT } from './world.js';

const METER_PK = fromHex('032f91bb17adf1115c431694335100e71068dbc2f9856b4ada034c7c75b10d71fb', 33);
const METER_ADDRESS = '0xf626614b101CA28a5F1B6f909939edc8BAdC6598';

function standingOf(ok: number, late: number): StandingResult {
  const events = [{ event: { type: 'TabOpened' as const, tabId: 33n, lineId: 3n, sellerToken: 1494n }, txHash: 'aa'.repeat(32), blockHash: 'b', blockHeight: 1n, blockTime: AT('2026-11-01T00:00:00Z'), index: 0 }];
  for (let c = 0; c < ok + late; c++) {
    const t = AT('2026-11-06T00:00:00Z') + BigInt(c) * 3_600_000n;
    events.push({ event: { type: 'TabSettled', tabId: 33n, cycle: c, onTime: c >= late, acked: true } as never, txHash: toHex(keccak256(Uint8Array.of(c))), blockHash: 'b', blockHeight: 100n + BigInt(c), blockTime: t, index: 0 });
  }
  return computeStanding({ events, buyerLines: new Set([3n]), sellerToken: 1494n, window: { fromMs: AT('2026-11-05T00:00:00Z'), toMs: AT('2026-12-05T00:00:00Z') } });
}

const input = (standing: StandingResult): FeedbackInput => ({
  agentId: 7n,
  clientAddress: METER_ADDRESS,
  buyerToken: 1492n,
  sellerToken: 1494n,
  sellerKey: secp256k1KeyId(METER_PK),
  window: { fromMs: AT('2026-11-05T00:00:00Z'), toMs: AT('2026-12-05T00:00:00Z'), fromHeight: 50389201n, toHeight: 51684830n, toBlock: 'b8d90e66ccd3cb3c092bbc12a0421bdeae05218b0ca0bcb09bb663d68f0d1488' },
  standing,
  consentSha256: '11'.repeat(32),
});

describe('buildFeedback', () => {
  it('gives the same bytes and hash for the same window (golden)', () => {
    const a = buildFeedback(input(standingOf(12, 0)))!;
    const b = buildFeedback(input(standingOf(12, 0)))!;
    expect(toHex(a.bytes)).toBe(toHex(b.bytes));
    expect(toHex(a.hash)).toBe(toHex(keccak256(a.bytes)));
    // Pinned: any change to the file layout changes this hash, and must be deliberate.
    expect(toHex(a.hash)).toMatchInlineSnapshot(`"0d12c811971ba3b5f14d21ee615944fa36cfc19cf2e2fa9bd7b2c0738585456f"`);
    expect(a.bytes.length).toBeLessThan(3_000);
  });

  it('is its own JCS form inside a data:application/json;base64 URI', () => {
    const f = buildFeedback(input(standingOf(12, 0)))!;
    expect(f.uri.startsWith('data:application/json;base64,')).toBe(true);
    const bytes = parseJsonDataUri(f.uri);
    expect(toHex(bytes)).toBe(toHex(f.bytes));
    expect(parseJcs(bytes)).toEqual(JSON.parse(JSON.stringify(f.file)));
  });

  it('holds the ERC-8004 MUST fields, the value and the windowed facts, and no owner or amount', () => {
    const f = buildFeedback(input(standingOf(12, 0)))!;
    expect(f.file).toMatchObject({
      agentRegistry: AGENT_REGISTRY_ID,
      agentId: 7,
      clientAddress: `eip155:84532:${METER_ADDRESS.toLowerCase()}`,
      createdAt: '2026-12-05T00:00:00Z',
      value: 10000,
      valueDecimals: 2,
      tag1: 'paymentReliability',
      tag2: 'month',
    });
    expect(f.file.ccdTab).toMatchObject({
      buyer: { cis8004: '12802.0', tokenId: '1492', badge: 'JyP9XtTXRhLajMtEAWF3L' },
      seller: { tokenId: '1494', cis8: '12801.0' },
      window: { from: '2026-11-05T00:00:00Z', to: '2026-12-05T00:00:00Z', fromHeight: '50389201', toHeight: '51684830' },
      rules: { minCycles: 3, minValue: 9500, windowDays: 30 },
      settledCycles: 12,
      onTimeAckedCycles: 12,
      consent: { key: 'opentab.erc8004/v1', valueSha256: '11'.repeat(32), block: 'b8d90e66ccd3cb3c092bbc12a0421bdeae05218b0ca0bcb09bb663d68f0d1488' },
    });
    const text = new TextDecoder().decode(f.bytes);
    expect(text).not.toMatch(/4s68H3|3dEYKf|amount|micro/i);
    expect(text).not.toMatch(/compliant|trustless|guaranteed|sybil|endorsed|credit score/i);
  });

  it('encodes giveFeedback(agentId, value, 2, tags, "", uri, keccak)', () => {
    const f = buildFeedback(input(standingOf(12, 0)))!;
    const call = decodeCall(f.calldata)!;
    expect(call.name).toBe('giveFeedback');
    expect(call.args.slice(0, 6)).toEqual([7n, 10000n, 2n, 'paymentReliability', 'month', '']);
    expect(call.args[6]).toBe(f.uri);
    expect(toHex(call.args[7] as Uint8Array)).toBe(toHex(f.hash));
  });

  it('never builds a value below 95.00%', () => {
    for (let settled = 1; settled <= 45; settled++) {
      for (let late = 0; late <= settled; late++) {
        const s = standingOf(settled - late, late);
        const f = buildFeedback(input(s));
        const share = Math.floor((10000 * (settled - late)) / settled);
        if (share < MIN_VALUE || settled < 3) expect(f).toBeNull();
        else expect(f?.value).toBe(share);
      }
    }
    // A forged standing claiming eligibility below the threshold is refused too.
    const forged = { ...standingOf(18, 2), eligible: true, value: 9000 };
    expect(buildFeedback(input(forged))).toBeNull();
  });

  it('lists the 8 newest settlements and roots all of them, independent of order', () => {
    const s = standingOf(12, 0);
    const f = buildFeedback(input(s))!;
    expect(f.file.ccdTab.settlements.map((x) => x.cycle)).toEqual([11, 10, 9, 8, 7, 6, 5, 4]);
    expect(newestSettlements(s.settlements)).toHaveLength(8);
    const shuffled: Settlement[] = [...s.settlements].reverse();
    expect(settlementsRoot(shuffled)).toBe(settlementsRoot(s.settlements));
    expect(settlementsRoot(s.settlements.slice(1))).not.toBe(settlementsRoot(s.settlements));
  });

  it('writes clientAddress as lowercase CAIP-10', () => {
    expect(caip10(METER_ADDRESS)).toBe('eip155:84532:0xf626614b101ca28a5f1b6f909939edc8badc6598');
  });
});
