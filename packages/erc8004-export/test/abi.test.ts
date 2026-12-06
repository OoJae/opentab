/**
 * The ABI codec (src/abi.ts) against viem 2.58.0, and the CIS-8004 parameters (src/ccd.ts) against
 * the live module's embedded schema through the web-sdk.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ContractName, EntrypointName, serializeUpdateContractParameters } from '@concordium/web-sdk';
import { contractAddress, encodeExternalKeyId, evmSelector, fromHex, keccak256, secp256k1KeyId, toHex, utf8 } from '@opentab/codec';
import { decodeEventLog, decodeFunctionResult, encodeAbiParameters, encodeEventTopics, encodeFunctionData, encodeFunctionResult, type Hex, toEventSelector, toFunctionSelector } from 'viem';
import { describe, expect, it } from 'vitest';
import {
  AbiError,
  decodeAbi,
  decodeCall,
  decodeNewFeedback,
  decodeResult,
  encodeAbi,
  encodeCall,
  FUNCTIONS,
  identityRegistryAbi,
  registeredAgentId,
  reputationRegistryAbi,
  topic0,
  topicOf,
} from '../src/abi.js';
import { cis8Reference, decodeGetMetadataResult, encodeGetMetadataParams, encodeSetExternalReferenceParams, encodeSetMetadataParams } from '../src/ccd.js';
import { CONSENT_KEY } from '../src/constants.js';
import { consentFor } from './world.js';

const hex = (b: Uint8Array): Hex => `0x${toHex(b)}`;
const CLIENT = '0xf626614b101CA28a5F1B6f909939edc8BAdC6598';
const HASH = keccak256(utf8('feedback'));

describe('the ABI codec matches viem', () => {
  it('has the selectors viem computes', () => {
    for (const f of Object.values(FUNCTIONS)) expect(hex(evmSelector(f.signature))).toBe(toFunctionSelector(f.signature));
    expect(topic0('NewFeedback')).toBe(toEventSelector('NewFeedback(uint256,address,uint64,int128,uint8,string,string,string,string,string,bytes32)'));
  });

  it.each([
    [7n, 10000n, 2n, 'paymentReliability', 'month', '', `data:application/json;base64,${'QUJD'.repeat(300)}`],
    [0n, -5n, 18n, 'ünïcödé', '', 'https://x', ''],
    [(1n << 256n) - 1n, (1n << 127n) - 1n, 255n, 'a'.repeat(33), 'b'.repeat(64), 'c', 'd'],
    [3n, -(1n << 127n), 0n, '', '', '', ''],
  ])('encodes giveFeedback like viem (%#)', (agentId, value, decimals, tag1, tag2, endpoint, uri) => {
    const ours = encodeCall('giveFeedback', [agentId, value, decimals, tag1, tag2, endpoint, uri, HASH]);
    const theirs = encodeFunctionData({ abi: reputationRegistryAbi, functionName: 'giveFeedback', args: [agentId, value, Number(decimals), tag1, tag2, endpoint, uri, hex(HASH)] });
    expect(hex(ours)).toBe(theirs);
    expect(decodeCall(ours)?.args).toEqual([agentId, value, decimals, tag1, tag2, endpoint, uri, HASH]);
  });

  it('encodes the other calls like viem', () => {
    expect(hex(encodeCall('revokeFeedback', [7n, 3n]))).toBe(encodeFunctionData({ abi: reputationRegistryAbi, functionName: 'revokeFeedback', args: [7n, 3n] }));
    expect(hex(encodeCall('readFeedback', [7n, CLIENT, 1n]))).toBe(encodeFunctionData({ abi: reputationRegistryAbi, functionName: 'readFeedback', args: [7n, CLIENT, 1n] }));
    expect(hex(encodeCall('getLastIndex', [7n, CLIENT]))).toBe(encodeFunctionData({ abi: reputationRegistryAbi, functionName: 'getLastIndex', args: [7n, CLIENT] }));
    expect(hex(encodeCall('register'))).toBe(encodeFunctionData({ abi: identityRegistryAbi, functionName: 'register', args: [] }));
    expect(hex(encodeCall('setAgentURI', [7n, 'data:application/json;base64,e30=']))).toBe(
      encodeFunctionData({ abi: identityRegistryAbi, functionName: 'setAgentURI', args: [7n, 'data:application/json;base64,e30='] }),
    );
    expect(hex(encodeCall('ownerOf', [7n]))).toBe(encodeFunctionData({ abi: identityRegistryAbi, functionName: 'ownerOf', args: [7n] }));
    expect(hex(encodeCall('getVersion'))).toBe('0x0d8e6e2c');
  });

  it('decodes results viem encodes', () => {
    const rf = encodeFunctionResult({ abi: reputationRegistryAbi, functionName: 'readFeedback', result: [9500n, 2, 'paymentReliability', 'month', true] });
    expect(decodeResult('readFeedback', fromHex(rf))).toEqual([9500n, 2n, 'paymentReliability', 'month', true]);
    const v = encodeFunctionResult({ abi: identityRegistryAbi, functionName: 'getVersion', result: '2.0.0' });
    expect(decodeResult('getVersion', fromHex(v))).toEqual(['2.0.0']);
    const o = encodeFunctionResult({ abi: identityRegistryAbi, functionName: 'ownerOf', result: CLIENT });
    expect(decodeResult('ownerOf', fromHex(o))).toEqual([CLIENT]);
    expect(decodeFunctionResult({ abi: identityRegistryAbi, functionName: 'getVersion', data: hex(encodeAbi(['string'], ['2.0.0'])) })).toBe('2.0.0');
  });

  it('decodes a NewFeedback log viem encodes, checking the tag1 topic', () => {
    const topics = encodeEventTopics({ abi: reputationRegistryAbi, eventName: 'NewFeedback', args: { agentId: 7n, clientAddress: CLIENT, indexedTag1: 'paymentReliability' } });
    const data = encodeAbiParameters(
      [{ type: 'uint64' }, { type: 'int128' }, { type: 'uint8' }, { type: 'string' }, { type: 'string' }, { type: 'string' }, { type: 'string' }, { type: 'bytes32' }],
      [2n, 10000n, 2, 'paymentReliability', 'month', '', 'data:application/json;base64,e30=', hex(HASH)],
    );
    expect(topics[0]).toBe(topic0('NewFeedback'));
    expect(topics[1]).toBe(topicOf(7n));
    expect(topics[2]).toBe(topicOf(CLIENT).toLowerCase());
    const log = { address: '0x8004B663056A597Dffe9eCcC1965A193B7388713', topics: topics as string[], data: fromHex(data), blockNumber: 1n, blockHash: `0x${'00'.repeat(32)}`, transactionHash: `0x${'11'.repeat(32)}`, logIndex: 0 };
    const ours = decodeNewFeedback(log);
    const theirs = decodeEventLog({ abi: reputationRegistryAbi, eventName: 'NewFeedback', topics: topics as [Hex, ...Hex[]], data });
    expect(ours).toMatchObject({ agentId: 7n, clientAddress: CLIENT, feedbackIndex: 2n, value: 10000n, valueDecimals: 2, tag1: 'paymentReliability', tag2: 'month', endpoint: '', feedbackUri: 'data:application/json;base64,e30=' });
    expect(theirs.args.feedbackIndex).toBe(2n);
    expect(toHex(ours.feedbackHash)).toBe(toHex(HASH));
    expect(() => decodeNewFeedback({ ...log, topics: [...topics.slice(0, 3), topicOf(1n)] as string[] })).toThrow(/tag1 topic/);
    expect(() => decodeNewFeedback({ ...log, topics: [topic0('FeedbackRevoked'), ...topics.slice(1)] as string[] })).toThrow(/not a NewFeedback/);
  });

  it('reads the agent id of a Registered log', () => {
    const topics = encodeEventTopics({ abi: identityRegistryAbi, eventName: 'Registered', args: { agentId: 42n, owner: CLIENT } });
    expect(registeredAgentId({ address: '0x', topics: topics as string[], data: new Uint8Array(), blockNumber: 1n, blockHash: '', transactionHash: '', logIndex: 0 })).toBe(42n);
  });

  it('decodes strictly', () => {
    expect(() => decodeAbi(['address'], fromHex(`ff${'00'.repeat(11)}${'11'.repeat(20)}`))).toThrow(/dirty/);
    expect(() => decodeAbi(['bool'], encodeAbi(['uint256'], [2n]))).toThrow(/bool/);
    expect(() => decodeAbi(['uint8'], encodeAbi(['uint256'], [256n]))).toThrow(/range/);
    expect(() => decodeAbi(['string'], encodeAbi(['uint256'], [4096n]))).toThrow(AbiError);
    const s = encodeAbi(['string'], ['abc']);
    s[63] = 200;
    expect(() => decodeAbi(['string'], s)).toThrow(/length out of bounds/);
    expect(() => encodeAbi(['uint8'], [256n])).toThrow(/range/);
    expect(() => encodeAbi(['int128'], [1n << 127n])).toThrow(/range/);
  });
});

describe('CIS-8004 parameters match the live module schema', () => {
  const schema = readFileSync(join(import.meta.dirname, '..', '..', '..', 'contracts', 'tab_bureau', 'tests', 'fixtures', 'cis8004.schema.bin'));
  const ab = schema.buffer.slice(schema.byteOffset, schema.byteOffset + schema.byteLength);
  const serialize = (entrypoint: string, json: unknown) =>
    toHex(new Uint8Array(serializeUpdateContractParameters(ContractName.fromString('CIS-8004'), EntrypointName.fromString(entrypoint), json, ab).buffer));
  const tokenHex = '0000000000000000';
  const token1492 = (() => {
    const b = new Uint8Array(8);
    new DataView(b.buffer).setBigUint64(0, 1492n, true);
    return toHex(b);
  })();

  it('setMetadata(token, key, value)', () => {
    const value = consentFor('7');
    expect(toHex(encodeSetMetadataParams({ tokenId: 1492n, key: CONSENT_KEY, value }))).toBe(serialize('setMetadata', { token_id: token1492, key: CONSENT_KEY, value: Array.from(value) }));
    expect(toHex(encodeSetMetadataParams({ tokenId: 0n, key: 'k', value: new Uint8Array() }))).toBe(serialize('setMetadata', { token_id: tokenHex, key: 'k', value: [] }));
  });

  it('setExternalReference(token, Some(Cis8 key)) and None', () => {
    const key = secp256k1KeyId(fromHex('032f91bb17adf1115c431694335100e71068dbc2f9856b4ada034c7c75b10d71fb', 33));
    const json = {
      token_id: token1492,
      external_reference: { Some: [{ contract_address: { index: 12801, subindex: 0 }, kind: { Cis8: [{ namespace: key.namespace, key_type: key.keyType, public_key: Array.from(key.publicKey) }] } }] },
    };
    expect(toHex(encodeSetExternalReferenceParams({ tokenId: 1492n, externalReference: cis8Reference(key) }))).toBe(serialize('setExternalReference', json));
    expect(toHex(encodeSetExternalReferenceParams({ tokenId: 1492n, externalReference: null }))).toBe(serialize('setExternalReference', { token_id: token1492, external_reference: { None: [] } }));
    // The reference names the CIS-8 registry, kind Cis8 (tag 0), and the 77-byte key id.
    const p = encodeSetExternalReferenceParams({ tokenId: 1492n, externalReference: cis8Reference(key, contractAddress(12801n)) });
    expect(toHex(p)).toBe(`08${token1492}01${'0132000000000000'}${'0000000000000000'}00${toHex(encodeExternalKeyId(key))}`);
  });

  it('getMetadata parameter and result', () => {
    expect(toHex(encodeGetMetadataParams(1492n, CONSENT_KEY))).toBe(`08${token1492}12000000${toHex(utf8(CONSENT_KEY))}`);
    expect(decodeGetMetadataResult(fromHex('00'))).toBeNull();
    expect(toHex(decodeGetMetadataResult(fromHex('0103000000616263'))!)).toBe('616263');
    expect(() => decodeGetMetadataResult(fromHex('010300000061626364'))).toThrow();
  });
});
