import { contractAddress } from '@opentab/codec';
import { describe, expect, it } from 'vitest';
import type { SponsorBuildRequest } from '../src/api/facilitator.js';
import { checkSponsoredTransaction, MAX_BUILD_EXPIRY_SECONDS, SponsoredTransactionMismatch } from '../src/lib/sponsored.js';
import { BUREAU_INDEX, NOW, OTHER, OWNER, SPONSOR, sponsoredJson } from './fakes.js';

const nowSeconds = Math.floor(NOW / 1000);
const request: SponsorBuildRequest = {
  sender: OWNER,
  contract: { index: BUREAU_INDEX.toString(), subindex: '0' },
  entrypoint: 'openLine',
  parameter: '0102ff',
};
const expected = { sender: OWNER, sponsor: SPONSOR, bureau: contractAddress(BUREAU_INDEX, 0n), entrypoint: 'openLine', parameterHex: '0102ff', nowSeconds };

type Json = Record<string, unknown>;
const header = (j: Json): Json => j['header'] as Json;
const payload = (j: Json): Json => j['payload'] as Json;

function reason(json: unknown, exp = expected): string {
  try {
    checkSponsoredTransaction(json, exp);
  } catch (e) {
    if (e instanceof SponsoredTransactionMismatch) return e.reason;
    throw e;
  }
  return 'ok';
}

describe('checkSponsoredTransaction', () => {
  it('accepts the facilitator JSON for exactly the requested call', () => {
    const summary = checkSponsoredTransaction(sponsoredJson(request, nowSeconds), expected);
    expect(summary).toEqual({ sponsor: SPONSOR, nonce: 7n, expiry: nowSeconds + 300, executionEnergy: 3000n });
  });

  it('accepts u64 fields as decimal strings', () => {
    const j = sponsoredJson(request, nowSeconds);
    const json = { ...j, header: { ...header(j), nonce: '7', executionEnergyAmount: '3000' } };
    expect(reason(json)).toBe('ok');
  });

  it.each([
    ['another sender', (j: Json) => ({ ...j, header: { ...header(j), sender: OTHER } }), 'another sender'],
    ['another sponsor', (j: Json) => ({ ...j, header: { ...header(j), sponsor: { account: OTHER, numSignatures: 1 } } }), 'another sponsor'],
    ['attached CCD', (j: Json) => ({ ...j, payload: { ...payload(j), amount: '1' } }), 'CCD attached'],
    ['another contract', (j: Json) => ({ ...j, payload: { ...payload(j), address: { index: 1, subindex: 0 } } }), 'another contract'],
    ['another subindex', (j: Json) => ({ ...j, payload: { ...payload(j), address: { index: Number(BUREAU_INDEX), subindex: 1 } } }), 'another contract'],
    ['another entrypoint', (j: Json) => ({ ...j, payload: { ...payload(j), receiveName: 'tab_bureau.closeLine' } }), 'another entrypoint'],
    ['another parameter', (j: Json) => ({ ...j, payload: { ...payload(j), message: '0102fe' } }), 'another parameter'],
    ['an expired build', (j: Json) => ({ ...j, header: { ...header(j), expiry: nowSeconds } }), 'already expired'],
    ['a far expiry', (j: Json) => ({ ...j, header: { ...header(j), expiry: nowSeconds + MAX_BUILD_EXPIRY_SECONDS + 1 } }), 'expiry too far ahead'],
    ['a sender signature', (j: Json) => ({ ...j, signatures: { sender: { '0': { '0': 'bb'.repeat(64) } }, sponsor: { '0': { '0': 'aa'.repeat(64) } } } }), 'a sender signature is already present'],
    ['no sponsor signature', (j: Json) => ({ ...j, signatures: { sender: {}, sponsor: {} } }), 'no sponsor signature'],
    ['a transfer payload', (j: Json) => ({ ...j, payload: { type: 'transfer', amount: '1', toAddress: OTHER } }), 'malformed transaction'],
    ['version 0', (j: Json) => ({ ...j, version: 0 }), 'malformed transaction'],
    ['two sponsor signatures', (j: Json) => ({ ...j, header: { ...header(j), sponsor: { account: SPONSOR, numSignatures: 2 } } }), 'malformed transaction'],
  ])('refuses %s', (_n, mutate, why) => {
    expect(reason(mutate(sponsoredJson(request, nowSeconds)))).toBe(why);
  });

  it('refuses a sponsor that is also the sender', () => {
    const j = sponsoredJson({ ...request, sender: SPONSOR }, nowSeconds);
    expect(reason(j, { ...expected, sender: SPONSOR })).toBe('the sponsor is the sender');
  });

  it('refuses non-objects', () => {
    expect(reason('tx')).toBe('malformed transaction');
    expect(reason(null)).toBe('malformed transaction');
  });
});
