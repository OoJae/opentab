import { accountAddressFromBase58, ascii, concatBytes, sha256, type Standing, toHex } from '@opentab/codec';
import { explainSchema } from '@opentab/indexer-client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Sql } from '../src/db/sql.js';
import { silentLogger } from '../src/log.js';
import { AnchorScheduler, type AnchorSigner, loadStandingRecords } from '../src/standing/anchor.js';
import { explain, explainFacts, formatCcd, type StandingFacts } from '../src/standing/explain.js';
import { ANCHOR_TAG, anchorPayload, leafBytes, type StandingRecord, standingRoot } from '../src/standing/root.js';
import { O2 } from './helpers/builders.js';
import { newDb } from './helpers/db.js';
import { buildWorld, followAll, SUBJECT, worldFollower } from './helpers/world.js';

const BASE: StandingFacts = {
  key: O2,
  kind: 'account',
  tier: 0,
  k: 2,
  openLimits: 500_000_000n,
  openDefaults: 0,
  flagUntil: 0n,
  defaultsTotal: 0n,
  onTimeCycles: 5n,
  cap: 2_000_000_000n,
  lines: 1n,
  openLines: 1n,
  linkedLines: 0n,
  tabs: 2n,
  settlements: 5n,
  settledCycles: 5n,
  lateCycles: 0n,
  onTimeUnackedCycles: 0n,
  cures: 0n,
  resolutions: 0n,
  lastSettlement: { tabId: '4', cycle: '5', onTime: true, at: Date.parse('2026-11-19T10:00:00Z') },
  lastDefault: null,
  asOfHeight: 51_000_000n,
  bureau: '<13064,0>',
};
const NOW = Date.parse('2026-11-20T00:00:00Z');

describe('explanations', () => {
  it('fills fixed templates from the facts', () => {
    const e = explainSchema.parse(explain(BASE, NOW));
    expect(e.generatedBy).toBe('template');
    expect(e.facts).toEqual([
      `This standing key is the owner account ${O2}: it records the owner's T0 lines and is the linked key of the owner's T1 and T2 lines.`,
      'Ladder step k = 2; at tier T0 the bureau caps the line limits open under this key at 2000 CCD.',
      'Line limits open under this key: 500 CCD of 2000 CCD.',
      "The owner's T0 lines under this key: 1 opened, 1 still open; 2 tabs opened with sellers.",
      'Cycles counted as on time (the first settlement in the cycle was on time and acknowledged by the seller): 5.',
      'Last settlement: tab 4, cycle 5, on time, at 2026-11-19T10:00:00.000Z.',
      'No default has been reported against this key.',
      'Not flagged.',
      'Read from tab_bureau <13064,0> as of block 51000000.',
      'To ask for a human review, send POST /v1/review with this key and a reason. A person decides every review.',
    ]);
    expect(e.explanation.startsWith('This is the payment standing that tab_bureau records for this key')).toBe(true);
  });

  it('is deterministic', () => {
    expect(explain(BASE, NOW)).toEqual(explain({ ...BASE }, NOW));
  });

  it('describes an active flag, an expired flag and a subject key', () => {
    const flagged: StandingFacts = {
      ...BASE,
      kind: 'subject',
      key: 'ab'.repeat(32),
      tier: 1,
      openDefaults: 1,
      defaultsTotal: 2n,
      cures: 1n,
      lateCycles: 3n,
      linkedLines: null,
      flagUntil: BigInt(NOW + 86_400_000),
      lastDefault: { tabId: '9', at: NOW - 1000 },
      lastSettlement: null,
    };
    const facts = explainFacts(flagged, NOW);
    expect(facts[0]).toBe('This standing key is a verified-subject key for tier T1: a keyed hash of the attested document details, not the details themselves.');
    expect(facts[3]).toBe('Lines: 1 opened, 1 still open; 2 tabs opened with sellers.');
    expect(facts).toContain(
      'Cycles counted as on time (the first settlement in the cycle was on time and acknowledged by the seller): 5. Cycles whose first settlement was late: 3.',
    );
    expect(facts).toContain('Defaults reported: 2 in total, 1 still open; 1 cured by payment.');
    expect(facts).toContain('Last default report: tab 9, at 2026-11-19T23:59:59.000Z.');
    expect(facts).toContain(
      'Flagged until 2026-11-21T00:00:00.000Z: until then, or until the default is cured, every seller that reads the bureau refuses new tabs and calls under this key.',
    );
    const expired = explainFacts({ ...flagged, flagUntil: BigInt(NOW - 1) }, NOW);
    expect(expired).toContain('The flag ran until 2026-11-19T23:59:59.999Z and no longer affects decisions; the default stays in the permanent chain history.');
    const unknownTier = explainFacts({ ...flagged, tier: null, cap: null }, NOW);
    expect(unknownTier[0]).toContain('verified-subject key:');
    expect(unknownTier[1]).toBe('Ladder step k = 2.');
  });

  it('says what the cycle counts count, and labels resolutions apart from cures', () => {
    const facts = explainFacts(
      { ...BASE, onTimeCycles: 1n, onTimeUnackedCycles: 2n, lateCycles: 1n, linkedLines: 2n, openDefaults: 0, defaultsTotal: 3n, cures: 1n, resolutions: 2n },
      NOW,
    );
    expect(facts).toContain(
      'Cycles counted as on time (the first settlement in the cycle was on time and acknowledged by the seller): 1.' +
        ' Cycles whose first settlement was on time but not acknowledged by the seller, which the bureau does not count as on time: 2.' +
        ' Cycles whose first settlement was late: 1.',
    );
    expect(facts).toContain(
      'The owner also has 2 T1 or T2 lines: their tabs, settlements and on-time cycles count under their verified-subject keys, not here; a default on one of them also counts against this key.',
    );
    expect(facts).toContain("Defaults reported: 3 in total, 0 still open; 1 cured by payment; 2 resolved by the bureau's admin after a human review, without payment.");
    expect(facts.join(' ')).not.toMatch(/\bcures?\b recorded/);
  });

  it('avoids claims the project must not make', () => {
    const texts = [explain(BASE, NOW), explain({ ...BASE, openDefaults: 1, flagUntil: BigInt(NOW + 1), defaultsTotal: 1n }, NOW)].map((e) => e.explanation.toLowerCase());
    for (const t of texts) {
      for (const banned of ['credit score', 'credit rating', 'creditworthiness', 'guaranteed', 'trustless', 'frozen everywhere', 'kyc', 'flags expire']) {
        expect(t).not.toContain(banned);
      }
    }
  });

  it('formats microCCD as CCD', () => {
    expect(formatCcd(0n)).toBe('0');
    expect(formatCcd(500_000_000n)).toBe('500');
    expect(formatCcd(1_500_000n)).toBe('1.5');
    expect(formatCcd(1n)).toBe('0.000001');
  });
});

describe('standing root', () => {
  const s = (k: number): Standing => ({ k, openLimits: BigInt(k) * 1_000n, openDefaults: 0, flagUntil: 0n, defaultsTotal: 0, onTimeCycles: k });
  const recs: StandingRecord[] = [
    { key: { kind: 'account', account: accountAddressFromBase58(O2) }, standing: s(1) },
    { key: SUBJECT, standing: s(2) },
    { key: { kind: 'subject', subjectKey: sha256(ascii('other')) }, standing: s(3) },
  ];

  it('follows RFC 6962 and does not depend on record order', () => {
    expect(toHex(standingRoot([]))).toBe(toHex(sha256(new Uint8Array(0))));
    const one = recs[0] as StandingRecord;
    expect(standingRoot([one])).toEqual(sha256(Uint8Array.of(0), leafBytes(one)));
    // Two leaves: sorted by encoded key (account keys, tag 0, sort before subject keys, tag 1).
    const two = standingRoot([recs[1] as StandingRecord, one]);
    expect(two).toEqual(sha256(Uint8Array.of(1), sha256(Uint8Array.of(0), leafBytes(one)), sha256(Uint8Array.of(0), leafBytes(recs[1] as StandingRecord))));
    const a = standingRoot(recs);
    expect(standingRoot([...recs].reverse())).toEqual(a);
    expect(standingRoot([recs[2], recs[0], recs[1]] as StandingRecord[])).toEqual(a);
    expect(standingRoot([recs[0] as StandingRecord, { ...(recs[1] as StandingRecord), standing: s(9) }, recs[2] as StandingRecord])).not.toEqual(a);
  });

  it('rejects duplicate keys and builds the 38-byte anchor payload', () => {
    expect(() => standingRoot([recs[0] as StandingRecord, recs[0] as StandingRecord])).toThrow(/duplicate/);
    const root = standingRoot(recs);
    expect(anchorPayload(root)).toEqual(concatBytes(ascii(ANCHOR_TAG), root));
    expect(anchorPayload(root)).toHaveLength(38);
    expect(() => anchorPayload(new Uint8Array(31))).toThrow();
  });
});

describe('AnchorScheduler', () => {
  let sql: Sql;
  let close: () => Promise<void>;
  beforeEach(async () => {
    ({ sql, close } = await newDb());
    await followAll(await worldFollower(sql, buildWorld()));
  });
  afterEach(async () => close());

  const signer = (sent: Uint8Array[], hashes: string[], clock: () => number): AnchorSigner => ({
    address: '4HT2tWdvyiZ4TcZ6WnCWJhs8Vid8PTREVvTh597b9aTaYXMGeo',
    async prepare(data) {
      const txHash = toHex(sha256(data, Uint8Array.of(hashes.length)));
      hashes.push(txHash);
      return { txHash, expiresAtMs: clock() + 300_000, submit: async () => void sent.push(data) };
    },
  });

  it('computes the previous day’s root, anchors it once and confirms it', async () => {
    let now = Date.parse('2026-11-20T00:15:00Z');
    let finalized: string | null = null;
    const sent: Uint8Array[] = [];
    const hashes: string[] = [];
    const a = new AnchorScheduler(
      { sql, chain: { finalizedTxBlock: async (h) => (h === finalized ? 'ff'.repeat(32) : null) }, signer: signer(sent, hashes, () => now), log: silentLogger, now: () => now, progress: async () => now },
      { delayMs: 10 * 60_000 },
    );
    expect(a.dueDay()).toBe('2026-11-19');
    await a.tick();
    const { records } = await loadStandingRecords(sql);
    const root = standingRoot(records);
    expect(sent).toEqual([anchorPayload(root)]);
    const row = (await sql.query<{ root: string; status: string; tx_hash: string; leaves: number }>('SELECT root, status, tx_hash, leaves FROM anchors'))[0];
    expect(row).toEqual({ root: toHex(root), status: 'submitted', tx_hash: hashes[0], leaves: records.length });
    await a.tick();
    expect(sent).toHaveLength(1);
    finalized = hashes[0] ?? null;
    await a.tick();
    expect((await sql.query<{ status: string }>('SELECT status FROM anchors'))[0]?.status).toBe('finalized');
    await a.tick();
    expect(sent).toHaveLength(1);
    now = Date.parse('2026-11-20T00:05:00Z');
    expect(a.dueDay()).toBe('2026-11-18');
  });

  it('rebuilds an anchor that expired unfinalized', async () => {
    let now = Date.parse('2026-11-20T00:15:00Z');
    const sent: Uint8Array[] = [];
    const hashes: string[] = [];
    const a = new AnchorScheduler({ sql, chain: { finalizedTxBlock: async () => null }, signer: signer(sent, hashes, () => now), log: silentLogger, now: () => now, progress: async () => now });
    await a.tick();
    now += 300_000;
    await a.tick();
    expect(sent).toHaveLength(1);
    now += 61_000;
    await a.tick();
    expect(sent).toHaveLength(2);
    expect(hashes).toHaveLength(2);
    expect((await sql.query<{ tx_hash: string }>('SELECT tx_hash FROM anchors'))[0]?.tx_hash).toBe(hashes[1]);
  });

  it('only computes roots without a signer', async () => {
    const a = new AnchorScheduler({ sql, chain: { finalizedTxBlock: async () => null }, signer: null, log: silentLogger, now: () => Date.parse('2026-11-20T00:15:00Z'), progress: async () => Date.parse('2026-11-20T00:14:00Z') });
    await a.tick();
    await a.tick();
    expect(await sql.query('SELECT status, tx_hash FROM anchors')).toEqual([{ status: 'computed', tx_hash: null }]);
  });

  it('waits until the follower has passed the end of the day', async () => {
    let followed: number | null = null;
    const a = new AnchorScheduler({ sql, chain: { finalizedTxBlock: async () => null }, signer: null, log: silentLogger, now: () => Date.parse('2026-11-20T00:15:00Z'), progress: async () => followed });
    await a.tick();
    followed = Date.parse('2026-11-19T23:59:59Z');
    await a.tick();
    expect(await sql.query('SELECT 1 FROM anchors')).toEqual([]);
    followed = Date.parse('2026-11-20T00:00:00Z');
    await a.tick();
    expect(await sql.query("SELECT to_char(day, 'YYYY-MM-DD') AS day FROM anchors")).toEqual([{ day: '2026-11-19' }]);
  });

  it('keeps the anchor submitted when sending fails, for the expiry check to rebuild', async () => {
    const failing: AnchorSigner = {
      address: 'x',
      prepare: async () => ({ txHash: '12'.repeat(32), expiresAtMs: NOW, submit: async () => Promise.reject(new Error('node down')) }),
    };
    const a = new AnchorScheduler({ sql, chain: { finalizedTxBlock: async () => null }, signer: failing, log: silentLogger, now: () => Date.parse('2026-11-20T00:15:00Z'), progress: async () => Date.parse('2026-11-20T00:15:00Z') });
    await a.tick();
    expect((await sql.query<{ status: string }>('SELECT status FROM anchors'))[0]?.status).toBe('submitted');
  });
});
