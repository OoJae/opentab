import { describe, expect, it } from 'vitest';
import {
  agentBadge,
  CIS8,
  externalKeyId,
  hasExternalReference,
  parseAgentOfResponse,
  parseGetAgentWalletNonceResponse,
  parseGetAgentWalletResponse,
  parseGetMetadataResponse,
  RegistryParseError,
  serializeAgentTokenId,
  serializeExternalReference,
  serializeGetMetadataParam,
  toHex,
} from '../src/index.js';
import { recorded } from './helpers.js';

const agentOf = (note: string) => recorded('CIS-8004.agentOf', note);

describe('CIS-8004 parameters', () => {
  it('serializes AgentTokenId as 8 then u64 LE', () => {
    expect(toHex(serializeAgentTokenId(1004n))).toBe('08ec03000000000000');
    expect(toHex(serializeAgentTokenId('0'))).toBe('080000000000000000');
    expect(toHex(serializeAgentTokenId(18446744073709551615n))).toBe('08ffffffffffffffff');
  });

  it('rejects token ids outside u64 or not integral', () => {
    expect(() => serializeAgentTokenId(-1n)).toThrow();
    expect(() => serializeAgentTokenId(1n << 64n)).toThrow();
    expect(() => serializeAgentTokenId(1.5)).toThrow();
    expect(() => serializeAgentTokenId('0x10')).toThrow();
    expect(() => serializeAgentTokenId('01')).toThrow();
  });

  it('serializes getMetadata and agentByExternalReference parameters', () => {
    expect(toHex(serializeGetMetadataParam(44n, 'topic'))).toBe('082c000000000000000500000074' + '6f706963');
    const ref = { contract: CIS8.address, kind: 'Cis8' as const, key: externalKeyId('ns', 'ed25519', 'aabb') };
    expect(toHex(serializeExternalReference(ref))).toBe(
      ['0132000000000000', '0000000000000000', '00', '020000006e73', '0700000065643235353139', '02000000aabb'].join(''),
    );
  });
});

describe('agentOf (recorded testnet responses)', () => {
  it('parses an active agent with wallet == owner and no external reference (1004)', () => {
    const v = parseAgentOfResponse(agentOf('agent 1004'), 1004n);
    expect(v).toEqual({
      tokenId: 1004n,
      ownerAccount: '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d',
      agentUri: 'https://api.sabokun.my.id/agenttrust/.well-known/agent-card.json',
      metadataHash: '3f6144046d843b7bae1b071f279e26c4dc0c4711a30b925220c1dbf94aeab564',
      externalReference: null,
      agentWallet: '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d',
      status: 'Active',
      registeredAt: 1793835617188n,
      revokedAt: null,
      revocationReason: null,
      onChainMetadata: [],
    });
    expect(agentBadge(1004n)).toBe('JyP9YLib1wYgFmztkcKJL');
  });

  it('parses a CIS-8 external reference and a separate agent wallet (882)', () => {
    const v = parseAgentOfResponse(agentOf('agent 882'), 882n);
    expect(v?.agentWallet).toBe('3TQPM3BmXjumRmj27ZFAApWJzfqJojrL2jUzX86EtjBcbggRta');
    expect(v?.ownerAccount).toBe('4XvKUB5DupfotZED6ZCP1a1tVg3KCM65fsfq6cGUzGtX3TWsnX');
    expect(v?.externalReference).toEqual({
      contract: { index: 12801n, subindex: 0n },
      kind: 'Cis8',
      key: { namespace: 'solana:devnet', keyType: 'ed25519', publicKey: '34857e4061edfd2199c57641842cc08e73133691a71f2f2ead12777ea215c846' },
    });
    expect(hasExternalReference(v!, CIS8.address, v!.externalReference!.key)).toBe(true);
    expect(hasExternalReference(v!, { index: 1n, subindex: 0n }, v!.externalReference!.key)).toBe(false);
  });

  it('parses a revoked agent with no URI, a revocation reason and on-chain metadata (44)', () => {
    const v = parseAgentOfResponse(agentOf('agent 44'), 44n);
    expect(v?.status).toBe('Revoked');
    expect(v?.agentUri).toBeNull();
    expect(v?.metadataHash).toBeNull();
    expect(v?.revokedAt).toBe(1781229627594n);
    expect(v?.revocationReason).toBe('testnet cleanup');
    expect(v?.onChainMetadata).toEqual([
      { key: 'topic', value: toHex(new TextEncoder().encode('technology')) },
      { key: 'agent_id', value: toHex(new TextEncoder().encode('probe-tech-01')) },
    ]);
  });

  it('parses an agent without a wallet (48) and a 65-byte secp256k1 key reference (7)', () => {
    expect(parseAgentOfResponse(agentOf('agent 48'), 48n)?.agentWallet).toBeNull();
    const seven = parseAgentOfResponse(agentOf('agent 7'), 7n);
    expect(seven?.externalReference?.key.keyType).toBe('secp256k1-uncompressed');
    expect(seven?.externalReference?.key.publicKey).toHaveLength(130);
    expect(parseAgentOfResponse(agentOf('agent 70'), 70n)?.onChainMetadata).toHaveLength(6);
  });

  it('returns null for a missing agent (the live module answers None, not AgentNotFound)', () => {
    expect(toHex(agentOf('agent 999999999'))).toBe('00');
    expect(parseAgentOfResponse(agentOf('agent 999999999'), 999999999n)).toBeNull();
  });
});

describe('agentOf strictness', () => {
  const good = agentOf('agent 44');

  it('rejects trailing bytes', () => {
    expect(() => parseAgentOfResponse(Uint8Array.from([...good, 0]))).toThrow(RegistryParseError);
    expect(() => parseAgentOfResponse(Uint8Array.of(0, 0))).toThrow(/trailing/);
  });

  it('rejects truncation at every length', () => {
    for (let n = 0; n < good.length; n++) {
      expect(() => parseAgentOfResponse(good.slice(0, n)), `length ${n}`).toThrow(RegistryParseError);
    }
  });

  it('rejects unknown option and status tags', () => {
    expect(() => parseAgentOfResponse(Uint8Array.of(2))).toThrow(/unknown option tag 2/);
    const v = parseAgentOfResponse(good)!;
    // Layout of agent 44: 1 + 9 + 32, then agent_uri=0, metadata_hash=0, external_reference=0,
    // agent_wallet=1+32, then the status byte.
    const statusAt = 1 + 9 + 32 + 3 + 33;
    expect(good[statusAt]).toBe(1);
    expect(v.status).toBe('Revoked');
    const badStatus = Uint8Array.from(good);
    badStatus[statusAt] = 2;
    expect(() => parseAgentOfResponse(badStatus)).toThrow(/status: unknown tag 2/);
    const badUriTag = Uint8Array.from(good);
    badUriTag[1 + 9 + 32] = 7;
    expect(() => parseAgentOfResponse(badUriTag)).toThrow(/agent_uri: unknown option tag 7/);
  });

  it('rejects an external reference kind other than Cis8', () => {
    const b = Uint8Array.from(agentOf('agent 882'));
    // 1 + 9 + 32, agent_uri (1 + 4 + len), metadata_hash (1 + 32), external_reference tag, contract (16), kind
    const uriLen = new DataView(b.buffer).getUint32(1 + 9 + 32 + 1, true);
    const kindAt = 1 + 9 + 32 + 1 + 4 + uriLen + 33 + 1 + 16;
    expect(b[kindAt]).toBe(0);
    b[kindAt] = 1;
    expect(() => parseAgentOfResponse(b)).toThrow(/external_reference.kind: unknown tag 1/);
  });

  it('rejects a token id that is not 8 bytes, or not the one asked for', () => {
    const b = Uint8Array.from(good);
    b[1] = 4;
    expect(() => parseAgentOfResponse(b)).toThrow(/token id must be 8 bytes/);
    expect(() => parseAgentOfResponse(good, 45n)).toThrow(/returned token 44, asked for 45/);
  });

  it('rejects invalid UTF-8 and oversize lengths', () => {
    const b = Uint8Array.from(agentOf('agent 1004'));
    const uriStart = 1 + 9 + 32 + 1 + 4;
    b[uriStart] = 0xff;
    expect(() => parseAgentOfResponse(b)).toThrow(/invalid UTF-8/);
    const c = Uint8Array.from(agentOf('agent 1004'));
    new DataView(c.buffer).setUint32(1 + 9 + 32 + 1, 0xffffffff, true);
    expect(() => parseAgentOfResponse(c)).toThrow(/exceeds/);
  });

  it('rejects a metadata count larger than the remaining bytes', () => {
    const b = Uint8Array.from(agentOf('agent 1004'));
    new DataView(b.buffer).setUint32(b.length - 4, 1_000_000, true);
    expect(() => parseAgentOfResponse(b)).toThrow(/truncated/);
  });
});

describe('getAgentWallet / getAgentWalletNonce / getMetadata', () => {
  it('parses Option<AccountAddress>', () => {
    expect(parseGetAgentWalletResponse(recorded('CIS-8004.getAgentWallet', 'agent 882'))).toBe(
      '3TQPM3BmXjumRmj27ZFAApWJzfqJojrL2jUzX86EtjBcbggRta',
    );
    expect(parseGetAgentWalletResponse(recorded('CIS-8004.getAgentWallet', 'agent 48'))).toBeNull();
    expect(() => parseGetAgentWalletResponse(Uint8Array.of(1, 2, 3))).toThrow(RegistryParseError);
    expect(() => parseGetAgentWalletResponse(Uint8Array.of(0, 0))).toThrow(/trailing/);
  });

  it('parses the nonce as Option<u64> (the live layout)', () => {
    expect(parseGetAgentWalletNonceResponse(recorded('CIS-8004.getAgentWalletNonce', 'agent 1004'))).toBe(0n);
    expect(parseGetAgentWalletNonceResponse(recorded('CIS-8004.getAgentWalletNonce', 'agent 882'))).toBe(1n);
    expect(parseGetAgentWalletNonceResponse(recorded('CIS-8004.getAgentWalletNonce', 'agent 999999999'))).toBeNull();
    // A bare u64 (the CIS-8004 document's layout) is rejected rather than misread.
    expect(() => parseGetAgentWalletNonceResponse(new Uint8Array(8))).toThrow(RegistryParseError);
  });

  it('parses Option<Bytestring> metadata values', () => {
    expect(parseGetMetadataResponse(recorded('CIS-8004.getMetadata', 'agent 44 key topic'))).toBe(
      toHex(new TextEncoder().encode('technology')),
    );
    expect(parseGetMetadataResponse(recorded('CIS-8004.getMetadata', 'agent 44 unset key'))).toBeNull();
  });
});
