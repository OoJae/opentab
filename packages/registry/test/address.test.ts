import { AccountAddress, ContractAddress, tokenAddressFromBase58, tokenAddressToBase58 } from '@concordium/web-sdk';
import { describe, expect, it } from 'vitest';
import {
  accountCaip10,
  accountFromBase58,
  accountToBase58,
  agentBadge,
  agentCaip19,
  base58CheckDecode,
  base58CheckEncode,
  base58Decode,
  base58Encode,
  contractCaip,
  decodeTokenAddress,
  encodeTokenAddress,
  formatContractAddress,
  isAccountAddress,
  isAccountAlias,
  parseAgentBadge,
  parseContractAddress,
  tokenIdU64Bytes,
  toHex,
  ulebDecode,
  ulebEncode,
  CIS8004,
  TESTNET_CAIP2,
} from '../src/index.js';
import { hostedFixture } from './helpers.js';

const OWNER = '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';

describe('base58', () => {
  it('round-trips and keeps leading zero bytes', () => {
    for (const bytes of [Uint8Array.of(0), Uint8Array.of(0, 0, 1), Uint8Array.of(255, 254, 0), new Uint8Array(40).fill(9)]) {
      expect(base58Decode(base58Encode(bytes)), toHex(bytes)).toEqual(bytes);
    }
    expect(base58Encode(Uint8Array.of(0, 0, 1))).toBe('112');
    expect(() => base58Decode('')).toThrow(/length/);
  });

  it('rejects invalid characters and bad checksums', () => {
    expect(() => base58Decode('0OIl')).toThrow();
    const good = base58CheckEncode(1, new Uint8Array(32).fill(1));
    expect(base58CheckDecode(good, 1)).toEqual(new Uint8Array(32).fill(1));
    expect(() => base58CheckDecode(good, 2)).toThrow(/version/);
    const last = good.at(-1) === '2' ? '3' : '2';
    expect(() => base58CheckDecode(good.slice(0, -1) + last, 1)).toThrow(/checksum/);
  });
});

describe('account addresses', () => {
  it('matches the web-sdk encoding both ways', () => {
    const raw = accountFromBase58(OWNER);
    expect(raw).toHaveLength(32);
    expect(toHex(raw)).toBe(toHex(AccountAddress.fromBase58(OWNER).decodedAddress));
    expect(accountToBase58(raw)).toBe(OWNER);
    expect(isAccountAddress(OWNER)).toBe(true);
    expect(isAccountAddress(OWNER.slice(0, -1))).toBe(false);
    expect(isAccountAddress('JyP9YLib1wYgFmztkcKJL')).toBe(false); // a token address, version 2
  });

  it('detects aliases (same first 29 bytes)', () => {
    const raw = accountFromBase58(OWNER);
    const alias = Uint8Array.from(raw);
    alias[31] = (alias[31] as number) ^ 1;
    expect(isAccountAlias(OWNER, accountToBase58(alias))).toBe(true);
    const other = Uint8Array.from(raw);
    other[0] = (other[0] as number) ^ 1;
    expect(isAccountAlias(OWNER, accountToBase58(other))).toBe(false);
  });
});

describe('contract addresses and ULEB128', () => {
  it('parses and formats <index,subindex>', () => {
    expect(parseContractAddress('<12802,0>')).toEqual({ index: 12802n, subindex: 0n });
    expect(parseContractAddress('<12801, 0>')).toEqual({ index: 12801n, subindex: 0n });
    expect(formatContractAddress(CIS8004.address)).toBe('<12802,0>');
    for (const bad of ['12802,0', '<012802,0>', '<-1,0>', '<1,2,3>', '<18446744073709551616,0>']) {
      expect(() => parseContractAddress(bad), bad).toThrow();
    }
  });

  it('encodes canonical ULEB128 and rejects overlong forms', () => {
    expect(toHex(ulebEncode(0n))).toBe('00');
    expect(toHex(ulebEncode(127n))).toBe('7f');
    expect(toHex(ulebEncode(128n))).toBe('8001');
    expect(toHex(ulebEncode(12802n))).toBe('8264');
    expect(ulebDecode(Uint8Array.of(0x82, 0x64), 0)).toEqual({ value: 12802n, next: 2 });
    expect(() => ulebDecode(Uint8Array.of(0x80, 0x00), 0)).toThrow(/overlong/);
    expect(() => ulebDecode(Uint8Array.of(0x80), 0)).toThrow(/truncated/);
    const max = ulebEncode((1n << 64n) - 1n);
    expect(ulebDecode(max, 0).value).toBe((1n << 64n) - 1n);
    const tooBig = Uint8Array.from(max);
    tooBig[9] = 0x02;
    expect(() => ulebDecode(tooBig, 0)).toThrow(/u64/);
  });
});

describe('badges (CIS-2 token addresses)', () => {
  it('matches the hosted registry and the web-sdk', () => {
    const hosted = hostedFixture.mcp['agent_of 1004'] as { token_address: string };
    expect(agentBadge(1004n)).toBe(hosted.token_address);
    const sdk = tokenAddressToBase58({ contract: ContractAddress.create(12802n, 0n), id: toHex(tokenIdU64Bytes(1004n)) });
    expect(agentBadge(1004n)).toBe(sdk);
    for (const id of [0n, 1n, 255n, 256n, 1252n, (1n << 64n) - 1n]) {
      const badge = agentBadge(id);
      const viaSdk = tokenAddressFromBase58(badge);
      expect(viaSdk.contract.index).toBe(12802n);
      expect(viaSdk.id).toBe(toHex(tokenIdU64Bytes(id)));
      expect(parseAgentBadge(badge)).toBe(id);
    }
  });

  it('decodes and refuses badges of other contracts or token id sizes', () => {
    expect(decodeTokenAddress('JyP9YLib1wYgFmztkcKJL')).toEqual({
      contract: { index: 12802n, subindex: 0n },
      tokenIdHex: 'ec03000000000000',
      tokenId: 1004n,
    });
    const mainnetBadge = encodeTokenAddress({ index: 10082n, subindex: 0n }, tokenIdU64Bytes(5173n));
    expect(mainnetBadge).toBe('Mf22pVt8GRMr2vBSW7waT');
    expect(() => parseAgentBadge(mainnetBadge)).toThrow(/<10082,0>/);
    const shortId = encodeTokenAddress(CIS8004.address, Uint8Array.of(1, 2));
    expect(decodeTokenAddress(shortId).tokenId).toBeNull();
    expect(() => parseAgentBadge(shortId)).toThrow(/not a u64/);
    expect(() => parseAgentBadge(OWNER)).toThrow(/version/);
  });

  it('builds CAIP identifiers', () => {
    expect(TESTNET_CAIP2).toBe('ccd:4221332d34e1694168c2a0c0b3fd0f27');
    expect(agentCaip19(1004n)).toBe('ccd:4221332d34e1694168c2a0c0b3fd0f27/cis-2:JyP9YLib1wYgFmztkcKJL');
    expect(accountCaip10(OWNER)).toBe(`ccd:4221332d34e1694168c2a0c0b3fd0f27:${OWNER}`);
    expect(contractCaip(CIS8004.address)).toBe('ccd:4221332d34e1694168c2a0c0b3fd0f27:12802.0');
    expect(() => accountCaip10('nope')).toThrow();
  });
});
