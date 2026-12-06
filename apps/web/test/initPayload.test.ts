import { ed25519KeyId, evmAddress, secp256k1KeyId, sha256, TESTNET_CIS8, toHex } from '@opentab/codec';
import { describe, expect, it } from 'vitest';
import { companionLabel, companionUrl } from '../../../packages/cli/src/commands/initLink.js';
import { RECEIVE } from '../../../packages/onboard/src/cis8004.js';
import { decodeJsonBase64url, fragmentParam, PayloadError } from '../src/lib/base64url.js';
import { agentText, callTitle, prepareInit } from '../src/lib/initPayload.js';
import { EVM_NAMESPACE, EVM_SESSION_PUB, OTHER, OWNER, SESSION_PUB, SESSION_SEED } from './fakes.js';
import {
  BUREAU,
  CARD_URI,
  encodeInit,
  evmProof,
  evmProposal,
  evmRegisterKeyParam,
  initRequest,
  proposal,
  registerAgentParam,
  registerKeyParam,
  registerSellerParam,
  setAgentUriParam,
  setWalletParam,
} from './payloads.js';

type Json = Record<string, unknown>;
const steps = (r: Json): Json[] => r['steps'] as Json[];
const withStep = (i: number, patch: Json): Json => {
  const r = initRequest();
  const s = steps(r).slice();
  s[i] = { ...s[i], ...patch };
  return { ...r, steps: s };
};
/** A one-step link, as `opentab init` prints them, with no `agent` unless one is given. */
const oneStep = (step: Json, agent?: string): Json => {
  const r = initRequest({ steps: [step] });
  delete r['agent'];
  return agent === undefined ? r : { ...r, agent };
};
const update = (receiveName: string, parameter: string, index = '12802'): Json => ({ kind: 'update', label: 'x', contract: { index, subindex: '0' }, receiveName, maxEnergy: '30000', parameter });
/** A buyer's one-step link for agent #7, as `opentab init --role buyer` prints them after register. */
const buyerStep = (step: Json, role: 'buyer' | 'seller' = 'buyer'): Json => initRequest({ role, agent: '7', steps: [step] });
const bindKey = (parameter: string): Json => update('CIS-8.registerExternalKey', parameter, '12801');
const EVM_ID = secp256k1KeyId(EVM_SESSION_PUB, EVM_NAMESPACE);
/** The TEST-ONLY EVM key's proof for the owner with the other recovery id, which recovers another key. */
function otherV(): Uint8Array {
  const sig = evmProof(OWNER, EVM_ID);
  sig[64] = sig[64] === 27 ? 28 : 27;
  return sig;
}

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

    expect(wallet.decoded?.fields).toContainEqual(['tokenId', '9']);
    expect(wallet.decoded?.checks).toContain('The call is for agent #9, the agent this link onboards.');
    // register is decoded with @opentab/onboard's codec: the URI and card hash it registers.
    expect(register.decoded?.fields).toContainEqual(['agentUri', CARD_URI]);
    expect(register.decoded?.fields).toContainEqual(['metadataHash', 'ab'.repeat(32)]);
    expect(toHex(register.parameter)).toBe(registerAgentParam());
    expect(seller.decoded.fields).toContainEqual(['sellerToken', '9']);
    expect(seller.decoded.fields).toContainEqual(['policy.maxTabLimit', '50000000']);
  });

  it('turns an openLine step into a link to the consent page carrying the proposal', () => {
    const init = prepareInit(encodeInit(initRequest({ role: 'buyer', agent: '7', steps: [{ kind: 'openLine', label: 'Open the line', buyerToken: '7', proposal }] })), BUREAU);
    const step = init.steps[0];
    if (step?.kind !== 'openLine') throw new Error('expected openLine');
    expect(step.href.startsWith('/line/7#p=')).toBe(true);
    expect(decodeJsonBase64url(fragmentParam(step.href.split('#')[1] ?? '', 'p') ?? '')).toEqual(proposal);
  });

  it('decodes a buyer’s EVM session key registration and checks its ethereum-personal-sign proof', () => {
    const init = prepareInit(encodeInit(buyerStep(bindKey(evmRegisterKeyParam()))), BUREAU);
    const step = init.steps[0];
    if (step?.kind !== 'update') throw new Error('expected an update');
    expect(step.decoded?.fields).toContainEqual(['externalKey.namespace', EVM_NAMESPACE]);
    expect(step.decoded?.fields).toContainEqual(['externalKey.keyType', 'secp256k1-compressed']);
    expect(step.decoded?.fields).toContainEqual(['externalKey.publicKey', toHex(EVM_SESSION_PUB)]);
    expect(step.decoded?.fields).toContainEqual(['proof.scheme', 'ethereum-personal-sign']);
    expect(step.decoded?.checks[0]).toBe('The key ownership proof (ethereum-personal-sign) verifies for this account (CIS-8 canonical message).');
    expect(step.decoded?.checks[1]).toContain(evmAddress(EVM_SESSION_PUB));
    expect(step.decoded?.checks[1]).toContain(EVM_NAMESPACE);
  });

  it('turns an openLine step for an EVM key into a link carrying its namespace', () => {
    const init = prepareInit(encodeInit(buyerStep({ kind: 'openLine', label: 'Open the line', buyerToken: '7', proposal: evmProposal })), BUREAU);
    const step = init.steps[0];
    if (step?.kind !== 'openLine') throw new Error('expected openLine');
    expect(decodeJsonBase64url(fragmentParam(step.href.split('#')[1] ?? '', 'p') ?? '')).toEqual(evmProposal);
  });

  it.each([
    ['an EVM key in a seller’s link', buyerStep(bindKey(evmRegisterKeyParam()), 'seller'), 'only a buyer binds an EVM (secp256k1) session key'],
    ['an EVM key with a solana-ed25519 proof', buyerStep(bindKey(evmRegisterKeyParam(OWNER, { scheme: 'solana-ed25519' }))), 'does not carry an ethereum-personal-sign proof'],
    ['an ed25519 key with an ethereum-personal-sign proof', buyerStep(bindKey(evmRegisterKeyParam(OWNER, { externalKey: ed25519KeyId(SESSION_PUB) }))), 'not an ed25519 key with a solana-ed25519 proof'],
    ['an ed25519 key under eip155', buyerStep(bindKey(registerKeyParam(OWNER, SESSION_SEED, EVM_NAMESPACE))), 'not a ccdtab:session-v1 session key'],
    ['an EVM key under ccdtab:session-v1', buyerStep(bindKey(evmRegisterKeyParam(OWNER, { externalKey: { namespace: 'ccdtab:session-v1' } }))), 'not under an eip155:<chain id> namespace'],
    ['an EVM key under eip155:0', buyerStep(bindKey(evmRegisterKeyParam(OWNER, { externalKey: { namespace: 'eip155:0' } }))), 'not under an eip155:<chain id> namespace'],
    ['an EVM key under a chain id with a leading 0', buyerStep(bindKey(evmRegisterKeyParam(OWNER, { externalKey: { namespace: 'eip155:084532' } }))), 'not under an eip155:<chain id> namespace'],
    ['an EVM key of 33 bytes with a bad prefix', buyerStep(bindKey(evmRegisterKeyParam(OWNER, { externalKey: { publicKey: Uint8Array.of(4, ...EVM_SESSION_PUB.subarray(1)) } }))), 'not a 33-byte compressed secp256k1 key'],
    ['an EVM key of 32 bytes', buyerStep(bindKey(evmRegisterKeyParam(OWNER, { externalKey: { publicKey: EVM_SESSION_PUB.subarray(1) } }))), 'not a 33-byte compressed secp256k1 key'],
    ['an EVM proof for another account', buyerStep(bindKey(evmRegisterKeyParam(OWNER, { signature: evmProof(OTHER, EVM_ID) }))), 'does not verify'],
    ['an EVM proof by another key', buyerStep(bindKey(evmRegisterKeyParam(OWNER, { signature: evmProof(OWNER, EVM_ID, new Uint8Array(32).fill(0x47)) }))), 'does not verify'],
    ['an EVM proof whose v recovers another key', buyerStep(bindKey(evmRegisterKeyParam(OWNER, { signature: otherV() }))), 'does not verify'],
    ['a 64-byte EVM proof', buyerStep(bindKey(evmRegisterKeyParam(OWNER, { signature: evmProof(OWNER, EVM_ID).subarray(0, 64) }))), 'does not verify'],
    ['an openLine for an EVM key of 33 bytes with a bad prefix', buyerStep({ kind: 'openLine', label: 'x', buyerToken: '7', proposal: { ...evmProposal, sessionKey: `05${evmProposal.sessionKey.slice(2)}` } }), 'step 1: the line proposal\'s session key is not usable: A 33-byte EVM session key must start with 02 or 03'],
    ['an openLine for an EVM key under eip155:0', buyerStep({ kind: 'openLine', label: 'x', buyerToken: '7', proposal: { ...evmProposal, sessionKeyNamespace: 'eip155:0' } }), 'no leading zero'],
    ['an openLine for an EVM key with no namespace', buyerStep({ kind: 'openLine', label: 'x', buyerToken: '7', proposal: { ...evmProposal, sessionKeyNamespace: undefined } }), 'needs its eip155'],
    ['an openLine for an ed25519 key under eip155', buyerStep({ kind: 'openLine', label: 'x', buyerToken: '7', proposal: { ...proposal, sessionKeyNamespace: EVM_NAMESPACE } }), 'not under an eip155 namespace'],
  ])('refuses %s', (_n, value, words) => {
    expect(refusal(value)).toContain(words);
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
    ['a register parameter that does not decode', withStep(2, { parameter: 'deadbeef' }), 'does not decode as CIS-8004.register'],
    ['a setAgentURI parameter that does not decode', withStep(2, { receiveName: 'CIS-8004.setAgentURI', parameter: 'deadbeef' }), 'does not decode as CIS-8004.setAgentURI'],
    ['a setAgentURI for another agent than the link’s', withStep(2, { receiveName: 'CIS-8004.setAgentURI', parameter: setAgentUriParam(7n) }), 'the call is for agent #7, not agent #9'],
    ['a setAgentWallet for another agent than the link’s', withStep(1, { parameter: setWalletParam(undefined, 7n) }), 'the call is for agent #7, not agent #9'],
    ['a sponsored parameter that does not decode', withStep(3, { parameter: '00' }), 'does not decode as tab_bureau.registerSeller'],
    ['a key proof for another account', withStep(0, { parameter: registerKeyParam(OTHER) }), 'does not verify'],
    ['a key proof by another key', withStep(0, { parameter: registerKeyParam(undefined, new Uint8Array(32).fill(0x55)) }), 'does not verify'],
    ['an agent wallet that is the signing owner', withStep(1, { parameter: setWalletParam(OWNER) }), 'the agent wallet must be a different account from the owner'],
    ['a key bound outside the session namespace', withStep(0, { parameter: registerKeyParam(OWNER, undefined, 'ccdtab:attestor-v1') }), 'not a ccdtab:session-v1 session key'],
    // A link that names no agent may not act on one: opentab init names it in every link after register.
    ['a setAgentURI on any token in a link that names no agent', oneStep(update('CIS-8004.setAgentURI', setAgentUriParam(1492n))), 'step 1: the link names no agent'],
    ['a setAgentWallet in a link that names no agent', oneStep(update('CIS-8004.setAgentWallet', setWalletParam(undefined, 1492n))), 'step 1: the link names no agent'],
    ['a setMetadata in a link that names no agent', oneStep(update('CIS-8004.setMetadata', 'deadbeef')), 'step 1: the link names no agent'],
    ['a registerSeller in a link that names no agent', oneStep({ kind: 'sponsored', label: 'x', entrypoint: 'registerSeller', parameter: registerSellerParam() }), 'step 1: the link names no agent'],
    ['an openLine in a link that names no agent', oneStep({ kind: 'openLine', label: 'x', buyerToken: '7', proposal }), 'step 1: the link names no agent'],
    ['an agent call after a register step, with no agent named', { ...oneStep(update('CIS-8004.register', registerAgentParam())), steps: [update('CIS-8004.register', registerAgentParam()), update('CIS-8004.setAgentURI', setAgentUriParam(1492n))] }, 'step 2: the link names no agent'],
    ['a registerSeller for another agent than the link’s', withStep(3, { parameter: registerSellerParam(7n) }), 'the call is for agent #7, not agent #9'],
    ['an openLine for another agent than the link’s', initRequest({ role: 'buyer', steps: [{ kind: 'openLine', label: 'x', buyerToken: '7', proposal }] }), 'the line is for agent #7, not agent #9'],
    // The card URI is shown as it will be pinned: no hidden characters, https only.
    ['a card URI with a right-to-left override', withStep(2, { parameter: registerAgentParam('https://cards.acme.example/\u202enosj.evil') }), 'other than printable ASCII'],
    ['a setAgentURI with a right-to-left override', oneStep(update('CIS-8004.setAgentURI', setAgentUriParam(9n, 'https://cards.acme.example/\u202enosj.evil')), '9'), 'other than printable ASCII'],
    ['a card URI with a zero-width space', withStep(2, { parameter: registerAgentParam('https://cards.acme\u200b.example/c.json') }), 'other than printable ASCII'],
    ['a card URI with a look-alike host', withStep(2, { parameter: registerAgentParam('https://cards.\u0430cme.example/c.json') }), 'other than printable ASCII'],
    ['a card URI with a newline', withStep(2, { parameter: registerAgentParam('https://cards.acme.example/\nc.json') }), 'other than printable ASCII'],
    ['a javascript: card URI', withStep(2, { parameter: registerAgentParam('javascript:alert(1)') }), 'not an https URL'],
    ['an http card URI', oneStep(update('CIS-8004.setAgentURI', setAgentUriParam(9n, 'http://cards.acme.example/c.json')), '9'), 'not an https URL'],
    ['a card URI with credentials', withStep(2, { parameter: registerAgentParam('https://user:pw@cards.acme.example/c.json') }), 'carries credentials'],
    ['a card URI that is not a URL', withStep(2, { parameter: registerAgentParam('cards.acme.example') }), 'not a URL'],
    ['a register that pins no card', withStep(2, { parameter: registerAgentParam(null) }), 'pins no card URI'],
    ['a setAgentURI that clears the card', oneStep(update('CIS-8004.setAgentURI', setAgentUriParam(9n, null)), '9'), 'pins no card URI'],
    ['a register with initial metadata', withStep(2, { parameter: registerAgentParam(undefined, { initialMetadata: [{ key: 'x', value: new Uint8Array([1]) }] }) }), 'never sets'],
    [
      'a register with an external reference',
      withStep(2, { parameter: registerAgentParam(undefined, { externalReference: { contract: TESTNET_CIS8, kind: 'Cis8', key: ed25519KeyId(SESSION_PUB) } }) }),
      'never sets',
    ],
  ])('refuses %s', (_n, value, words) => {
    expect(refusal(value)).toContain(words);
  });

  it('refuses a payload that is not base64url JSON', () => {
    expect(() => prepareInit('%%%', BUREAU)).toThrow(PayloadError);
  });

  it('says the card URI was checked', () => {
    const init = prepareInit(encodeInit(oneStep(update('CIS-8004.setAgentURI', setAgentUriParam(9n)), '9')), BUREAU);
    const step = init.steps[0];
    if (step?.kind !== 'update') throw new Error('expected an update');
    expect(step.decoded?.checks).toEqual(['The call is for agent #9, the agent this link onboards.', 'The card URI is a plain https URL in printable ASCII, shown exactly as it will be pinned.']);
  });

  it('names the link’s agent, the step that registers one, or none', () => {
    expect(agentText(prepareInit(encodeInit(initRequest()), BUREAU))).toBe('#9');
    expect(agentText(prepareInit(encodeInit(oneStep(update('CIS-8004.register', registerAgentParam()))), BUREAU))).toBe('a new agent, registered in step 1');
    // Not "registered in step 1" for a link that registers nothing.
    expect(agentText(prepareInit(encodeInit(oneStep(update('CIS-8.registerExternalKey', registerKeyParam(), '12801'))), BUREAU))).toBe('none named by the link');
  });
});

/**
 * The link `opentab init` prints for a step that waits for the owner (packages/cli, initLink.ts):
 * this page must take it as it is. Imported by path, as the CLI's own code.
 */
describe('the companion link opentab init prints', () => {
  const payload = (receiveName: string, contract: { index: string; subindex: string }, parameterHex: string) =>
    ({ kind: 'UpdateContract', sender: OWNER, contract, receiveName, amountMicroCcd: '0', parameterHex, maxContractExecutionEnergy: '2673' }) as const;

  it.each([
    ['CIS-8004.register', { index: '12802', subindex: '0' }, registerAgentParam(), 'agentUri'],
    ['CIS-8004.setAgentWallet', { index: '12802', subindex: '0' }, setWalletParam(), 'tokenId'],
    ['CIS-8.registerExternalKey', { index: '12801', subindex: '0' }, registerKeyParam(), 'externalKey.namespace'],
    // A buyer's EVM session key (opentab init --key-type secp256k1), with its ethereum-personal-sign proof.
    ['CIS-8.registerExternalKey', { index: '12801', subindex: '0' }, evmRegisterKeyParam(), 'proof.scheme'],
    // The badge step (decoded: the token, the card URI and its hash) and a seller's last owner call.
    ['CIS-8004.setAgentURI', { index: '12802', subindex: '0' }, setAgentUriParam(7n), 'metadataHash'],
    ['tab_bureau.registerSeller', { index: BUREAU.toString(), subindex: '0' }, registerSellerParam(7n), 'policy.maxTabLimit'],
  ] as const)('is accepted for %s', (receiveName, contract, parameterHex, decodedField) => {
    const url = companionUrl('https://app.useopentab.com/', { role: 'buyer', agent: '7', label: companionLabel(receiveName), payload: payload(receiveName, contract, parameterHex) });
    expect(url.startsWith('https://app.useopentab.com/init#p=')).toBe(true);
    const init = prepareInit(fragmentParam(new URL(url).hash, 'p') ?? '', BUREAU);
    expect(init).toMatchObject({ role: 'buyer', sender: OWNER, agent: '7' });
    const step = init.steps[0];
    if (step?.kind !== 'update') throw new Error('expected one update step');
    expect(init.steps).toHaveLength(1);
    expect(step.receiveName).toBe(receiveName);
    expect(step.maxEnergy).toBe(2673n);
    expect(step.label).toBe(companionLabel(receiveName));
    // The page's title for the call is the CLI's label, so a link the CLI printed shows no second label.
    expect(callTitle(step)).toBe(step.label);
    expect(toHex(step.parameter)).toBe(parameterHex);
    if (decodedField === null) expect(step.decoded).toBeNull();
    else expect(step.decoded?.fields.map(([k]) => k)).toContain(decodedField);
  });

  it('titles every call the CLI labels with the CLI’s own label', () => {
    for (const receiveName of Object.values(RECEIVE)) {
      const kind = receiveName === 'tab_bureau.registerSeller' ? ({ kind: 'sponsored', entrypoint: 'registerSeller' } as const) : ({ kind: 'update', receiveName } as const);
      expect(callTitle(kind)).toBe(companionLabel(receiveName));
    }
  });

  it('carries no agent before registration, and never attached CCD', () => {
    const url = companionUrl('https://app.useopentab.com', { role: 'seller', agent: null, label: 'x', payload: payload('CIS-8004.register', { index: '12802', subindex: '0' }, registerAgentParam()) });
    expect(prepareInit(fragmentParam(new URL(url).hash, 'p') ?? '', BUREAU).agent).toBeNull();
    expect(() => companionUrl('https://app.useopentab.com', { role: 'seller', agent: null, label: 'x', payload: { ...payload('CIS-8004.register', { index: '12802', subindex: '0' }, 'ab'), amountMicroCcd: '1' } })).toThrow(/never attaches CCD/);
  });
});
