/**
 * The pure parts of the ERC-8004 scripts (scripts/testnet/erc8004-lib.ts, evm-keys.ts,
 * erc8004-consent.ts): which key belongs to which agent and owner, the exact Concordium parameters
 * they send, the consent value, the registration file and the deployment record. No network, no key.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { decodeRegisterExternalKeyParams, fromHex, secp256k1KeyId, toHex } from '../../packages/codec/src/index.js';
import { parseConsentValue, registrationsOf, scoutRegistration } from '../../packages/erc8004-export/src/core.js';
import { consentValue } from '../../scripts/testnet/erc8004-consent.js';
import { bindPlan, consentUpdate, deploymentRecord, EVM_KEYS, PLACEHOLDER_SIGNATURE, recordedAgentId, selectKeys } from '../../scripts/testnet/erc8004-lib.js';
import { addressLines } from '../../scripts/testnet/evm-keys.js';
import { ACCOUNTS } from '../../scripts/testnet/register-agents.js';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const FIXTURE = JSON.parse(readFileSync(path.join(ROOT, 'packages/codec/test/fixtures/cis8-evm-canonical.json'), 'utf8')) as {
  vectors: { name: string; publicKeyCompressed: string; canonicalHex: string; signature?: string }[];
  keys: { name: string; publicKeyCompressed: string; address: string }[];
};
const METER = FIXTURE.vectors.find((v) => v.name.startsWith('meter'))!;
const meterKey = secp256k1KeyId(fromHex(METER.publicKeyCompressed, 33));

describe('the EVM keys of Feature A', () => {
  it('bind meter and notary under O1 and scout under O2, to their agents', () => {
    expect(EVM_KEYS.map((k) => [k.keyName, k.token, k.owner])).toEqual([
      ['meter-erc8004', 1494n, 'O1'],
      ['notary-erc8004', 1495n, 'O1'],
      ['scout-erc8004', 1492n, 'O2'],
    ]);
    expect(selectKeys(undefined)).toHaveLength(3);
    expect(selectKeys('scout').map((k) => k.slug)).toEqual(['scout']);
    expect(() => selectKeys('meter,bureau')).toThrow(/unknown key in --only: bureau/);
  });

  it('prints the public fields only', () => {
    const lines = addressLines({ name: 'meter-erc8004', file: '/k/meter-erc8004.evm.json', address: '0xf626614b101CA28a5F1B6f909939edc8BAdC6598', publicKeyCompressed: meterKey.publicKey, keyId: meterKey });
    expect(lines.join('\n')).toContain('0xf626614b101CA28a5F1B6f909939edc8BAdC6598');
    expect(lines.join('\n')).not.toMatch(/privateKey/i);
  });
});

describe('bindPlan', () => {
  const def = EVM_KEYS[0]!;

  it('signs the canonical bytes the hosted MCP builds, as O1, and sends both updates from O1', () => {
    const plan = bindPlan(def, meterKey);
    expect(toHex(plan.canonical)).toBe(METER.canonicalHex);
    expect(plan.ownerAddress).toBe(ACCOUNTS.O1);
    expect(plan.register).toMatchObject({ sender: ACCOUNTS.O1, receiveName: 'CIS-8.registerExternalKey', amount: 0n });
    expect(plan.register.contract).toEqual({ index: 12801n, subindex: 0n });
    expect(plan.reference).toMatchObject({ sender: ACCOUNTS.O1, receiveName: 'CIS-8004.setExternalReference', amount: 0n });
    expect(plan.reference.contract).toEqual({ index: 12802n, subindex: 0n });
  });

  it('shows the proof as 65 zero bytes in a dry run, in the layout the signed parameter has', () => {
    const dry = decodeRegisterExternalKeyParams(bindPlan(def, meterKey).register.parameter);
    expect(dry.externalKey).toEqual(meterKey);
    expect(dry.proof.scheme).toBe('ethereum-personal-sign');
    expect(toHex(dry.proof.signature)).toBe(toHex(PLACEHOLDER_SIGNATURE));
    const testOnly = FIXTURE.vectors[0]!;
    const key = secp256k1KeyId(fromHex(testOnly.publicKeyCompressed, 33));
    const signed = bindPlan(def, key, fromHex(testOnly.signature!, 65)).register.parameter;
    expect(signed.length).toBe(bindPlan(def, key).register.parameter.length);
    expect(toHex(decodeRegisterExternalKeyParams(signed).proof.signature)).toBe(testOnly.signature);
  });

  it('sets the external reference with kind Cis8 (tag 0) to the CIS-8 registry', () => {
    const p = toHex(bindPlan(def, meterKey).reference.parameter);
    // token 1494 (AgentTokenId), Some, <12801,0>, kind 0, then the key id.
    expect(p.startsWith(`08${'d605000000000000'}01${'0132000000000000'}${'0000000000000000'}00`)).toBe(true);
  });
});

describe('the consent script', () => {
  it('writes the canonical consent from O2, or the withdrawal', () => {
    const value = consentValue({ withdraw: false, agentId: 11072n, sellers: ['1494', '1495'], notAfter: '2027-03-31T00:00:00Z' });
    const parsed = parseConsentValue(value);
    expect(parsed.kind === 'consent' && parsed.consent).toMatchObject({ owner: ACCOUNTS.O2, agentId: '11072', sellers: ['1494', '1495'] });
    expect(parseConsentValue(consentValue({ withdraw: true, agentId: 0n, sellers: [], notAfter: '' })).kind).toBe('withdrawn');
    const u = consentUpdate(value);
    expect(u).toMatchObject({ sender: ACCOUNTS.O2, receiveName: 'CIS-8004.setMetadata', amount: 0n });
    expect(toHex(u.parameter).startsWith('08d405000000000000120000006f70656e7461622e657263383030342f7631')).toBe(true);
  });
});

describe('the registration and the deployment record', () => {
  it("links Scout's ERC-8004 identity back to CIS-8004 token 1492", () => {
    const r = scoutRegistration(11072n, meterKey);
    expect(registrationsOf(r.uri)).toEqual([
      { agentId: 11072, agentRegistry: 'eip155:84532:0x8004A818BFB912233c491871b3d84c89A494BD9e' },
      { agentId: 1492, agentRegistry: 'ccd:4221332d34e1694168c2a0c0b3fd0f27:12802.0' },
    ]);
    expect(r.file).not.toHaveProperty('image');
    expect(new TextDecoder().decode(r.bytes)).not.toMatch(/compliant|trustless|guaranteed|sybil|endorsed|credit score/i);
  });

  it('keeps one record per agent and reads back its id', () => {
    const a = { slug: 'scout', concordiumToken: '1492', agentId: '11072', owner: '0x9689250C32Ed7e66c5B3BabF922b27a020099899', registerTx: '0x01', setAgentUriTx: null, registrationKeccak256: null, registeredAt: '2026-12-06T00:00:00.000Z' };
    const d = deploymentRecord(null, a);
    expect(d).toMatchObject({ network: 'base-sepolia', chainId: 84532, registryVersion: '2.0.0', agents: [a] });
    const d2 = deploymentRecord(d, { ...a, setAgentUriTx: '0x02' });
    expect(d2.agents).toHaveLength(1);
    expect(d2.agents[0]?.setAgentUriTx).toBe('0x02');
    expect(recordedAgentId(d2, 'scout')).toBe(11072n);
    expect(recordedAgentId(d2, 'meter')).toBeNull();
    expect(recordedAgentId(null, 'scout')).toBeNull();
  });
});
