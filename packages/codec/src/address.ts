/**
 * Concordium addresses and identifiers:
 * - Base58 / Base58Check (Bitcoin alphabet, checksum = first 4 bytes of SHA-256(SHA-256(payload))).
 * - AccountAddress: Base58Check with version byte 1 over the 32 raw bytes (50 characters).
 * - ContractAddress: `<index,subindex>`.
 * - CIS-2 token address: Base58Check with version byte 2 over
 *   ULEB128(index) ‖ ULEB128(subindex) ‖ token id bytes (CIS-8004 "CAIP-19 Resolution").
 * - CAIP-2 chain id `ccd:<first 16 bytes of genesis, hex>` and CAIP-19 agent id
 *   `ccd:<network>/cis-2:<token_address>`.
 * - did:key for ed25519 public keys.
 */
import { CodecError, concatBytes, toHex, toU64, U64_MAX } from './bytes.js';
import { sha256 } from './crypto.js';

const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const ALPHABET_INDEX = new Map<string, number>([...ALPHABET].map((c, i) => [c, i]));

export function base58Encode(bytes: Uint8Array): string {
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) zeros++;
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  let out = '';
  while (n > 0n) {
    out = ALPHABET.charAt(Number(n % 58n)) + out;
    n /= 58n;
  }
  return '1'.repeat(zeros) + out;
}

export function base58Decode(text: string): Uint8Array {
  if (typeof text !== 'string') throw new CodecError('base58 input must be a string');
  let zeros = 0;
  while (zeros < text.length && text[zeros] === '1') zeros++;
  let n = 0n;
  for (const c of text) {
    const v = ALPHABET_INDEX.get(c);
    if (v === undefined) throw new CodecError(`invalid base58 character ${JSON.stringify(c)}`);
    n = n * 58n + BigInt(v);
  }
  const body: number[] = [];
  while (n > 0n) {
    body.push(Number(n & 0xffn));
    n >>= 8n;
  }
  body.reverse();
  const out = new Uint8Array(zeros + body.length);
  out.set(body, zeros);
  return out;
}

function checksum(payload: Uint8Array): Uint8Array {
  return sha256(sha256(payload)).subarray(0, 4);
}

/** Base58Check over `version ‖ data`. */
export function base58CheckEncode(version: number, data: Uint8Array): string {
  if (!Number.isInteger(version) || version < 0 || version > 0xff) {
    throw new CodecError(`invalid Base58Check version ${version}`);
  }
  const payload = concatBytes(Uint8Array.of(version), data);
  return base58Encode(concatBytes(payload, checksum(payload)));
}

/** Decodes Base58Check and verifies the checksum. Returns the version byte and the data. */
export function base58CheckDecode(text: string): { version: number; data: Uint8Array } {
  const raw = base58Decode(text);
  if (raw.length < 5) throw new CodecError('Base58Check input too short');
  const payload = raw.subarray(0, raw.length - 4);
  const sum = raw.subarray(raw.length - 4);
  const expected = checksum(payload);
  for (let i = 0; i < 4; i++) {
    if (sum[i] !== expected[i]) throw new CodecError('Base58Check checksum mismatch');
  }
  return { version: payload[0]!, data: payload.slice(1) };
}

// ---------------------------------------------------------------------------
// Account addresses

export const ACCOUNT_ADDRESS_LENGTH = 32;
export const ACCOUNT_ADDRESS_VERSION = 1;

/** Parses a Base58Check account address (version byte 1) into its 32 raw bytes. */
export function accountAddressFromBase58(address: string): Uint8Array {
  const { version, data } = base58CheckDecode(address);
  if (version !== ACCOUNT_ADDRESS_VERSION) {
    throw new CodecError(`account address must use version byte 1, got ${version}`);
  }
  if (data.length !== ACCOUNT_ADDRESS_LENGTH) {
    throw new CodecError(`account address must decode to 32 bytes, got ${data.length}`);
  }
  return data;
}

/** Formats 32 raw bytes as a Base58Check account address. */
export function accountAddressToBase58(bytes: Uint8Array): string {
  if (!(bytes instanceof Uint8Array) || bytes.length !== ACCOUNT_ADDRESS_LENGTH) {
    throw new CodecError('account address must be 32 bytes');
  }
  return base58CheckEncode(ACCOUNT_ADDRESS_VERSION, bytes);
}

export function isAccountAddress(address: string): boolean {
  try {
    accountAddressFromBase58(address);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Contract addresses

export interface ContractAddress {
  readonly index: bigint;
  readonly subindex: bigint;
}

export function contractAddress(index: bigint | number, subindex: bigint | number = 0n): ContractAddress {
  return Object.freeze({ index: toU64(index, 'contract index'), subindex: toU64(subindex, 'contract subindex') });
}

/** `<index,subindex>` */
export function formatContractAddress(address: ContractAddress): string {
  return `<${address.index},${address.subindex}>`;
}

/** Accepts `<index,subindex>` or `index,subindex`. */
export function parseContractAddress(text: string): ContractAddress {
  const m = /^<?\s*(\d+)\s*,\s*(\d+)\s*>?$/.exec(text.trim());
  if (!m) throw new CodecError(`invalid contract address ${JSON.stringify(text)}`);
  return contractAddress(BigInt(m[1]!), BigInt(m[2]!));
}

export function contractAddressEqual(a: ContractAddress, b: ContractAddress): boolean {
  return a.index === b.index && a.subindex === b.subindex;
}

// ---------------------------------------------------------------------------
// ULEB128 (used by CIS-2 token addresses)

export function uleb128Encode(value: bigint | number): Uint8Array {
  let v = toU64(value, 'ULEB128 value');
  const out: number[] = [];
  do {
    let byte = Number(v & 0x7fn);
    v >>= 7n;
    if (v !== 0n) byte |= 0x80;
    out.push(byte);
  } while (v !== 0n);
  return Uint8Array.from(out);
}

/** Decodes one ULEB128 u64 starting at `offset`. Rejects overlong encodings and overflow. */
export function uleb128Decode(bytes: Uint8Array, offset = 0): { value: bigint; next: number } {
  let value = 0n;
  let shift = 0n;
  for (let i = offset; i < bytes.length; i++) {
    const byte = bytes[i]!;
    value |= BigInt(byte & 0x7f) << shift;
    if (value > U64_MAX) throw new CodecError('ULEB128 value exceeds u64');
    if ((byte & 0x80) === 0) {
      if (byte === 0 && i > offset) throw new CodecError('overlong ULEB128 encoding');
      return { value, next: i + 1 };
    }
    shift += 7n;
    if (shift >= 70n) throw new CodecError('ULEB128 encoding too long');
  }
  throw new CodecError('unterminated ULEB128 value');
}

// ---------------------------------------------------------------------------
// CIS-2 token addresses and CAIP identifiers

export const TOKEN_ADDRESS_VERSION = 2;

/** u64 little-endian, the 8-byte payload of a CIS-2 `TokenIdU64`. */
export function tokenIdU64Bytes(tokenId: bigint | number): Uint8Array {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, toU64(tokenId, 'token id'), true);
  return out;
}

/** Base58Check CIS-2 token address for raw token id bytes. */
export function tokenAddress(contract: ContractAddress, tokenIdBytes: Uint8Array): string {
  if (tokenIdBytes.length > 255) throw new CodecError('CIS-2 token ids are at most 255 bytes');
  return base58CheckEncode(
    TOKEN_ADDRESS_VERSION,
    concatBytes(uleb128Encode(contract.index), uleb128Encode(contract.subindex), tokenIdBytes),
  );
}

/** Base58Check CIS-2 token address of a CIS-8004 agent (`TokenIdU64`). */
export function agentTokenAddress(contract: ContractAddress, tokenId: bigint | number): string {
  return tokenAddress(contract, tokenIdU64Bytes(tokenId));
}

export interface ParsedTokenAddress {
  contract: ContractAddress;
  /** Raw token id bytes (no length prefix). */
  tokenIdBytes: Uint8Array;
  /** The u64 token id when the token id is exactly 8 bytes (CIS-8004), otherwise null. */
  tokenId: bigint | null;
}

export function parseTokenAddress(address: string): ParsedTokenAddress {
  const { version, data } = base58CheckDecode(address);
  if (version !== TOKEN_ADDRESS_VERSION) {
    throw new CodecError(`token address must use version byte 2, got ${version}`);
  }
  const idx = uleb128Decode(data, 0);
  const sub = uleb128Decode(data, idx.next);
  const tokenIdBytes = data.slice(sub.next);
  const tokenId =
    tokenIdBytes.length === 8
      ? new DataView(tokenIdBytes.buffer, tokenIdBytes.byteOffset, 8).getBigUint64(0, true)
      : null;
  return { contract: contractAddress(idx.value, sub.value), tokenIdBytes, tokenId };
}

/** CAIP-2 chain id: `ccd:` followed by the first 16 bytes of the genesis block hash, in hex. */
export function caip2FromGenesis(genesis: Uint8Array): string {
  if (genesis.length !== 32) throw new CodecError('genesis hash must be 32 bytes');
  return `ccd:${toHex(genesis.subarray(0, 16))}`;
}

/** CAIP-19 id of a CIS-8004 agent: `ccd:<network>/cis-2:<token_address>`. */
export function agentCaip19(caip2: string, contract: ContractAddress, tokenId: bigint | number): string {
  if (!/^ccd:[0-9a-f]{32}$/.test(caip2)) throw new CodecError(`invalid ccd CAIP-2 id ${JSON.stringify(caip2)}`);
  return `${caip2}/cis-2:${agentTokenAddress(contract, tokenId)}`;
}

export function parseCaip19(id: string): { caip2: string; token: ParsedTokenAddress } {
  const m = /^(ccd:[0-9a-f]{32})\/cis-2:([1-9A-HJ-NP-Za-km-z]+)$/.exec(id);
  if (!m) throw new CodecError(`invalid ccd CAIP-19 id ${JSON.stringify(id)}`);
  return { caip2: m[1]!, token: parseTokenAddress(m[2]!) };
}

// ---------------------------------------------------------------------------
// did:key (ed25519)

const ED25519_MULTICODEC = Uint8Array.of(0xed, 0x01);

/** `did:key:z…` for a 32-byte ed25519 public key (multicodec 0xed, base58btc). */
export function ed25519DidKey(publicKey: Uint8Array): string {
  if (publicKey.length !== 32) throw new CodecError('ed25519 public key must be 32 bytes');
  return `did:key:z${base58Encode(concatBytes(ED25519_MULTICODEC, publicKey))}`;
}

export function ed25519FromDidKey(did: string): Uint8Array {
  if (!did.startsWith('did:key:z')) throw new CodecError('not a base58btc did:key');
  const raw = base58Decode(did.slice('did:key:z'.length));
  if (raw.length !== 34 || raw[0] !== 0xed || raw[1] !== 0x01) {
    throw new CodecError('did:key is not an ed25519 key');
  }
  return raw.slice(2);
}

