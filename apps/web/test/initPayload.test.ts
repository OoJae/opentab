import { sha256, toHex } from '@opentab/codec';
import { describe, expect, it } from 'vitest';
import { decodeJsonBase64url, fragmentParam, PayloadError } from '../src/lib/base64url.js';
import { prepareInit } from '../src/lib/initPayload.js';
import { OTHER, OWNER } from './fakes.js';
import { BUREAU, encodeInit, initRequest, proposal, registerKeyParam, setWalletParam } from './payloads.js';

type Json = Record<string, unknown>;
const steps = (r: Json): Json[] => r['steps'] as Json[];
const withStep = (i: number, patch: Json): Json => {
  const r = initRequest();
  const s = steps(r).slice();
  s[i] = { ...s[i], ...patch };
  return { ...r, steps: s };
};

function refusal(value: unknown): string {
  try {
    prepareInit(encodeInit(value), BUREAU);
  } catch (e) {
    if (e instanceof PayloadError) return e.message;
    throw e;
  }
  return 'accepted';
}

describe('prepareInit', () => {
  it('decodes every step the codec knows and fingerprints the exact bytes', () => {
    const init = prepareInit(encodeInit(initRequest()), BUREAU);
    expect(init.role).toBe('seller');
    expect(init.agent).toBe('9');
    expect(init.steps).toHaveLength(4);

    const [key, wallet, register, seller] = init.steps;
    if (key?.kind !== 'update' || wallet?.kind !== 'update' || register?.kind !== 'update' || seller?.kind !== 'sponsored') throw new Error('unexpected kinds');
    expect(key.contract).toEqual({ index: 12801n, subindex: 0n });
    expect(key.decoded?.checks[0]).toContain('verifies');
    expect(key.decoded?.fields).toContainEqual(['externalKey.namespace', 'ccdtab:session-v1']);
    expect(key.fingerprint).toBe(toHex(sha256(key.parameter)));

    expect(wallet.decoded?.fields).toContainEqual(['tokenId', '7']);
    expect(register.decoded).toBeNull();
    expect(toHex(register.parameter)).toBe('deadbeef');
    expect(seller.decoded.fields).toContainEqual(['sellerToken', '9']);
    expect(seller.decoded.fields).toContainEqual(['policy.maxTabLimit', '50000000']);
  });

  it('turns an openLine step into a link to the consent page carrying the proposal', () => {
    const init = prepareInit(encodeInit(initRequest({ role: 'buyer', steps: [{ kind: 'openLine', label: 'Open the line', buyerToken: '7', proposal }] })), BUREAU);
    const step = init.steps[0];
    if (step?.kind !== 'openLine') throw new Error('expected openLine');
    expect(step.href.startsWith('/line/7#p=')).toBe(true);
    expect(decodeJsonBase64url(fragmentParam(step.href.split('#')[1] ?? '', 'p') ?? '')).toEqual(proposal);
  });

  it.each([
    ['another network', { ...initRequest(), network: 'mainnet' }, 'InitRequestV1'],
    ['an unknown top-level field', { ...initRequest(), returnTo: 'https://evil.example' }, 'InitRequestV1'],
    ['no steps', { ...initRequest(), steps: [] }, 'InitRequestV1'],
    ['nine steps', { ...initRequest(), steps: Array.from({ length: 9 }, () => steps(initRequest())[2]) }, 'InitRequestV1'],
    ['a bad sender', { ...initRequest(), sender: 'not-an-address' }, 'InitRequestV1'],
    ['attached CCD', withStep(0, { amount: '1' }), 'InitRequestV1'],
    ['uppercase hex', withStep(2, { parameter: 'DEADBEEF' }), 'InitRequestV1'],
    ['an unknown step kind', withStep(0, { kind: 'transfer' }), 'InitRequestV1'],
    ['a disallowed entrypoint', withStep(2, { receiveName: 'CIS-8004.transfer' }), 'not an onboarding call'],
    ['openLine as a plain update', withStep(2, { receiveName: 'tab_bureau.openLine', contract: { index: BUREAU.toString(), subindex: '0' } }), 'not an onboarding call'],
    ['another registry instance', withStep(1, { contract: { index: '99', subindex: '0' } }), 'must go to <12802,0>'],
    ['the bureau on another instance', withStep(1, { receiveName: 'tab_bureau.registerSeller', contract: { index: '1', subindex: '0' } }), `must go to <${BUREAU},0>`],
    ['zero energy', withStep(2, { maxEnergy: '0' }), 'energy'],
    ['too much energy', withStep(2, { maxEnergy: '1000001' }), 'energy'],
    ['a parameter that does not decode', withStep(1, { parameter: '00' }), 'does not decode as CIS-8004.setAgentWallet'],
    ['a sponsored parameter that does not decode', withStep(3, { parameter: '00' }), 'does not decode as tab_bureau.registerSeller'],
    ['a key proof for another account', withStep(0, { parameter: registerKeyParam(OTHER) }), 'does not verify'],
    ['a key proof by another key', withStep(0, { parameter: registerKeyParam(undefined, new Uint8Array(32).fill(0x55)) }), 'does not verify'],
    ['an agent wallet that is the signing owner', withStep(1, { parameter: setWalletParam(OWNER) }), 'the agent wallet must be a different account from the owner'],
    ['a key bound outside the session namespace', withStep(0, { parameter: registerKeyParam(OWNER, undefined, 'ccdtab:attestor-v1') }), 'not a ccdtab:session-v1 session key'],
  ])('refuses %s', (_n, value, words) => {
    expect(refusal(value)).toContain(words);
  });

  it('refuses a payload that is not base64url JSON', () => {
    expect(() => prepareInit('%%%', BUREAU)).toThrow(PayloadError);
  });
});
