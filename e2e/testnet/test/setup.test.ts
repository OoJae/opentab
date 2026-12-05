import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  accountAddressFromBase58,
  attestationHash,
  bytesEqual,
  ed25519KeyId,
  encodeConsentAttestationV1,
  fromHex,
  type LineView,
  policyHash,
  sessionKeyHash,
  statementsHash,
  termsHash,
  TESTNET_GENESIS_HEX,
  toHex,
} from '@opentab/codec';
import { priceScheduleHash } from '@opentab/onboard';
import { describe, expect, it } from 'vitest';
import { ACCOUNTS, BUREAU, BUYER, defaultPaths, keyFileOf, keyFileVariable, LINE_TERMS, PRICES, SELLER_POLICY } from '../src/config.js';
import { findKey } from '../src/keyd.js';
import { CI_RECORD_FORMAT, emptyCiRecord, readCiRecord, writeCiRecord } from '../src/record.js';
import { ciLineMessages, ciSellerPolicy, lineUsable, renewalProblem } from '../src/setup.js';

const NOW = 1_795_000_000_000n;

function line(over: Partial<LineView> = {}): LineView {
  return {
    buyerToken: BUYER.token,
    owner: accountAddressFromBase58(BUYER.owner),
    buyerWallet: accountAddressFromBase58(BUYER.wallet),
    sessionKey: ed25519KeyId(fromHex(BUYER.sessionPublicKey, 32)),
    tier: 0,
    standingKey: { kind: 'account', account: accountAddressFromBase58(BUYER.owner) },
    lineLimit: LINE_TERMS.lineLimit,
    perSellerMax: LINE_TERMS.perSellerMax,
    maxCycleMs: LINE_TERMS.maxCycleMs,
    validUntil: NOW + 7n * 86_400_000n,
    openTotal: 0n,
    ci: true,
    status: 'Active',
    steppedBy: [],
    openTabs: [],
    termsHash: new Uint8Array(32),
    openedAt: NOW - 1_000n,
    ...over,
  };
}

describe('the CI line', () => {
  it('is reused only while it is the probe agent’s Active CI line with the probe key and time to spare', () => {
    expect(lineUsable(line(), NOW)).toBe(true);
    expect(lineUsable(null, NOW)).toBe(false);
    expect(lineUsable(line({ ci: false }), NOW)).toBe(false);
    expect(lineUsable(line({ status: 'Closed' }), NOW)).toBe(false);
    expect(lineUsable(line({ buyerToken: 1308n }), NOW)).toBe(false);
    expect(lineUsable(line({ owner: accountAddressFromBase58(ACCOUNTS.CI_SELLER_OWNER) }), NOW)).toBe(false);
    expect(lineUsable(line({ sessionKey: ed25519KeyId(new Uint8Array(32).fill(7)) }), NOW)).toBe(false);
    expect(lineUsable(line({ validUntil: NOW + LINE_TERMS.minRemainingMs }), NOW)).toBe(false);
    expect(lineUsable(line({ validUntil: NOW + LINE_TERMS.minRemainingMs + 1n }), NOW)).toBe(true);
  });

  it('renews (--renew-line) only locally, without open tabs, and when the owner’s credentials outlast the new line', () => {
    const validUntil = NOW + LINE_TERMS.validForMs;
    const lines = [{ lineId: 0n, line: line() }];
    const later = [validUntil + 1n, validUntil + 86_400_000n];
    const ok = { ci: false, lines, nowMs: NOW, expiries: later, validUntil };
    expect(LINE_TERMS.validForMs).toBe(180n * 86_400_000n);
    expect(renewalProblem(ok)).toBeNull();
    expect(renewalProblem({ ...ok, lines: [] })).toBeNull();
    expect(renewalProblem({ ...ok, ci: true })).toMatch(/locally only/);
    expect(renewalProblem({ ...ok, lines: [{ lineId: 0n, line: line({ openTabs: [130n, 131n] }) }] })).toBe(
      'line 0 still has open tabs 130,131: run once without --renew-line first, so its cleanup closes them',
    );
    expect(renewalProblem({ ...ok, expiries: [] })).toMatch(/no credential/);
    // One credential that ends on or before the new line's end is enough for the bureau to refuse it.
    expect(renewalProblem({ ...ok, expiries: [validUntil + 1n, validUntil] })).toMatch(/expires .* before the new line would .*PolicyValidity/);
  });

  it('refuses to renew while any Active CI line has open tabs, a line too close to its end included', () => {
    const validUntil = NOW + LINE_TERMS.validForMs;
    const ok = { ci: false, nowMs: NOW, expiries: [validUntil + 1n], validUntil };
    // From 6 h before line 0 runs out (19 Dec 2026), no line is usable, but Defaulted tab 50 is still open on line 0:
    // renewing then would open a new line, leave line 0 and tab 50 behind, and the run would fail at its cleanup.
    const ending = line({ validUntil: NOW + LINE_TERMS.minRemainingMs, openTabs: [50n] });
    expect(lineUsable(ending, NOW)).toBe(false);
    expect(renewalProblem({ ...ok, lines: [{ lineId: 0n, line: ending }] })).toMatch(
      /^line 0 still has open tabs 50, and it is too close to its end \(valid until .*\) for a run to close them: close them before renewing/,
    );
    // An older line with open tabs is refused as well, not only the newest.
    expect(renewalProblem({ ...ok, lines: [{ lineId: 7n, line: line() }, { lineId: 0n, line: line({ openTabs: [50n] }) }] })).toMatch(/^line 0 still has open tabs 50/);
    // Closed lines hold no tabs that could be left behind.
    expect(renewalProblem({ ...ok, lines: [{ lineId: 0n, line: line({ status: 'Closed', openTabs: [50n] }) }] })).toBeNull();
  });

  it('opens on terms that pin the probe key and an attestation that anchors no identity proof', () => {
    const { terms, attestation } = ciLineMessages(NOW, 42n);
    expect(toHex(terms.genesis)).toBe(TESTNET_GENESIS_HEX);
    expect(terms.bureau).toEqual(BUREAU);
    expect(terms).toMatchObject({ buyerToken: BUYER.token, lineLimit: 20_000_000n, perSellerMax: 10_000_000n, nonce: 42n, validUntil: NOW + LINE_TERMS.validForMs });
    expect(bytesEqual(terms.owner, accountAddressFromBase58(BUYER.owner))).toBe(true);
    expect(bytesEqual(terms.sessionKeyHash, sessionKeyHash(ed25519KeyId(fromHex(BUYER.sessionPublicKey, 32))))).toBe(true);
    expect(terms.expiry).toBeGreaterThan(NOW);
    // T0 within the base cap (500 CCD).
    expect(terms.lineLimit).toBeLessThanOrEqual(500_000_000n);
    expect(bytesEqual(attestation.termsHash, termsHash(terms))).toBe(true);
    expect(attestation).toMatchObject({ tier: 0 });
    expect(bytesEqual(attestation.vraTx, new Uint8Array(32)) && bytesEqual(attestation.vaaTx, new Uint8Array(32))).toBe(true);
    expect(bytesEqual(attestation.subjectKey, new Uint8Array(32))).toBe(true);
    expect(bytesEqual(attestation.statementsHash, statementsHash([]))).toBe(true);
    expect(attestationHash(attestation)).toHaveLength(32);
    expect(encodeConsentAttestationV1(attestation).length).toBe(18 + 32 + 16 + 32 + 32 + 32 + 32 + 32 + 1 + 32 + 8);
  });
});

describe('the CI seller policy', () => {
  it('allows the shortest cycle the contract permits and hashes the gates’ price table', () => {
    const p = ciSellerPolicy();
    expect(p.minCycleMs).toBe(60_000n);
    expect(p.minCycleMs).toBeLessThanOrEqual(p.maxCycleMs);
    expect(toHex(p.priceScheduleHash)).toBe(priceScheduleHash(PRICES));
    expect(p).toMatchObject({ minBuyerTier: 0, minBuyerK: 0, admitBadgeInvalid: SELLER_POLICY.admitBadgeInvalid });
    expect(policyHash(p)).toEqual(policyHash(ciSellerPolicy()));
  });
});

describe('keys and paths', () => {
  it('reads key files from the CI variable when set, else from the keys directory', () => {
    expect(keyFileVariable('SPONSOR2')).toBe('RELAY_KEY_FILE');
    expect(keyFileVariable('CI_WALLET')).toBe('CI_WALLET_KEY_FILE');
    expect(keyFileOf('CI_WALLET', { CI_WALLET_KEY_FILE: '/dev/shm/x/ci_wallet_key_file' }, '/k')).toBe('/dev/shm/x/ci_wallet_key_file');
    expect(keyFileOf('SPONSOR2', { RELAY_KEY_FILE: '/dev/shm/x/relay' }, '/k')).toBe('/dev/shm/x/relay');
    expect(keyFileOf('SPONSOR', {}, '/k')).toBe('/k/SPONSOR.export');
    expect(keyFileOf('SPONSOR', { SPONSOR_KEY_FILE: '' }, '/k')).toBe('/k/SPONSOR.export');
    const p = defaultPaths({ OPENTAB_KEYS_DIR: '/keys', GP_STATE_DIR: '/state' });
    expect(p.keysDir).toBe('/keys');
    expect(p.stateDir).toBe('/state');
    expect(p.buyerKeyDir.endsWith(path.join('.opentab', 'keyd-ci'))).toBe(true);
  });

  it('finds a keyd key by its public key only', () => {
    const keys = [
      { name: 'a', role: 'buyer' as const, publicKey: 'aa'.repeat(32), keyId: { namespace: 'n', keyType: 'ed25519', publicKey: 'aa'.repeat(32) }, keyIdHash: '00'.repeat(32) },
      { name: 'ci-probe', role: 'buyer' as const, publicKey: BUYER.sessionPublicKey, keyId: { namespace: 'n', keyType: 'ed25519', publicKey: BUYER.sessionPublicKey }, keyIdHash: '00'.repeat(32) },
    ];
    expect(findKey(keys, BUYER.sessionPublicKey.toUpperCase())?.name).toBe('ci-probe');
    expect(findKey(keys, 'bb'.repeat(32))).toBeNull();
  });
});

describe('the CI deployment record', () => {
  it('round-trips and refuses malformed records', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'gp-record-'));
    try {
      const file = path.join(dir, 'testnet-ci.json');
      expect(await readCiRecord(file)).toBeNull();
      const rec = emptyCiRecord('<13064,0>', 'e2e/testnet/golden-path.ts');
      expect(rec.format).toBe(CI_RECORD_FORMAT);
      await writeCiRecord(file, rec);
      expect(await readCiRecord(file)).toEqual(rec);
      await expect(writeCiRecord(file, { ...rec, line: { lineId: 'x' } as never })).rejects.toThrow();
      expect(JSON.parse(await readFile(file, 'utf8'))).toEqual(rec);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
