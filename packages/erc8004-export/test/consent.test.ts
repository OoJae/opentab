/**
 * The buyer owner's consent (src/consent.ts): the strict value, and the validity matrix (absent,
 * withdrawn, invalid, owner changed, agent revoked, expired, seller not listed, another agent id).
 */
import { utf8 } from '@opentab/codec';
import { describe, expect, it } from 'vitest';
import { buildConsentValue, type ConsentFacts, consentValueSha256, evaluateConsent, parseConsentValue, WITHDRAWN_VALUE } from '../src/consent.js';
import { jcsBytes } from '../src/jcs.js';
import { AT, consentFor, O2, OTHER } from './world.js';

const VALUE = consentFor('7');
const facts = (over: Partial<ConsentFacts> = {}): ConsentFacts => ({
  value: VALUE,
  agent: { owner: O2, status: 'Active' },
  atMs: AT('2026-12-05T00:00:00Z'),
  sellerToken: 1494n,
  erc8004AgentId: 7n,
  ...over,
});

const TEXT = new TextDecoder().decode(VALUE);
const swap = (from: string, to: string): Uint8Array => utf8(TEXT.replace(from, to));

describe('the consent value', () => {
  it('is one canonical line with exactly the known fields, at most 400 bytes, and no character the live module refuses', () => {
    expect(TEXT).toBe(
      `opentab.erc8004/v1;owner=${O2};agentRegistry=eip155:84532:0x8004A818BFB912233c491871b3d84c89A494BD9e;agentId=7;reputationRegistry=eip155:84532:0x8004B663056A597Dffe9eCcC1965A193B7388713;sellers=1494,1495;metric=paymentReliability;notAfter=2027-03-31T00:00:00Z`,
    );
    expect(VALUE.length).toBeLessThanOrEqual(400);
    expect(TEXT).not.toMatch(/["'<>&\x00-\x1f]/);
    expect(parseConsentValue(VALUE).kind).toBe('consent');
    expect(consentValueSha256(VALUE)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('refuses to build a value that would not parse', () => {
    expect(() => buildConsentValue({ owner: 'nobody', agentId: '7', sellers: ['1494'], notAfter: '2027-03-31T00:00:00Z' })).toThrow(/owner/);
    expect(() => buildConsentValue({ owner: O2, agentId: '07', sellers: ['1494'], notAfter: '2027-03-31T00:00:00Z' })).toThrow(/agentId/);
    expect(() => buildConsentValue({ owner: O2, agentId: '7', sellers: [], notAfter: '2027-03-31T00:00:00Z' })).toThrow(/sellers/);
    expect(() => buildConsentValue({ owner: O2, agentId: '7', sellers: ['1494'], notAfter: '2027-03-31' })).toThrow(/notAfter/);
  });

  it.each([
    ['JSON', jcsBytes({ v: 1, owner: O2 })],
    ['another prefix', swap('opentab.erc8004/v1;', 'opentab.erc8004/v2;')],
    ['an extra field', utf8(`${TEXT};extra=1`)],
    ['fields out of order', utf8(TEXT.replace('agentId=7;', '').replace('metric=', 'agentId=7;metric='))],
    ['another registry', swap('agentRegistry=eip155:84532:', 'agentRegistry=eip155:1:')],
    ['a lowercase registry address', swap('0x8004A818BFB912233c491871b3d84c89A494BD9e', '0x8004a818bfb912233c491871b3d84c89a494bd9e')],
    ['duplicate sellers', swap('sellers=1494,1495', 'sellers=1494,1494')],
    ['an empty seller', swap('sellers=1494,1495', 'sellers=1494,')],
    ['an impossible date', swap('2027-03-31T00:00:00Z', '2027-02-30T00:00:00Z')],
    ['a quote', swap('metric=paymentReliability', 'metric="paymentReliability"')],
    ['a newline', utf8(`${TEXT}\n`)],
    ['more than 400 bytes', swap('sellers=1494,1495', `sellers=${Array.from({ length: 16 }, (_, i) => String(10_000_000 + i)).join(',')}`)],
    ['not ASCII', Uint8Array.of(0xc3, 0xa9)],
  ])('is invalid with %s', (_name, bytes) => {
    expect(parseConsentValue(bytes).kind).toBe('invalid');
  });

  it('is withdrawn when empty or opentab.erc8004/v1;revoked, and absent when the key is missing', () => {
    expect(parseConsentValue(new Uint8Array())).toEqual({ kind: 'withdrawn' });
    expect(parseConsentValue(WITHDRAWN_VALUE)).toEqual({ kind: 'withdrawn' });
    expect(new TextDecoder().decode(WITHDRAWN_VALUE)).toBe('opentab.erc8004/v1;revoked');
    expect(parseConsentValue(null)).toEqual({ kind: 'absent' });
  });
});

describe('evaluateConsent: the validity matrix', () => {
  it('is valid for the owner, an Active agent, before notAfter, for a listed seller and the named agent', () => {
    const v = evaluateConsent(facts());
    expect(v).toMatchObject({ ok: true, reasons: [] });
    expect(v.valueSha256).toBe(consentValueSha256(VALUE));
  });

  it.each<[string, Partial<ConsentFacts>, string]>([
    ['absent', { value: null }, 'no opentab.erc8004/v1 metadata on the buyer agent'],
    ['withdrawn', { value: WITHDRAWN_VALUE }, 'the consent was withdrawn'],
    ['emptied', { value: new Uint8Array() }, 'the consent was withdrawn'],
    ['invalid', { value: utf8('{}') }, 'the consent value is invalid: the value does not start with opentab.erc8004/v1;'],
    ['owner changed (agent transferred)', { agent: { owner: OTHER, status: 'Active' } }, `the consent names owner ${O2}, but the agent's owner is ${OTHER}`],
    ['agent revoked', { agent: { owner: O2, status: 'Revoked' } }, 'the buyer agent is Revoked'],
    ['agent gone', { agent: null }, 'the buyer agent does not exist'],
    ['expired (at notAfter)', { atMs: AT('2027-03-31T00:00:00Z') }, 'the consent ended at 2027-03-31T00:00:00Z'],
    ['seller not listed', { sellerToken: 1311n }, 'seller 1311 is not listed in the consent (1494, 1495)'],
    ['another ERC-8004 agent', { erc8004AgentId: 8n }, 'the consent names ERC-8004 agent 7, not 8'],
  ])('is not valid when %s', (_name, over, reason) => {
    const v = evaluateConsent(facts(over));
    expect(v.ok).toBe(false);
    expect(v.reasons).toContain(reason);
  });

  it('is still valid one millisecond before notAfter', () => {
    expect(evaluateConsent(facts({ atMs: AT('2027-03-31T00:00:00Z') - 1n })).ok).toBe(true);
  });
});
