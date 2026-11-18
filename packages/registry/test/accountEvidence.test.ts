import { AccountAddress, type AccountInfo } from '@concordium/web-sdk';
import { describe, expect, it } from 'vitest';
import {
  accountEvidenceFromInfo,
  allCredentialsValidAt,
  hasCredential,
  RegistryParseError,
  yearMonthBounds,
} from '../src/index.js';
import { chainFixture } from './helpers.js';

const NORMAL = '3dt3UMPzRASZndjmKpSWgCP2HhmoxZrgs8FDPtZjNHZzj13hhB';
const INITIAL = '3sPayiQEQHrJUpwYUAnYCLWUTkk3JvEW5x6Vn6mD4raBgPAuSp';

function info(address: string, mutate?: (creds: Record<string, any>) => void): AccountInfo {
  const acc = chainFixture.accounts.find((a) => a.accountAddress === address)!;
  const creds = structuredClone(acc.accountCredentials) as Record<string, any>;
  mutate?.(creds);
  return {
    accountAddress: AccountAddress.fromBase58(acc.accountAddress),
    accountIndex: BigInt(acc.accountIndex),
    accountThreshold: acc.accountThreshold,
    accountCredentials: creds,
  } as unknown as AccountInfo;
}

describe('account credential evidence (recorded testnet accounts)', () => {
  it('extracts a normal account credential: credId, IdP, policy, AR shares, threshold', () => {
    const e = accountEvidenceFromInfo(info(NORMAL));
    expect(e.address).toBe(NORMAL);
    expect(e.accountIndex).toBe(18629n);
    expect(e.isInitialAccount).toBe(false);
    expect(e.credentials).toHaveLength(1);
    const c = e.credentials[0]!;
    expect(c).toMatchObject({ index: 0, type: 'normal', ipIdentity: 0, revocationThreshold: 2 });
    expect(c.credId).toMatch(/^[0-9a-f]{96}$/);
    expect(c.policy).toEqual({ createdAt: '202604', validTo: '202704' });
    expect(c.arData.map((a) => a.arIdentity)).toEqual([1, 2, 3]);
    for (const a of c.arData) expect(a.encIdCredPubShare).toMatch(/^([0-9a-f]{2})+$/);
    expect(hasCredential(e, c.credId.toUpperCase())).toBe(true);
    expect(hasCredential(e, '00'.repeat(48))).toBe(false);
  });

  it('flags an initial account (created by the identity provider)', () => {
    const e = accountEvidenceFromInfo(info(INITIAL));
    expect(e.isInitialAccount).toBe(true);
    expect(e.accountIndex).toBe(13n);
    expect(e.credentials[0]).toMatchObject({ type: 'initial', revocationThreshold: null, arData: [] });
    expect(e.credentials[0]?.credId).toMatch(/^[0-9a-f]{96}$/);
  });

  it('lists every credential in index order and judges the account by credential 0', () => {
    const e = accountEvidenceFromInfo(
      info(NORMAL, (creds) => {
        creds['1'] = structuredClone(creds['0']);
        creds['1'].value.contents.credId = 'ab'.repeat(48);
        creds['1'].value.contents.ipIdentity = 3;
        creds['1'].value.contents.policy.validTo = '202612';
      }),
    );
    expect(e.credentials.map((c) => [c.index, c.ipIdentity])).toEqual([
      [0, 0],
      [1, 3],
    ]);
    expect(allCredentialsValidAt(e, Date.UTC(2026, 11, 31, 23, 59))).toBe(true);
    expect(allCredentialsValidAt(e, Date.UTC(2027, 0, 1))).toBe(false); // credential 1 expired
  });

  it('fails closed on malformed evidence', () => {
    expect(() => accountEvidenceFromInfo(info(NORMAL, (c) => (c['0'].value.contents.policy.validTo = '2027-04')))).toThrow(RegistryParseError);
    expect(() => accountEvidenceFromInfo(info(NORMAL, (c) => (c['0'].value.contents.credId = 'abc')))).toThrow(/credId/);
    expect(() => accountEvidenceFromInfo(info(NORMAL, (c) => (c['0'].value.contents.revocationThreshold = 4)))).toThrow(/threshold/);
    expect(() => accountEvidenceFromInfo(info(NORMAL, (c) => (c['0'].value.type = 'mystery')))).toThrow(/unknown type/);
    expect(() =>
      accountEvidenceFromInfo(
        info(NORMAL, (c) => {
          c['2'] = c['0'];
          delete c['0'];
        }),
      ),
    ).toThrow(/no credential 0/);
  });

  it('computes policy month bounds in UTC', () => {
    expect(yearMonthBounds('202704')).toEqual({ start: Date.UTC(2027, 3, 1), endExclusive: Date.UTC(2027, 4, 1) });
    expect(yearMonthBounds('202612').endExclusive).toBe(Date.UTC(2027, 0, 1));
    expect(() => yearMonthBounds('202613')).toThrow();
  });
});
