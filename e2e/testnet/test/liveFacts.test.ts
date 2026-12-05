import { accountAddressFromBase58, ed25519KeyId, fromHex, type LineView, type Standing } from '@opentab/codec';
import { describe, expect, it } from 'vitest';
import { BUYER } from '../src/config.js';
import { closedTab, factsText, junkOpenTabReject, standingKeysOf } from '../src/liveFacts.js';

const NOW = 1_795_000_000_000n;
const DAY = 86_400_000n;

const line = (over: Partial<LineView> = {}): LineView => ({
  buyerToken: BUYER.token,
  owner: accountAddressFromBase58(BUYER.owner),
  buyerWallet: accountAddressFromBase58(BUYER.wallet),
  sessionKey: ed25519KeyId(fromHex(BUYER.sessionPublicKey, 32)),
  tier: 0,
  standingKey: { kind: 'account', account: accountAddressFromBase58(BUYER.owner) },
  lineLimit: 20_000_000n,
  perSellerMax: 10_000_000n,
  maxCycleMs: DAY,
  validUntil: NOW + 20n * DAY,
  openTotal: 0n,
  ci: true,
  status: 'Active',
  steppedBy: [],
  openTabs: [],
  termsHash: new Uint8Array(32),
  openedAt: NOW - 10n * DAY,
  ...over,
});
const clean: Standing = { k: 0, openLimits: 20_000_000n, openDefaults: 0, flagUntil: 0n, defaultsTotal: 3, onTimeCycles: 9 };

describe('what the LIVE rejection dry-runs expect, read from the chain', () => {
  it('expects BadSignature for a junk openTab only while the line is Active, unexpired and its owner not flagged', () => {
    expect(junkOpenTabReject(line(), [clean], NOW)).toBe('BadSignature');
    // After 19 Dec 2026 (line 0's validUntil) the same dry run answers Expired, not BadSignature.
    expect(junkOpenTabReject(line({ validUntil: NOW }), [clean], NOW)).toBe('Expired');
    expect(junkOpenTabReject(line({ status: 'Closed' }), [clean], NOW)).toBe('LineNotActive');
    expect(junkOpenTabReject(null, [clean], NOW)).toBe('NotFound');
    // A nightly that stopped between its report and its cure leaves the owner flagged.
    expect(junkOpenTabReject(line(), [{ ...clean, openDefaults: 1, flagUntil: NOW + DAY }], NOW)).toBe('Flagged');
    // A flag that ran out, or one without an open default, flags nothing.
    expect(junkOpenTabReject(line(), [{ ...clean, openDefaults: 1, flagUntil: NOW }], NOW)).toBe('BadSignature');
    expect(junkOpenTabReject(line(), [{ ...clean, flagUntil: NOW + DAY }], NOW)).toBe('BadSignature');
  });

  it('reads the standing keys the contract reads: the line’s own key, and the owner’s account for a subject key', () => {
    const owner = accountAddressFromBase58(BUYER.owner);
    // T0 (the CI line): the line's key is the owner's account, and there is no linked key.
    expect(standingKeysOf(line())).toEqual([{ kind: 'account', account: owner }]);
    // T1/T2: a subject key, linked to the owner's account (contract.rs linked_key).
    const subject = line({ standingKey: { kind: 'subject', subjectKey: new Uint8Array(32).fill(9) }, tier: 1 });
    expect(standingKeysOf(subject)).toEqual([{ kind: 'subject', subjectKey: new Uint8Array(32).fill(9) }, { kind: 'account', account: owner }]);
    // Either standing flagged is owner_flagged: the subject's clean and the linked account's flagged still answers Flagged.
    expect(junkOpenTabReject(subject, [clean, { ...clean, openDefaults: 1, flagUntil: NOW + DAY }], NOW)).toBe('Flagged');
    expect(junkOpenTabReject(subject, [clean, clean], NOW)).toBe('BadSignature');
  });

  it('picks a Closed tab of the run, and says what the block showed for the recorded line', () => {
    expect(closedTab([{ tabId: 10n, status: 'Closed' }, { tabId: 11n, status: 'Closed' }])).toBe(10n);
    expect(closedTab([{ tabId: 10n, status: null }, { tabId: 11n, status: 'Closed' }])).toBe(11n);
    expect(closedTab([{ tabId: 10n, status: 'Active' }])).toBeNull();
    expect(factsText(0n, line(), [clean], NOW)).toBe('line 0 Active, 20 days left; owner not flagged (open defaults 0)');
    expect(factsText(0n, line({ validUntil: NOW - 1n }), [{ ...clean, openDefaults: 1, flagUntil: NOW + 1n }], NOW)).toBe('line 0 Active, run out; owner flagged (open defaults 1)');
    // After --renew-line the CI record names another line: the text names it.
    expect(factsText(57n, line(), [clean], NOW)).toBe('line 57 Active, 20 days left; owner not flagged (open defaults 0)');
    expect(factsText(57n, null, [], NOW)).toBe('line 57 missing');
  });
});
