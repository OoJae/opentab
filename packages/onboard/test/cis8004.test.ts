import { fromHex, TESTNET_CIS8, toHex } from '@opentab/codec';
import { describe, expect, it } from 'vitest';
import { decodeRegisterAgentParams, decodeSetAgentUriParams, encodeRegisterAgentParams, encodeSetAgentUriParams } from '../src/cis8004.js';
import { schemaSerialize, tokenIdHex } from './fakes.js';

describe('register parameter', () => {
  it('matches what the hosted MCP build_register returned on 19 Nov 2026', () => {
    // build_register { sender: CI_OWNER, agent_uri: "https://ci.opentab.invalid/cards/probe.json", metadata_hash_hex: null }
    const recorded = '012b00000068747470733a2f2f63692e6f70656e7461622e696e76616c69642f63617264732f70726f62652e6a736f6e000000000000';
    const ours = encodeRegisterAgentParams({ agentUri: 'https://ci.opentab.invalid/cards/probe.json', metadataHash: null, externalReference: null, initialMetadata: [] });
    expect(toHex(ours)).toBe(recorded);
  });

  it.each([
    ['empty', { agentUri: null, metadataHash: null, externalReference: null, initialMetadata: [] }],
    ['uri and hash', { agentUri: 'https://opentab.example/cards/a.json', metadataHash: fromHex('11'.repeat(32)), externalReference: null, initialMetadata: [] }],
    [
      'external reference and metadata',
      {
        agentUri: 'é',
        metadataHash: null,
        externalReference: { contract: TESTNET_CIS8, kind: 'Cis8' as const, key: { namespace: 'ccdtab:session-v1', keyType: 'ed25519', publicKey: fromHex('22'.repeat(32)) } },
        initialMetadata: [{ key: 'ccd-tab', value: fromHex('0102') }],
      },
    ],
  ])('equals the live module schema serialization (%s)', (_name, p) => {
    const json = {
      agent_uri: p.agentUri === null ? { None: [] } : { Some: [p.agentUri] },
      metadata_hash: p.metadataHash === null ? { None: [] } : { Some: [Array.from(p.metadataHash)] },
      external_reference:
        p.externalReference === null
          ? { None: [] }
          : {
              Some: [
                {
                  contract_address: { index: Number(p.externalReference.contract.index), subindex: 0 },
                  kind: { Cis8: [{ namespace: p.externalReference.key.namespace, key_type: p.externalReference.key.keyType, public_key: Array.from(p.externalReference.key.publicKey) }] },
                },
              ],
            },
      initial_metadata: p.initialMetadata.map((m) => ({ key: m.key, value: Array.from(m.value) })),
    };
    const ours = encodeRegisterAgentParams(p);
    expect(toHex(ours)).toBe(schemaSerialize('CIS-8004', 'register', json));
    expect(decodeRegisterAgentParams(ours)).toEqual(p);
  });

  it('refuses trailing bytes and a bad option tag', () => {
    const ok = encodeRegisterAgentParams({ agentUri: null, metadataHash: null, externalReference: null, initialMetadata: [] });
    expect(() => decodeRegisterAgentParams(Uint8Array.of(...ok, 0))).toThrow();
    expect(() => decodeRegisterAgentParams(Uint8Array.of(2, ...ok.subarray(1)))).toThrow();
  });
});

describe('setAgentURI parameter', () => {
  it('matches what the hosted MCP build_set_agent_uri returned on 19 Nov 2026', () => {
    const recorded = `080500000000000000012400000068747470733a2f2f6f70656e7461622e6578616d706c652f63617264732f782e6a736f6e01${'11'.repeat(32)}`;
    const ours = encodeSetAgentUriParams({ tokenId: 5n, agentUri: 'https://opentab.example/cards/x.json', metadataHash: fromHex('11'.repeat(32)) });
    expect(toHex(ours)).toBe(recorded);
  });

  it('equals the live module schema serialization and round-trips', () => {
    const p = { tokenId: 1234567n, agentUri: null, metadataHash: fromHex('ab'.repeat(32)) };
    const json = { token_id: tokenIdHex(p.tokenId), agent_uri: { None: [] }, metadata_hash: { Some: [Array.from(p.metadataHash)] } };
    expect(toHex(encodeSetAgentUriParams(p))).toBe(schemaSerialize('CIS-8004', 'setAgentURI', json));
    expect(decodeSetAgentUriParams(encodeSetAgentUriParams(p))).toEqual(p);
  });
});
