/**
 * Account addresses, contract addresses, CIS-2 token addresses ("badges") and their CAIP forms.
 */
import { base58CheckDecode, base58CheckEncode } from './base58.js';
import { ByteWriter, concatBytes, toHex, toU64, U64_MAX } from './bytes.js';
import { CIS8004, TESTNET_CAIP2, type ContractAddr } from './constants.js';
import { InvalidInputError } from './errors.js';

const ACCOUNT_VERSION = 1;
const TOKEN_ADDRESS_VERSION = 2;

/** Base58Check account address from its 32 raw bytes. */
export function accountToBase58(raw: Uint8Array): string {
  if (raw.length !== 32) throw new InvalidInputError('account address must be 32 bytes');
  return base58CheckEncode(ACCOUNT_VERSION, raw);
}

/** 32 raw bytes of a Base58Check account address (checksum and version byte verified). */
export function accountFromBase58(address: string): Uint8Array {
  const raw = base58CheckDecode(address, ACCOUNT_VERSION);
  if (raw.length !== 32) throw new InvalidInputError('account address must decode to 32 bytes');
  return raw;
}

/** True when `s` is a well-formed Base58Check account address. */
export function isAccountAddress(s: string): boolean {
  try {
    accountFromBase58(s);
    return true;
  } catch {
    return false;
  }
}

/**
 * Concordium account aliases share the first 29 bytes. Registry fields store an exact address, so
 * OpenTab compares exact addresses; this helper exists for diagnostics only.
 */
export function isAccountAlias(a: string, b: string): boolean {
  const x = accountFromBase58(a);
  const y = accountFromBase58(b);
  for (let i = 0; i < 29; i++) if (x[i] !== y[i]) return false;
  return true;
}

/** `<index,subindex>` as used in the spec and on CCDExplorer. */
export function formatContractAddress(c: ContractAddr): string {
  return `<${c.index},${c.subindex}>`;
}

/** Parse `<index,subindex>` (whitespace after the comma allowed). */
export function parseContractAddress(s: string): ContractAddr {
  const m = /^<(0|[1-9][0-9]*),\s?(0|[1-9][0-9]*)>$/.exec(s);
  if (!m) throw new InvalidInputError(`not a contract address: ${s}`);
  const index = BigInt(m[1] as string);
  const subindex = BigInt(m[2] as string);
  if (index > U64_MAX || subindex > U64_MAX) throw new InvalidInputError('contract address out of range');
  return { index, subindex };
}

export function contractEquals(a: ContractAddr, b: ContractAddr): boolean {
  return a.index === b.index && a.subindex === b.subindex;
}

/** Canonical (shortest) unsigned LEB128. */
export function ulebEncode(value: bigint): Uint8Array {
  if (value < 0n || value > U64_MAX) throw new InvalidInputError('uleb128 value out of u64 range');
  const out: number[] = [];
  let v = value;
  do {
    let byte = Number(v & 0x7fn);
    v >>= 7n;
    if (v !== 0n) byte |= 0x80;
    out.push(byte);
  } while (v !== 0n);
  return Uint8Array.from(out);
}

/** Decode canonical ULEB128 (u64) at `offset`; overlong or oversized encodings are rejected. */
export function ulebDecode(bytes: Uint8Array, offset: number): { value: bigint; next: number } {
  let value = 0n;
  let shift = 0n;
  for (let i = offset; i < bytes.length && i < offset + 10; i++) {
    const byte = bytes[i] as number;
    value |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {
      if (byte === 0 && i !== offset) throw new InvalidInputError('uleb128: overlong encoding');
      if (value > U64_MAX) throw new InvalidInputError('uleb128: exceeds u64');
      return { value, next: i + 1 };
    }
    shift += 7n;
  }
  throw new InvalidInputError('uleb128: truncated or too long');
}

/** Raw bytes of the CIS-2 `TokenIdU64` payload (no length prefix): the id as u64 little-endian. */
export function tokenIdU64Bytes(tokenId: bigint | number | string): Uint8Array {
  return new ByteWriter().u64(toU64(tokenId, 'token id')).finish();
}

export interface TokenAddress {
  readonly contract: ContractAddr;
  /** Raw token id bytes, hex. */
  readonly tokenIdHex: string;
  /** The token id as u64 when it is exactly 8 bytes (CIS-8004 agent tokens always are). */
  readonly tokenId: bigint | null;
}

/**
 * The canonical CIS-2 token address (Base58Check, version byte 2): `uleb128(index) ‖
 * uleb128(subindex) ‖ token id bytes`. For a CIS-8004 agent this string is its "badge".
 */
export function encodeTokenAddress(contract: ContractAddr, tokenIdBytes: Uint8Array): string {
  if (tokenIdBytes.length > 255) throw new InvalidInputError('token id longer than 255 bytes');
  return base58CheckEncode(
    TOKEN_ADDRESS_VERSION,
    concatBytes(ulebEncode(contract.index), ulebEncode(contract.subindex), tokenIdBytes),
  );
}

export function decodeTokenAddress(s: string): TokenAddress {
  const payload = base58CheckDecode(s, TOKEN_ADDRESS_VERSION);
  const a = ulebDecode(payload, 0);
  const b = ulebDecode(payload, a.next);
  const id = payload.slice(b.next);
  if (id.length > 255) throw new InvalidInputError('token id longer than 255 bytes');
  const tokenId = id.length === 8 ? new DataView(id.buffer, id.byteOffset, 8).getBigUint64(0, true) : null;
  return { contract: { index: a.value, subindex: b.value }, tokenIdHex: toHex(id), tokenId };
}

/** Badge (token address) of agent `tokenId` in the testnet CIS-8004 registry. */
export function agentBadge(tokenId: bigint | number | string, registry: ContractAddr = CIS8004.address): string {
  return encodeTokenAddress(registry, tokenIdU64Bytes(tokenId));
}

/**
 * Parse a badge and require that it names an agent of `registry` (default: testnet CIS-8004)
 * with an 8-byte token id. Returns the token id.
 */
export function parseAgentBadge(badge: string, registry: ContractAddr = CIS8004.address): bigint {
  const t = decodeTokenAddress(badge);
  if (!contractEquals(t.contract, registry)) {
    throw new InvalidInputError(`badge belongs to ${formatContractAddress(t.contract)}, not ${formatContractAddress(registry)}`);
  }
  if (t.tokenId === null) throw new InvalidInputError('badge token id is not a u64');
  return t.tokenId;
}

/** CAIP-19 asset id of an agent: `ccd:<chain>/cis-2:<badge>`. */
export function agentCaip19(tokenId: bigint | number | string, chain: string = TESTNET_CAIP2): string {
  return `${chain}/cis-2:${agentBadge(tokenId)}`;
}

/** CAIP-10 account id: `ccd:<chain>:<base58 address>`. */
export function accountCaip10(address: string, chain: string = TESTNET_CAIP2): string {
  accountFromBase58(address);
  return `${chain}:${address}`;
}

/** CAIP-10-style contract id used in badge blocks: `ccd:<chain>:<index>.<subindex>`. */
export function contractCaip(c: ContractAddr, chain: string = TESTNET_CAIP2): string {
  return `${chain}:${c.index}.${c.subindex}`;
}
