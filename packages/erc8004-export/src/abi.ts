/**
 * The ERC-8004 registry ABI this package uses: JSON fragments (for viem) and a small strict ABI
 * codec for exactly the types they need, so that the read and verify paths run without viem (the
 * CLI's verify kit bundles them). test/abi.test.ts checks every encoding against viem 2.58.0.
 *
 * Signatures are copied from IdentityRegistryUpgradeable.sol and ReputationRegistryUpgradeable.sol
 * (erc-8004/erc-8004-contracts at b9e466c250, the source of the 2.0.0 implementations).
 */
import { bytesEqual, concatBytes, evmSelector, fromHex, fromUtf8, keccak256, parseEvmAddress, toChecksumAddress, toHex, utf8 } from '@opentab/codec';

export type AbiType = 'uint256' | 'uint64' | 'uint8' | 'int128' | 'address' | 'bool' | 'bytes32' | 'string' | 'bytes';
/** uint/int: bigint; address: EIP-55 string; bool: boolean; bytes32/bytes: Uint8Array; string: string. */
export type AbiValue = bigint | string | boolean | Uint8Array;

export class AbiError extends Error {
  override readonly name = 'AbiError';
}

const WORD = 32;
const isDynamic = (t: AbiType): boolean => t === 'string' || t === 'bytes';
const bits = (t: AbiType): number => (t === 'uint256' ? 256 : t === 'uint64' ? 64 : t === 'uint8' ? 8 : t === 'int128' ? 128 : 0);

function word(x: bigint): Uint8Array {
  return fromHex(x.toString(16).padStart(64, '0'), WORD);
}

function padRight(b: Uint8Array): Uint8Array {
  const len = Math.ceil(b.length / WORD) * WORD;
  const out = new Uint8Array(len);
  out.set(b);
  return out;
}

function encodeStatic(t: AbiType, v: AbiValue, i: number): Uint8Array {
  switch (t) {
    case 'uint256':
    case 'uint64':
    case 'uint8': {
      if (typeof v !== 'bigint' || v < 0n || v >= 1n << BigInt(bits(t))) throw new AbiError(`argument ${i}: ${t} out of range`);
      return word(v);
    }
    case 'int128': {
      const lim = 1n << 127n;
      if (typeof v !== 'bigint' || v < -lim || v >= lim) throw new AbiError(`argument ${i}: int128 out of range`);
      return word(v < 0n ? (1n << 256n) + v : v);
    }
    case 'address': {
      if (typeof v !== 'string') throw new AbiError(`argument ${i}: address must be a string`);
      return concatBytes(new Uint8Array(12), parseEvmAddress(v));
    }
    case 'bool':
      if (typeof v !== 'boolean') throw new AbiError(`argument ${i}: bool expected`);
      return word(v ? 1n : 0n);
    case 'bytes32':
      if (!(v instanceof Uint8Array) || v.length !== WORD) throw new AbiError(`argument ${i}: bytes32 must be 32 bytes`);
      return Uint8Array.from(v);
    default:
      throw new AbiError(`${t} is not static`);
  }
}

/** ABI-encodes a tuple of `types` (head/tail layout, dynamic values padded to 32 bytes). */
export function encodeAbi(types: readonly AbiType[], values: readonly AbiValue[]): Uint8Array {
  if (types.length !== values.length) throw new AbiError(`${types.length} types but ${values.length} values`);
  const heads: Uint8Array[] = [];
  const tails: Uint8Array[] = [];
  let tailOffset = types.length * WORD;
  types.forEach((t, i) => {
    const v = values[i]!;
    if (!isDynamic(t)) {
      heads.push(encodeStatic(t, v, i));
      return;
    }
    let data: Uint8Array;
    if (t === 'string') {
      if (typeof v !== 'string') throw new AbiError(`argument ${i}: string expected`);
      data = utf8(v);
    } else {
      if (!(v instanceof Uint8Array)) throw new AbiError(`argument ${i}: bytes expected`);
      data = v;
    }
    const tail = concatBytes(word(BigInt(data.length)), padRight(data));
    heads.push(word(BigInt(tailOffset)));
    tails.push(tail);
    tailOffset += tail.length;
  });
  return concatBytes(...heads, ...tails);
}

function readWord(data: Uint8Array, at: number, what: string): bigint {
  if (at < 0 || at + WORD > data.length) throw new AbiError(`${what}: out of bounds`);
  return BigInt(`0x${toHex(data.subarray(at, at + WORD))}`);
}

function decodeStatic(t: AbiType, w: bigint, raw: Uint8Array, what: string): AbiValue {
  switch (t) {
    case 'uint256':
    case 'uint64':
    case 'uint8':
      if (w >= 1n << BigInt(bits(t))) throw new AbiError(`${what}: ${t} out of range`);
      return w;
    case 'int128': {
      const v = w >= 1n << 255n ? w - (1n << 256n) : w;
      const lim = 1n << 127n;
      if (v < -lim || v >= lim) throw new AbiError(`${what}: int128 out of range`);
      return v;
    }
    case 'address':
      if (w >= 1n << 160n) throw new AbiError(`${what}: address has dirty high bytes`);
      return toChecksumAddress(raw.subarray(12));
    case 'bool':
      if (w > 1n) throw new AbiError(`${what}: bool is not 0 or 1`);
      return w === 1n;
    case 'bytes32':
      return Uint8Array.from(raw);
    default:
      throw new AbiError(`${t} is not static`);
  }
}

/**
 * Decodes a tuple of `types` strictly: every offset and length in bounds, numbers in range,
 * addresses and bools clean, strings valid UTF-8. Trailing bytes after the last tail are allowed
 * (the ABI permits them), bytes before the heads are not.
 */
export function decodeAbi(types: readonly AbiType[], data: Uint8Array): AbiValue[] {
  if (data.length < types.length * WORD) throw new AbiError(`ABI data is ${data.length} bytes, needs at least ${types.length * WORD}`);
  return types.map((t, i) => {
    const what = `value ${i} (${t})`;
    const w = readWord(data, i * WORD, what);
    if (!isDynamic(t)) return decodeStatic(t, w, data.subarray(i * WORD, (i + 1) * WORD), what);
    if (w > BigInt(data.length)) throw new AbiError(`${what}: offset out of bounds`);
    const off = Number(w);
    const len = readWord(data, off, `${what} length`);
    if (len > BigInt(data.length - off - WORD)) throw new AbiError(`${what}: length out of bounds`);
    const bytes = data.slice(off + WORD, off + WORD + Number(len));
    if (t === 'bytes') return bytes;
    try {
      return fromUtf8(bytes);
    } catch {
      throw new AbiError(`${what}: not UTF-8`);
    }
  });
}

/** One function of the registries: its signature, argument and result types. */
export interface AbiFunction {
  readonly signature: string;
  readonly inputs: readonly AbiType[];
  readonly outputs: readonly AbiType[];
}

const fn = (signature: string, outputs: readonly AbiType[] = []): AbiFunction => {
  const args = /^[A-Za-z]+\((.*)\)$/.exec(signature)?.[1] ?? '';
  return { signature, inputs: (args === '' ? [] : args.split(',')) as AbiType[], outputs };
};

export const FUNCTIONS = Object.freeze({
  getVersion: fn('getVersion()', ['string']),
  // IdentityRegistry
  register: fn('register()', ['uint256']),
  setAgentURI: fn('setAgentURI(uint256,string)'),
  tokenURI: fn('tokenURI(uint256)', ['string']),
  ownerOf: fn('ownerOf(uint256)', ['address']),
  getAgentWallet: fn('getAgentWallet(uint256)', ['address']),
  // ReputationRegistry
  getIdentityRegistry: fn('getIdentityRegistry()', ['address']),
  giveFeedback: fn('giveFeedback(uint256,int128,uint8,string,string,string,string,bytes32)'),
  revokeFeedback: fn('revokeFeedback(uint256,uint64)'),
  readFeedback: fn('readFeedback(uint256,address,uint64)', ['int128', 'uint8', 'string', 'string', 'bool']),
  getLastIndex: fn('getLastIndex(uint256,address)', ['uint64']),
});
export type FunctionName = keyof typeof FUNCTIONS;

/** `selector ‖ encodeAbi(inputs, args)`. */
export function encodeCall(name: FunctionName, args: readonly AbiValue[] = []): Uint8Array {
  const f = FUNCTIONS[name];
  return concatBytes(evmSelector(f.signature), encodeAbi(f.inputs, args));
}

/** The function a calldata's selector names, and its decoded arguments; null for an unknown selector. */
export function decodeCall(data: Uint8Array): { readonly name: FunctionName; readonly args: AbiValue[] } | null {
  if (data.length < 4) return null;
  for (const [name, f] of Object.entries(FUNCTIONS) as [FunctionName, AbiFunction][]) {
    if (bytesEqual(evmSelector(f.signature), data.subarray(0, 4))) return { name, args: decodeAbi(f.inputs, data.subarray(4)) };
  }
  return null;
}

export function decodeResult(name: FunctionName, data: Uint8Array): AbiValue[] {
  return decodeAbi(FUNCTIONS[name].outputs, data);
}

/** Event topic0 values. */
export const EVENTS = Object.freeze({
  NewFeedback: 'NewFeedback(uint256,address,uint64,int128,uint8,string,string,string,string,string,bytes32)',
  FeedbackRevoked: 'FeedbackRevoked(uint256,address,uint64)',
  Registered: 'Registered(uint256,string,address)',
  URIUpdated: 'URIUpdated(uint256,string,address)',
  Transfer: 'Transfer(address,address,uint256)',
});
export const topic0 = (event: keyof typeof EVENTS): string => `0x${toHex(keccak256(utf8(EVENTS[event])))}`;

/** A 32-byte topic for a uint256 or an address. */
export function topicOf(v: bigint | string): string {
  return `0x${toHex(typeof v === 'bigint' ? word(v) : concatBytes(new Uint8Array(12), parseEvmAddress(v)))}`;
}

export interface EvmLog {
  readonly address: string;
  readonly topics: readonly string[];
  readonly data: Uint8Array;
  readonly blockNumber: bigint;
  readonly blockHash: string;
  readonly transactionHash: string;
  readonly logIndex: number;
}

export interface NewFeedbackLog {
  readonly agentId: bigint;
  readonly clientAddress: string;
  readonly feedbackIndex: bigint;
  readonly value: bigint;
  readonly valueDecimals: number;
  readonly tag1: string;
  readonly tag2: string;
  readonly endpoint: string;
  readonly feedbackUri: string;
  readonly feedbackHash: Uint8Array;
  readonly log: EvmLog;
}

const topicWord = (t: string | undefined, what: string): Uint8Array => {
  if (t === undefined || !/^0x[0-9a-fA-F]{64}$/.test(t)) throw new AbiError(`${what}: not a 32-byte topic`);
  return fromHex(t, WORD);
};

/** Decodes a `NewFeedback` log strictly (topic0, the three indexed topics, and the data). */
export function decodeNewFeedback(log: EvmLog): NewFeedbackLog {
  if (log.topics.length !== 4 || log.topics[0]?.toLowerCase() !== topic0('NewFeedback')) throw new AbiError('not a NewFeedback log');
  const agentId = readWord(topicWord(log.topics[1], 'agentId topic'), 0, 'agentId');
  const clientWord = topicWord(log.topics[2], 'clientAddress topic');
  const client = decodeStatic('address', readWord(clientWord, 0, 'clientAddress'), clientWord, 'clientAddress') as string;
  const [feedbackIndex, value, valueDecimals, tag1, tag2, endpoint, feedbackUri, feedbackHash] = decodeAbi(
    ['uint64', 'int128', 'uint8', 'string', 'string', 'string', 'string', 'bytes32'],
    log.data,
  ) as [bigint, bigint, bigint, string, string, string, string, Uint8Array];
  // The indexed tag1 topic is keccak256(tag1).
  if (toHex(topicWord(log.topics[3], 'tag1 topic')) !== toHex(keccak256(utf8(tag1)))) throw new AbiError('NewFeedback tag1 topic does not hash tag1');
  return { agentId, clientAddress: client, feedbackIndex, value, valueDecimals: Number(valueDecimals), tag1, tag2, endpoint, feedbackUri, feedbackHash, log };
}

/** The agent id of an IdentityRegistry `Registered` log; null for any other log. */
export function registeredAgentId(log: EvmLog): bigint | null {
  if (log.topics[0]?.toLowerCase() !== topic0('Registered') || log.topics.length !== 3) return null;
  return readWord(topicWord(log.topics[1], 'agentId topic'), 0, 'agentId');
}

/** The viem ABI fragments of the functions the poster and the scripts send. */
export const identityRegistryAbi = [
  { type: 'function', name: 'register', stateMutability: 'nonpayable', inputs: [], outputs: [{ name: 'agentId', type: 'uint256' }] },
  {
    type: 'function',
    name: 'setAgentURI',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'agentId', type: 'uint256' },
      { name: 'newURI', type: 'string' },
    ],
    outputs: [],
  },
  { type: 'function', name: 'tokenURI', stateMutability: 'view', inputs: [{ name: 'tokenId', type: 'uint256' }], outputs: [{ name: '', type: 'string' }] },
  { type: 'function', name: 'ownerOf', stateMutability: 'view', inputs: [{ name: 'tokenId', type: 'uint256' }], outputs: [{ name: '', type: 'address' }] },
  { type: 'function', name: 'getVersion', stateMutability: 'pure', inputs: [], outputs: [{ name: '', type: 'string' }] },
  {
    type: 'event',
    name: 'Registered',
    inputs: [
      { name: 'agentId', type: 'uint256', indexed: true },
      { name: 'agentURI', type: 'string', indexed: false },
      { name: 'owner', type: 'address', indexed: true },
    ],
  },
] as const;

export const reputationRegistryAbi = [
  {
    type: 'function',
    name: 'giveFeedback',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'agentId', type: 'uint256' },
      { name: 'value', type: 'int128' },
      { name: 'valueDecimals', type: 'uint8' },
      { name: 'tag1', type: 'string' },
      { name: 'tag2', type: 'string' },
      { name: 'endpoint', type: 'string' },
      { name: 'feedbackURI', type: 'string' },
      { name: 'feedbackHash', type: 'bytes32' },
    ],
    outputs: [],
  },
  {
    type: 'function',
    name: 'revokeFeedback',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'agentId', type: 'uint256' },
      { name: 'feedbackIndex', type: 'uint64' },
    ],
    outputs: [],
  },
  {
    type: 'function',
    name: 'readFeedback',
    stateMutability: 'view',
    inputs: [
      { name: 'agentId', type: 'uint256' },
      { name: 'clientAddress', type: 'address' },
      { name: 'feedbackIndex', type: 'uint64' },
    ],
    outputs: [
      { name: 'value', type: 'int128' },
      { name: 'valueDecimals', type: 'uint8' },
      { name: 'tag1', type: 'string' },
      { name: 'tag2', type: 'string' },
      { name: 'isRevoked', type: 'bool' },
    ],
  },
  {
    type: 'function',
    name: 'getLastIndex',
    stateMutability: 'view',
    inputs: [
      { name: 'agentId', type: 'uint256' },
      { name: 'clientAddress', type: 'address' },
    ],
    outputs: [{ name: '', type: 'uint64' }],
  },
  { type: 'function', name: 'getVersion', stateMutability: 'pure', inputs: [], outputs: [{ name: '', type: 'string' }] },
  {
    type: 'event',
    name: 'NewFeedback',
    inputs: [
      { name: 'agentId', type: 'uint256', indexed: true },
      { name: 'clientAddress', type: 'address', indexed: true },
      { name: 'feedbackIndex', type: 'uint64', indexed: false },
      { name: 'value', type: 'int128', indexed: false },
      { name: 'valueDecimals', type: 'uint8', indexed: false },
      { name: 'indexedTag1', type: 'string', indexed: true },
      { name: 'tag1', type: 'string', indexed: false },
      { name: 'tag2', type: 'string', indexed: false },
      { name: 'endpoint', type: 'string', indexed: false },
      { name: 'feedbackURI', type: 'string', indexed: false },
      { name: 'feedbackHash', type: 'bytes32', indexed: false },
    ],
  },
] as const;
