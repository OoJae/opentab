/**
 * EVM keys, for the ERC-8004 export and as buyer session keys: keccak-256, secp256k1 public keys in
 * the compressed form CIS-8 stores, EVM addresses (EIP-55), EIP-191 `personal_sign` digests and
 * signatures, and the CIS-8 key-binding proof for `eip155` keys (proof scheme
 * `ethereum-personal-sign`).
 *
 * The CIS-8 proof for an EVM key is ECDSA secp256k1 over
 * `keccak256("\x19Ethereum Signed Message:\n" ‖ ascii(len(m)) ‖ m)`, where `m` is the CIS-8
 * canonical message ({@link cis8CanonicalMessage}), with a 65-byte `r‖s‖v` signature, low S. The
 * live CIS-8 module stores an EVM key in its compressed form (33 bytes) whichever form was
 * submitted, and looks keys up by that form, so OpenTab always submits and pins the compressed key:
 * `m` is then 217 bytes for an `eip155:84532` key. The hosted Agent Registry MCP's
 * `build_cis8_canonical_bytes` returns the same bytes (test/fixtures/cis8-evm-canonical.json).
 *
 * A secp256k1 key may also be a buyer session key (spec §1.2, §2.0): one dedicated to ccd-tab, never
 * the ERC-8004 identity key. It signs the exact ccd-tab/v1 message bytes with EIP-191
 * `personal_sign`, and the signature fills the 64-byte slot as `r‖s` (low S, no recovery byte).
 * {@link secp256k1SignEip191} and {@link secp256k1VerifyEip191} do that with @noble/curves; viem's
 * `signMessage({ message: { raw } })` gives the same `r‖s` followed by `v`. Point decompression is
 * plain modular arithmetic over public data.
 */
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { ascii, bytesEqual, CodecError, concatBytes, fromHex, toHex, utf8 } from './bytes.js';
import type { ExternalKeyId } from './codec.js';
import { type Cis8CanonicalInput, cis8CanonicalMessage, encodeRegisterExternalKeyParams } from './registry.js';

/** Base Sepolia, the chain of the ERC-8004 registries OpenTab exports to. */
export const BASE_SEPOLIA_CHAIN_ID = 84532;
/** CAIP-2 id of Base Sepolia: the CIS-8 namespace of OpenTab's EVM keys. */
export const BASE_SEPOLIA_CAIP2 = 'eip155:84532';
/** CIS-8 key type of a 33-byte SEC1 compressed secp256k1 key. */
export const KEY_TYPE_SECP256K1_COMPRESSED = 'secp256k1-compressed';
/** CIS-8 proof scheme: EIP-191 `personal_sign` over the canonical bytes. */
export const PROOF_SCHEME_ETHEREUM_PERSONAL_SIGN = 'ethereum-personal-sign';

export const SECP256K1_COMPRESSED_LENGTH = 33;
export const SECP256K1_UNCOMPRESSED_LENGTH = 65;
export const SECP256K1_SECRET_LENGTH = 32;
/** A secp256k1 session signature: `r‖s`, 32 bytes each, big-endian (spec §2.0). */
export const SECP256K1_SIGNATURE_LENGTH = 64;
export const EVM_ADDRESS_LENGTH = 20;
export const ETHEREUM_SIGNATURE_LENGTH = 65;

/** The secp256k1 field prime and group order. */
export const SECP256K1_P = 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2fn;
export const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

/** keccak-256 (the original Keccak padding Ethereum uses, not SHA3-256) over the concatenation of `parts`. */
export function keccak256(...parts: Uint8Array[]): Uint8Array {
  const h = keccak_256.create();
  for (const p of parts) h.update(p);
  return h.digest();
}

/** The first four bytes of `keccak256(signature)`, e.g. `giveFeedback(uint256,int128,...)`. */
export function evmSelector(signature: string): Uint8Array {
  return keccak256(ascii(signature)).subarray(0, 4);
}

function bigFrom(bytes: Uint8Array): bigint {
  return bytes.length === 0 ? 0n : BigInt(`0x${toHex(bytes)}`);
}

function bytes32(x: bigint): Uint8Array {
  return fromHex(x.toString(16).padStart(64, '0'), 32);
}

function mod(a: bigint, m: bigint): bigint {
  const r = a % m;
  return r < 0n ? r + m : r;
}

function powMod(base: bigint, exp: bigint, m: bigint): bigint {
  let result = 1n;
  let b = mod(base, m);
  let e = exp;
  while (e > 0n) {
    if (e & 1n) result = (result * b) % m;
    b = (b * b) % m;
    e >>= 1n;
  }
  return result;
}

const curveRhs = (x: bigint): bigint => mod(x * x * x + 7n, SECP256K1_P);

/**
 * The 65-byte uncompressed form (`04 ‖ x ‖ y`) of a 33-byte compressed secp256k1 key. Throws for a
 * prefix other than 02/03, an x outside the field, or an x with no point on the curve.
 */
export function decompressSecp256k1(compressed: Uint8Array): Uint8Array {
  if (!(compressed instanceof Uint8Array) || compressed.length !== SECP256K1_COMPRESSED_LENGTH) {
    throw new CodecError(`a compressed secp256k1 key is ${SECP256K1_COMPRESSED_LENGTH} bytes`);
  }
  const prefix = compressed[0];
  if (prefix !== 0x02 && prefix !== 0x03) throw new CodecError(`compressed secp256k1 key prefix must be 02 or 03, got ${prefix}`);
  const x = bigFrom(compressed.subarray(1));
  if (x >= SECP256K1_P) throw new CodecError('secp256k1 x coordinate is not in the field');
  const rhs = curveRhs(x);
  // p ≡ 3 (mod 4), so a square root is rhs^((p+1)/4).
  let y = powMod(rhs, (SECP256K1_P + 1n) / 4n, SECP256K1_P);
  if ((y * y) % SECP256K1_P !== rhs) throw new CodecError('secp256k1 key is not on the curve');
  if ((y & 1n) !== BigInt(prefix & 1)) y = SECP256K1_P - y;
  return concatBytes(Uint8Array.of(0x04), bytes32(x), bytes32(y));
}

/** The 33-byte compressed form of a 65-byte uncompressed key (`04 ‖ x ‖ y`), checked to be on the curve. */
export function compressSecp256k1(uncompressed: Uint8Array): Uint8Array {
  if (!(uncompressed instanceof Uint8Array) || uncompressed.length !== SECP256K1_UNCOMPRESSED_LENGTH || uncompressed[0] !== 0x04) {
    throw new CodecError(`an uncompressed secp256k1 key is ${SECP256K1_UNCOMPRESSED_LENGTH} bytes starting 04`);
  }
  const x = bigFrom(uncompressed.subarray(1, 33));
  const y = bigFrom(uncompressed.subarray(33));
  if (x >= SECP256K1_P || y >= SECP256K1_P || (y * y) % SECP256K1_P !== curveRhs(x)) {
    throw new CodecError('secp256k1 key is not on the curve');
  }
  return concatBytes(Uint8Array.of((y & 1n) === 1n ? 0x03 : 0x02), uncompressed.subarray(1, 33));
}

/** True for a valid 33-byte compressed or 65-byte uncompressed secp256k1 public key. */
export function isSecp256k1PublicKey(key: Uint8Array): boolean {
  try {
    if (key.length === SECP256K1_COMPRESSED_LENGTH) decompressSecp256k1(key);
    else compressSecp256k1(key);
    return true;
  } catch {
    return false;
  }
}

/** The 20-byte EVM address of a secp256k1 key (either form): `keccak256(x ‖ y)[12..32]`. */
export function evmAddressBytes(publicKey: Uint8Array): Uint8Array {
  let full = publicKey;
  if (publicKey.length === SECP256K1_COMPRESSED_LENGTH) full = decompressSecp256k1(publicKey);
  else compressSecp256k1(publicKey); // validates the uncompressed key
  return keccak256(full.subarray(1)).subarray(12);
}

/** EIP-55 mixed-case checksum form of a 20-byte address. */
export function toChecksumAddress(address: Uint8Array): string {
  if (address.length !== EVM_ADDRESS_LENGTH) throw new CodecError(`an EVM address is ${EVM_ADDRESS_LENGTH} bytes`);
  const lower = toHex(address);
  const hash = toHex(keccak256(ascii(lower)));
  let out = '0x';
  for (let i = 0; i < lower.length; i++) {
    const c = lower[i]!;
    out += Number.parseInt(hash[i]!, 16) >= 8 ? c.toUpperCase() : c;
  }
  return out;
}

/** The EIP-55 address of a secp256k1 key (either form). */
export function evmAddress(publicKey: Uint8Array): string {
  return toChecksumAddress(evmAddressBytes(publicKey));
}

/**
 * Parses `0x` + 40 hex digits. All-lowercase and all-uppercase are accepted as is; a mixed-case
 * address must carry a valid EIP-55 checksum.
 */
export function parseEvmAddress(text: string): Uint8Array {
  if (typeof text !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(text)) throw new CodecError('an EVM address is 0x followed by 40 hex digits');
  const bytes = fromHex(text.slice(2), EVM_ADDRESS_LENGTH);
  const body = text.slice(2);
  const mixed = body !== body.toLowerCase() && body !== body.toUpperCase();
  if (mixed && toChecksumAddress(bytes) !== text) throw new CodecError(`EVM address ${text} has a wrong EIP-55 checksum`);
  return bytes;
}

/** Byte equality of two EVM addresses given as text (any valid case). */
export function evmAddressEqual(a: string, b: string): boolean {
  return bytesEqual(parseEvmAddress(a), parseEvmAddress(b));
}

/** `"\x19Ethereum Signed Message:\n" ‖ ascii(decimal len(message)) ‖ message` (EIP-191 version 0x45). */
export function eip191Message(message: Uint8Array): Uint8Array {
  return concatBytes(utf8(`\x19Ethereum Signed Message:\n${message.length}`), message);
}

/** The digest `personal_sign` signs: `keccak256(eip191Message(message))`. */
export function eip191Digest(message: Uint8Array): Uint8Array {
  return keccak256(eip191Message(message));
}

function checkSecp256k1Secret(secret: Uint8Array): void {
  if (!(secret instanceof Uint8Array) || secret.length !== SECP256K1_SECRET_LENGTH) {
    throw new CodecError(`a secp256k1 secret is ${SECP256K1_SECRET_LENGTH} bytes`);
  }
  const d = bigFrom(secret);
  if (d === 0n || d >= SECP256K1_N) throw new CodecError('a secp256k1 secret must be in 1..n-1');
}

/** The 33-byte compressed public key of a 32-byte secp256k1 secret. */
export function secp256k1PublicKey(secret: Uint8Array): Uint8Array {
  checkSecp256k1Secret(secret);
  return secp256k1.getPublicKey(secret, true);
}

/**
 * EIP-191 `personal_sign` over `message` as a session signature (spec §2.0): ECDSA secp256k1 over
 * {@link eip191Digest}`(message)`, deterministic (RFC 6979, no added entropy), low S, encoded as the
 * 64-byte `r‖s` without a recovery byte.
 */
export function secp256k1SignEip191(message: Uint8Array, secret: Uint8Array): Uint8Array {
  if (!(message instanceof Uint8Array)) throw new CodecError('the message must be a Uint8Array');
  checkSecp256k1Secret(secret);
  const sig = secp256k1.sign(eip191Digest(message), secret, { prehash: false, lowS: true, extraEntropy: false });
  return sig.toBytes('compact');
}

/**
 * Verifies a 64-byte `r‖s` EIP-191 signature over `message` under a 33-byte compressed key, with the
 * rules of the contract's `verify_ecdsa_secp256k1_signature` (libsecp256k1): 0 < r, s < n, and a
 * high S (s > n/2) is refused. The key must start 02 or 03 and be a point of the curve. Returns
 * `false` (never throws) for malformed inputs.
 */
export function secp256k1VerifyEip191(signature: Uint8Array, message: Uint8Array, publicKey: Uint8Array): boolean {
  if (!(signature instanceof Uint8Array) || !(message instanceof Uint8Array) || !(publicKey instanceof Uint8Array)) return false;
  if (signature.length !== SECP256K1_SIGNATURE_LENGTH || publicKey.length !== SECP256K1_COMPRESSED_LENGTH) return false;
  if (publicKey[0] !== 0x02 && publicKey[0] !== 0x03) return false;
  const r = bigFrom(signature.subarray(0, 32));
  const s = bigFrom(signature.subarray(32));
  if (r === 0n || r >= SECP256K1_N || s === 0n || s > SECP256K1_N / 2n) return false;
  try {
    return secp256k1.verify(signature, eip191Digest(message), publicKey, { prehash: false, lowS: true, format: 'compact' });
  } catch {
    return false;
  }
}

/**
 * Whether `namespace` is `eip155:` followed by an EIP-155 chain id: 1 to 32 decimal digits (the
 * CAIP-2 reference length) without a leading zero. The rule of the contract's `is_eip155_namespace`.
 */
export function isEip155Namespace(namespace: string): boolean {
  return typeof namespace === 'string' && /^eip155:[1-9][0-9]{0,31}$/.test(namespace);
}

/**
 * The CIS-8 `ExternalKeyId` of an EVM key: `(namespace, "secp256k1-compressed", pk33)`. An
 * uncompressed key is compressed first, so the id always equals the one the live module stores.
 */
export function secp256k1KeyId(publicKey: Uint8Array, namespace: string = BASE_SEPOLIA_CAIP2): ExternalKeyId {
  const pk33 = publicKey.length === SECP256K1_UNCOMPRESSED_LENGTH ? compressSecp256k1(publicKey) : publicKey;
  decompressSecp256k1(pk33);
  if (!isEip155Namespace(namespace)) throw new CodecError(`an EVM key namespace is eip155:<chain id>, got ${JSON.stringify(namespace)}`);
  return { namespace, keyType: KEY_TYPE_SECP256K1_COMPRESSED, publicKey: Uint8Array.from(pk33) };
}

/** The EVM address an `eip155` / `secp256k1-compressed` key id names. Throws for any other key type. */
export function evmAddressOfKeyId(key: ExternalKeyId): string {
  if (!isEip155Namespace(key.namespace) || key.keyType !== KEY_TYPE_SECP256K1_COMPRESSED) {
    throw new CodecError(`not an EVM key id: ${key.namespace} / ${key.keyType}`);
  }
  return evmAddress(key.publicKey);
}

/** The inputs of an EVM key's CIS-8 proof (contract and genesis default to testnet). */
export type Cis8EvmProofInput = Omit<Cis8CanonicalInput, 'proofScheme'>;

function evmCanonicalInput(input: Cis8EvmProofInput): Cis8CanonicalInput {
  const { keyType, namespace } = input.externalKey;
  if (keyType !== KEY_TYPE_SECP256K1_COMPRESSED || !isEip155Namespace(namespace)) {
    throw new CodecError(`the ethereum-personal-sign proof here is for eip155 secp256k1-compressed keys, got ${namespace} / ${keyType}`);
  }
  decompressSecp256k1(input.externalKey.publicKey);
  return { ...input, proofScheme: PROOF_SCHEME_ETHEREUM_PERSONAL_SIGN };
}

/** The CIS-8 canonical bytes an EVM key signs (217 bytes for an `eip155:84532` compressed key). */
export function cis8EvmCanonicalMessage(input: Cis8EvmProofInput): Uint8Array {
  return cis8CanonicalMessage(evmCanonicalInput(input));
}

/** The 32-byte digest the EVM key signs for its CIS-8 binding. */
export function cis8EvmProofDigest(input: Cis8EvmProofInput): Uint8Array {
  return eip191Digest(cis8EvmCanonicalMessage(input));
}

export interface EthereumSignature {
  readonly r: bigint;
  readonly s: bigint;
  /** Recovery id, 0 or 1 (a 27/28 `v` byte is normalized). */
  readonly recovery: 0 | 1;
}

/**
 * Checks the shape of a 65-byte `r‖s‖v` signature: 0 < r, s < n, low S (s ≤ n/2: the CIS-8
 * module's libsecp256k1 accepts nothing else), v ∈ {0, 1, 27, 28}. It does not verify the signature.
 */
export function parseEthereumSignature(signature: Uint8Array): EthereumSignature {
  if (!(signature instanceof Uint8Array) || signature.length !== ETHEREUM_SIGNATURE_LENGTH) {
    throw new CodecError(`an ethereum-personal-sign proof is ${ETHEREUM_SIGNATURE_LENGTH} bytes r‖s‖v`);
  }
  const r = bigFrom(signature.subarray(0, 32));
  const s = bigFrom(signature.subarray(32, 64));
  const v = signature[64]!;
  if (r === 0n || r >= SECP256K1_N || s === 0n || s >= SECP256K1_N) throw new CodecError('signature r or s is out of range');
  if (s > SECP256K1_N / 2n) throw new CodecError('signature S is high; CIS-8 accepts low-S signatures only');
  if (v !== 0 && v !== 1 && v !== 27 && v !== 28) throw new CodecError(`signature v must be 0, 1, 27 or 28, got ${v}`);
  return { r, s, recovery: (v === 1 || v === 28 ? 1 : 0) };
}

/**
 * Whether `signature` is the key's `ethereum-personal-sign` proof for `input` (the counterpart of
 * `verifyCis8Canonical` for an EVM key): 65 bytes `r‖s‖v` of the shape CIS-8 accepts
 * ({@link parseEthereumSignature}), whose `r‖s` verifies under the key over the EIP-191 digest of
 * {@link cis8EvmCanonicalMessage}, and whose `v` recovers that same key. Returns `false` (never
 * throws) for a malformed proof or a key id that is not an `eip155` compressed secp256k1 key.
 */
export function verifyCis8EvmProof(input: Cis8EvmProofInput, signature: Uint8Array): boolean {
  try {
    const { recovery } = parseEthereumSignature(signature);
    const message = cis8EvmCanonicalMessage(input);
    const rs = signature.subarray(0, SECP256K1_SIGNATURE_LENGTH);
    if (!secp256k1VerifyEip191(rs, message, input.externalKey.publicKey)) return false;
    const recovered = secp256k1.Signature.fromCompact(rs).addRecoveryBit(recovery).recoverPublicKey(eip191Digest(message));
    return bytesEqual(recovered.toRawBytes(true), input.externalKey.publicKey);
  } catch {
    return false;
  }
}

/**
 * The CIS-8 `registerExternalKey` parameter binding an EVM key: the key id, the
 * `ethereum-personal-sign` proof (65 bytes, shape-checked) and no metadata.
 */
export function encodeCis8EvmRegisterParams(externalKey: ExternalKeyId, signature: Uint8Array): Uint8Array {
  evmCanonicalInput({ account: new Uint8Array(32), externalKey });
  parseEthereumSignature(signature);
  return encodeRegisterExternalKeyParams({
    externalKey,
    proof: { scheme: PROOF_SCHEME_ETHEREUM_PERSONAL_SIGN, signature: Uint8Array.from(signature) },
    metadata: [],
  });
}
