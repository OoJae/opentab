import { describe, expect, it } from 'vitest';
import {
  accountAddressFromBase58,
  accountAddressToBase58,
  agentCaip19,
  agentTokenAddress,
  base58CheckDecode,
  base58CheckEncode,
  base58Decode,
  base58Encode,
  CodecError,
  caip2FromGenesis,
  contractAddress,
  ed25519DidKey,
  ed25519FromDidKey,
  formatContractAddress,
  fromHex,
  isAccountAddress,
  parseCaip19,
  parseContractAddress,
  parseTokenAddress,
  TESTNET_CAIP2,
  TESTNET_CIS8004,
  testnetGenesis,
  toHex,
  U64_MAX,
  uleb128Decode,
  uleb128Encode,
} from '../src/index.js';
import { BUYER_SESSION_PUB } from './helpers.js';

// Known-good pairs, decoded independently with @concordium/web-sdk 12.0.2
// (AccountAddress.fromBase58 and CIS2.tokenAddressFromBase58):
const ACCOUNTS = [
  // Example address from the web-sdk documentation.
  ['3nsRkrtQVMRtD2Wvm88gEDi6UtqdUVvRN3oGZ1RqNJ3eto8owi', '6f8b59c52b2c1e98bb7e8b0fde776a59febdadbf457e04afd58d78a0390b536d'],
  // A testnet account that owns a live CIS-8 registration (see fixtures/testnet-registry.json).
  ['3chcjx1eXTcU4g2e8NfYyVbgCNdndxFeBT4UvPMsaHJkNmrVYH', '58743c24fb69f6d6adcb61523049f1011769be4c73c5a93745dfb54bfa07b015'],
] as const;

describe('base58 / Base58Check', () => {
  it('encodes leading zero bytes as 1s and round-trips', () => {
    expect(base58Encode(new Uint8Array())).toBe('');
    expect(base58Encode(Uint8Array.of(0, 0, 1))).toBe('112');
    expect(base58Decode('112')).toEqual(Uint8Array.of(0, 0, 1));
    const data = fromHex('00ff00ff10');
    expect(base58Decode(base58Encode(data))).toEqual(data);
    expect(() => base58Decode('0OIl')).toThrow(CodecError);
  });

  it('checks the double-SHA-256 checksum and returns the version byte', () => {
    const s = base58CheckEncode(7, fromHex('abcdef'));
    expect(base58CheckDecode(s)).toEqual({ version: 7, data: fromHex('abcdef') });
    const last = s.at(-1) === '1' ? '2' : '1';
    expect(() => base58CheckDecode(s.slice(0, -1) + last)).toThrow(/checksum/);
  });
});

describe('account addresses (Base58Check, version byte 1)', () => {
  it.each(ACCOUNTS)('%s', (b58, hex) => {
    expect(toHex(accountAddressFromBase58(b58))).toBe(hex);
    expect(accountAddressToBase58(fromHex(hex))).toBe(b58);
    expect(b58.length).toBe(50);
    expect(isAccountAddress(b58)).toBe(true);
  });

  it('rejects a bad checksum, the wrong version byte and the wrong length', () => {
    const [b58] = ACCOUNTS[0];
    const flipped = b58.slice(0, 10) + (b58[10] === 'a' ? 'b' : 'a') + b58.slice(11);
    expect(() => accountAddressFromBase58(flipped)).toThrow(/checksum/);
    expect(isAccountAddress(flipped)).toBe(false);
    expect(() => accountAddressFromBase58(base58CheckEncode(2, new Uint8Array(32)))).toThrow(/version byte 1/);
    expect(() => accountAddressFromBase58(base58CheckEncode(1, new Uint8Array(31)))).toThrow(/32 bytes/);
    expect(() => accountAddressToBase58(new Uint8Array(33))).toThrow(CodecError);
  });
});

describe('contract addresses', () => {
  it('formats and parses <index,subindex>', () => {
    expect(formatContractAddress(TESTNET_CIS8004)).toBe('<12802,0>');
    expect(parseContractAddress('<12801,0>')).toEqual(contractAddress(12801n, 0n));
    expect(parseContractAddress('7, 1')).toEqual(contractAddress(7n, 1n));
    expect(() => parseContractAddress('<a,b>')).toThrow(CodecError);
  });
});

describe('ULEB128', () => {
  it('encodes and decodes canonically', () => {
    expect(toHex(uleb128Encode(0))).toBe('00');
    expect(toHex(uleb128Encode(127))).toBe('7f');
    expect(toHex(uleb128Encode(128))).toBe('8001');
    expect(toHex(uleb128Encode(12802))).toBe('8264');
    expect(uleb128Encode(U64_MAX).length).toBe(10);
    for (const v of [0n, 1n, 300n, 12802n, 2n ** 56n, U64_MAX]) {
      expect(uleb128Decode(uleb128Encode(v)).value).toBe(v);
    }
  });

  it('rejects overlong, unterminated and overflowing input', () => {
    expect(() => uleb128Decode(fromHex('8000'))).toThrow(/overlong/);
    expect(() => uleb128Decode(fromHex('80'))).toThrow(/unterminated/);
    expect(() => uleb128Decode(fromHex('ffffffffffffffffff7f'))).toThrow(/u64/);
  });
});

describe('CIS-2 token addresses (CIS-8004 "CAIP-19 Resolution")', () => {
  // Examples from the hosted Agent Registry MCP tool descriptions, plus one from the web-sdk.
  const TOKENS = [
    ['4PKN5QqU26BVreYq9ZYa', 22n, 0n, 10n],
    ['Mf22tDVkPKjbJDCFK4W73', 10082n, 0n, 5114n],
    ['JyP9U5M1MYBf9hvGf1MDP', 12802n, 0n, 10n],
  ] as const;

  it.each(TOKENS)('%s = <%s,%s> token %s', (b58, index, subindex, id) => {
    expect(agentTokenAddress(contractAddress(index, subindex), id)).toBe(b58);
    const parsed = parseTokenAddress(b58);
    expect(parsed.contract).toEqual(contractAddress(index, subindex));
    expect(parsed.tokenId).toBe(id);
    expect(parsed.tokenIdBytes.length).toBe(8);
  });

  it('rejects an account address as a token address', () => {
    expect(() => parseTokenAddress(ACCOUNTS[0][0])).toThrow(/version byte 2/);
  });

  it('CAIP-2 and CAIP-19 ids', () => {
    expect(caip2FromGenesis(testnetGenesis())).toBe(TESTNET_CAIP2);
    const id = agentCaip19(TESTNET_CAIP2, TESTNET_CIS8004, 10n);
    expect(id).toBe('ccd:4221332d34e1694168c2a0c0b3fd0f27/cis-2:JyP9U5M1MYBf9hvGf1MDP');
    expect(parseCaip19(id).token.tokenId).toBe(10n);
    expect(() => agentCaip19('ccd:testnet', TESTNET_CIS8004, 1n)).toThrow(CodecError);
    expect(() => parseCaip19('eip155:1/erc721:0x0')).toThrow(CodecError);
  });
});

describe('did:key for ed25519', () => {
  it('uses multicodec 0xed01 and base58btc', () => {
    const did = ed25519DidKey(BUYER_SESSION_PUB);
    expect(did.startsWith('did:key:z6Mk')).toBe(true);
    expect(ed25519FromDidKey(did)).toEqual(BUYER_SESSION_PUB);
    expect(() => ed25519FromDidKey('did:key:zQ3s')).toThrow(CodecError);
  });
});
