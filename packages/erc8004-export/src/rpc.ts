/**
 * Read-only Base Sepolia access over JSON-RPC (eth_chainId, eth_call, eth_getLogs, receipts,
 * eth_estimateGas, fees), with strict result parsing. Browser-safe: global fetch only. The one
 * write, eth_sendRawTransaction, is in poster.ts and runs only under --execute.
 */
import { evmSelector, fromHex, parseEvmAddress, toChecksumAddress, toHex } from '@opentab/codec';
import { type AbiValue, decodeNewFeedback, decodeResult, encodeCall, type EvmLog, type FunctionName, type NewFeedbackLog, topic0, topicOf } from './abi.js';
import { BASE_SEPOLIA_CHAIN_ID, IDENTITY_REGISTRY, REGISTRY_VERSION, REPUTATION_REGISTRY } from './constants.js';

/** A JSON-RPC endpoint. Tests use a fake that answers from recorded responses. */
export interface EvmRpc {
  request(method: string, params: readonly unknown[]): Promise<unknown>;
}

export class EvmRpcError extends Error {
  override readonly name = 'EvmRpcError';
  /** The JSON-RPC error code (3 or -32000 for a revert), or null for a transport or parse error. */
  readonly code: number | null;
  readonly data: string | null;
  constructor(message: string, code: number | null = null, data: string | null = null) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

/** The export must not run: the chain or a registry is not the one this code was written for. */
export class ExportRefused extends Error {
  override readonly name = 'ExportRefused';
}

export interface HttpRpcOptions {
  readonly fetch?: (input: string, init?: RequestInit) => Promise<Response>;
  readonly timeoutMs?: number;
  /** Attempts per request on transport failures. Default 3. */
  readonly attempts?: number;
}

/** JSON-RPC 2.0 over HTTPS POST. */
export function httpEvmRpc(url: string, opts: HttpRpcOptions = {}): EvmRpc {
  const u = new URL(url);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1'))) {
    throw new TypeError('the RPC URL must be https (http only for localhost)');
  }
  const f = opts.fetch ?? ((input, init) => fetch(input, init));
  const attempts = opts.attempts ?? 3;
  let id = 0;
  const once = async (method: string, params: readonly unknown[]): Promise<unknown> => {
    const res = await f(u.toString(), {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
      signal: AbortSignal.timeout(opts.timeoutMs ?? 20_000),
      redirect: 'error',
    });
    if (res.status === 429 || res.status >= 500) throw new TransientRpcError(`${method}: HTTP ${res.status}`);
    if (!res.ok) throw new EvmRpcError(`${method}: HTTP ${res.status}`);
    const body = (await res.json()) as { result?: unknown; error?: { code?: number; message?: string; data?: unknown } };
    if (body.error !== undefined) {
      throw new EvmRpcError(`${method}: ${body.error.message ?? 'error'}`, body.error.code ?? null, typeof body.error.data === 'string' ? body.error.data : null);
    }
    return body.result;
  };
  return {
    async request(method, params) {
      // A transport failure (connect timeout, reset, 429, 5xx) is asked again; an answer never is.
      for (let attempt = 1; ; attempt++) {
        try {
          return await once(method, params);
        } catch (e) {
          if (e instanceof EvmRpcError || attempt >= attempts) throw e;
          await new Promise((r) => setTimeout(r, 500 * 2 ** (attempt - 1)));
        }
      }
    },
  };
}

class TransientRpcError extends Error {
  override readonly name = 'TransientRpcError';
}

const QUANTITY = /^0x(0|[1-9a-fA-F][0-9a-fA-F]*)$/;
const DATA = /^0x([0-9a-fA-F]{2})*$/;
const HASH = /^0x[0-9a-fA-F]{64}$/;

export function quantity(v: unknown, what: string): bigint {
  if (typeof v !== 'string' || !QUANTITY.test(v)) throw new EvmRpcError(`${what}: not a hex quantity`);
  return BigInt(v);
}

export function dataOf(v: unknown, what: string): Uint8Array {
  if (typeof v !== 'string' || !DATA.test(v)) throw new EvmRpcError(`${what}: not hex data`);
  return fromHex(v);
}

function hashOf(v: unknown, what: string): string {
  if (typeof v !== 'string' || !HASH.test(v)) throw new EvmRpcError(`${what}: not a 32-byte hash`);
  return v.toLowerCase();
}

const hexQ = (n: bigint): string => `0x${n.toString(16)}`;
const hexData = (b: Uint8Array): string => `0x${toHex(b)}`;

function logOf(raw: unknown, what: string): EvmLog {
  const l = raw as Record<string, unknown> | null;
  if (l === null || typeof l !== 'object' || !Array.isArray(l.topics)) throw new EvmRpcError(`${what}: not a log`);
  return {
    address: toChecksumAddress(parseEvmAddress(String(l.address))),
    topics: l.topics.map((t, i) => hashOf(t, `${what}.topics[${i}]`)),
    data: dataOf(l.data, `${what}.data`),
    blockNumber: quantity(l.blockNumber, `${what}.blockNumber`),
    blockHash: hashOf(l.blockHash, `${what}.blockHash`),
    transactionHash: hashOf(l.transactionHash, `${what}.transactionHash`),
    logIndex: Number(quantity(l.logIndex, `${what}.logIndex`)),
  };
}

export interface EvmReceipt {
  readonly transactionHash: string;
  readonly status: 'success' | 'reverted';
  readonly blockNumber: bigint;
  readonly blockHash: string;
  readonly from: string;
  readonly to: string | null;
  readonly gasUsed: bigint;
  readonly logs: readonly EvmLog[];
}

export interface EvmTransaction {
  readonly hash: string;
  readonly from: string;
  readonly to: string | null;
  readonly input: Uint8Array;
  readonly value: bigint;
  readonly chainId: bigint | null;
  readonly blockNumber: bigint | null;
}

export interface StoredFeedback {
  readonly value: bigint;
  readonly valueDecimals: number;
  readonly tag1: string;
  readonly tag2: string;
  readonly isRevoked: boolean;
}

export type BlockTag = bigint | 'latest';

/** The read-only Base Sepolia calls of the export and the verify kit. */
export class EvmReader {
  readonly rpc: EvmRpc;
  readonly identity: string;
  readonly reputation: string;

  constructor(rpc: EvmRpc, registries: { identity?: string; reputation?: string } = {}) {
    this.rpc = rpc;
    this.identity = registries.identity ?? IDENTITY_REGISTRY;
    this.reputation = registries.reputation ?? REPUTATION_REGISTRY;
  }

  async chainId(): Promise<number> {
    return Number(quantity(await this.rpc.request('eth_chainId', []), 'eth_chainId'));
  }

  async blockNumber(): Promise<bigint> {
    return quantity(await this.rpc.request('eth_blockNumber', []), 'eth_blockNumber');
  }

  async balance(address: string): Promise<bigint> {
    return quantity(await this.rpc.request('eth_getBalance', [address, 'latest']), 'eth_getBalance');
  }

  async nonce(address: string, tag: 'latest' | 'pending' = 'pending'): Promise<bigint> {
    return quantity(await this.rpc.request('eth_getTransactionCount', [address, tag]), 'eth_getTransactionCount');
  }

  /** eth_call; a revert throws {@link EvmRpcError} with the revert data when the node gives it. */
  async call(to: string, data: Uint8Array, opts: { block?: BlockTag; from?: string } = {}): Promise<Uint8Array> {
    const tx: Record<string, string> = { to, data: hexData(data) };
    if (opts.from !== undefined) tx.from = opts.from;
    const block = opts.block === undefined || opts.block === 'latest' ? 'latest' : hexQ(opts.block);
    return dataOf(await this.rpc.request('eth_call', [tx, block]), `eth_call ${to}`);
  }

  async read(to: string, name: FunctionName, args: readonly AbiValue[] = [], block?: BlockTag): Promise<AbiValue[]> {
    return decodeResult(name, await this.call(to, encodeCall(name, args), block === undefined ? {} : { block }));
  }

  async getVersion(registry: string, block?: BlockTag): Promise<string> {
    return (await this.read(registry, 'getVersion', [], block))[0] as string;
  }

  /**
   * Fails closed ({@link ExportRefused}) unless the node is Base Sepolia (84532) and both registries
   * answer `getVersion()` = "2.0.0" (at `block` when given).
   */
  async assertRegistries(block?: BlockTag): Promise<{ chainId: number; identityVersion: string; reputationVersion: string }> {
    const chainId = await this.chainId();
    if (chainId !== BASE_SEPOLIA_CHAIN_ID) throw new ExportRefused(`the RPC is chain ${chainId}, not Base Sepolia (${BASE_SEPOLIA_CHAIN_ID})`);
    const identityVersion = await this.getVersion(this.identity, block);
    const reputationVersion = await this.getVersion(this.reputation, block);
    for (const [name, v] of [['IdentityRegistry', identityVersion], ['ReputationRegistry', reputationVersion]] as const) {
      if (v !== REGISTRY_VERSION) throw new ExportRefused(`${name} getVersion() is ${JSON.stringify(v)}, not "${REGISTRY_VERSION}"`);
    }
    return { chainId, identityVersion, reputationVersion };
  }

  /** `ownerOf(agentId)`, or null when the token does not exist (the call reverts). */
  async ownerOf(agentId: bigint, block?: BlockTag): Promise<string | null> {
    try {
      return (await this.read(this.identity, 'ownerOf', [agentId], block))[0] as string;
    } catch (e) {
      if (e instanceof EvmRpcError && e.code !== null) return null;
      throw e;
    }
  }

  /** `tokenURI(agentId)` (the agent URI), or null when the token does not exist. */
  async tokenURI(agentId: bigint, block?: BlockTag): Promise<string | null> {
    try {
      return (await this.read(this.identity, 'tokenURI', [agentId], block))[0] as string;
    } catch (e) {
      if (e instanceof EvmRpcError && e.code !== null) return null;
      throw e;
    }
  }

  async getLastIndex(agentId: bigint, client: string, block?: BlockTag): Promise<bigint> {
    return (await this.read(this.reputation, 'getLastIndex', [agentId, client], block))[0] as bigint;
  }

  async readFeedback(agentId: bigint, client: string, index: bigint, block?: BlockTag): Promise<StoredFeedback> {
    const [value, valueDecimals, tag1, tag2, isRevoked] = (await this.read(this.reputation, 'readFeedback', [agentId, client, index], block)) as [bigint, bigint, string, string, boolean];
    return { value, valueDecimals: Number(valueDecimals), tag1, tag2, isRevoked };
  }

  async receipt(txHash: string): Promise<EvmReceipt | null> {
    const r = (await this.rpc.request('eth_getTransactionReceipt', [txHash])) as Record<string, unknown> | null;
    if (r === null) return null;
    if (typeof r !== 'object' || !Array.isArray(r.logs)) throw new EvmRpcError('eth_getTransactionReceipt: not a receipt');
    const status = quantity(r.status, 'receipt.status');
    return {
      transactionHash: hashOf(r.transactionHash, 'receipt.transactionHash'),
      status: status === 1n ? 'success' : 'reverted',
      blockNumber: quantity(r.blockNumber, 'receipt.blockNumber'),
      blockHash: hashOf(r.blockHash, 'receipt.blockHash'),
      from: toChecksumAddress(parseEvmAddress(String(r.from))),
      to: r.to === null || r.to === undefined ? null : toChecksumAddress(parseEvmAddress(String(r.to))),
      gasUsed: quantity(r.gasUsed, 'receipt.gasUsed'),
      logs: r.logs.map((l, i) => logOf(l, `receipt.logs[${i}]`)),
    };
  }

  async transaction(txHash: string): Promise<EvmTransaction | null> {
    const t = (await this.rpc.request('eth_getTransactionByHash', [txHash])) as Record<string, unknown> | null;
    if (t === null) return null;
    if (typeof t !== 'object') throw new EvmRpcError('eth_getTransactionByHash: not a transaction');
    return {
      hash: hashOf(t.hash, 'tx.hash'),
      from: toChecksumAddress(parseEvmAddress(String(t.from))),
      to: t.to === null || t.to === undefined ? null : toChecksumAddress(parseEvmAddress(String(t.to))),
      input: dataOf(t.input, 'tx.input'),
      value: quantity(t.value, 'tx.value'),
      chainId: t.chainId === undefined || t.chainId === null ? null : quantity(t.chainId, 'tx.chainId'),
      blockNumber: t.blockNumber === null || t.blockNumber === undefined ? null : quantity(t.blockNumber, 'tx.blockNumber'),
    };
  }

  async getLogs(filter: { address: string; topics: readonly (string | null)[]; fromBlock: bigint; toBlock: bigint }): Promise<EvmLog[]> {
    const raw = await this.rpc.request('eth_getLogs', [
      { address: filter.address, topics: filter.topics, fromBlock: hexQ(filter.fromBlock), toBlock: hexQ(filter.toBlock) },
    ]);
    if (!Array.isArray(raw)) throw new EvmRpcError('eth_getLogs: not a list');
    return raw.map((l, i) => logOf(l, `eth_getLogs[${i}]`));
  }

  /**
   * Every `NewFeedback` log `client` gave `agentId` in [fromBlock, toBlock], in chunks of `chunk`
   * blocks (sepolia.base.org allows 200 blocks per eth_getLogs).
   */
  async newFeedbackLogs(agentId: bigint, client: string, fromBlock: bigint, toBlock: bigint, chunk = 200n): Promise<NewFeedbackLog[]> {
    const out: NewFeedbackLog[] = [];
    for (let start = fromBlock; start <= toBlock; start += chunk) {
      const end = start + chunk - 1n < toBlock ? start + chunk - 1n : toBlock;
      const logs = await this.getLogs({ address: this.reputation, topics: [topic0('NewFeedback'), topicOf(agentId), topicOf(client)], fromBlock: start, toBlock: end });
      for (const l of logs) out.push(decodeNewFeedback(l));
    }
    return out;
  }

  /**
   * Every post `client` made about `agentId` since `fromBlock`, found without a long log scan: for
   * each feedback index, the first block whose `getLastIndex` reaches it (bisection over historical
   * eth_call), then that one block's logs. Throws when an index cannot be found.
   */
  async postsByIndex(agentId: bigint, client: string, fromBlock: bigint, indices?: readonly bigint[]): Promise<NewFeedbackLog[]> {
    const tip = await this.blockNumber();
    const last = await this.getLastIndex(agentId, client, tip);
    const out: NewFeedbackLog[] = [];
    let lo = fromBlock;
    for (let i = 1n; i <= last; i++) {
      if (indices !== undefined && !indices.includes(i)) continue;
      let a = lo;
      let b = tip;
      if ((await this.getLastIndex(agentId, client, a)) >= i) b = a;
      while (b - a > 1n) {
        const mid = (a + b) / 2n;
        if ((await this.getLastIndex(agentId, client, mid)) >= i) b = mid;
        else a = mid;
      }
      const found = (await this.newFeedbackLogs(agentId, client, b, b)).find((l) => l.feedbackIndex === i);
      if (found === undefined) throw new EvmRpcError(`feedback ${i} by ${client} about agent ${agentId} was not found at block ${b}`);
      out.push(found);
      lo = b;
    }
    return out;
  }

  async estimateGas(tx: { from: string; to: string; data: Uint8Array; value?: bigint }): Promise<bigint> {
    return quantity(
      await this.rpc.request('eth_estimateGas', [{ from: tx.from, to: tx.to, data: hexData(tx.data), value: hexQ(tx.value ?? 0n) }]),
      'eth_estimateGas',
    );
  }

  /** The latest block's base fee and the node's suggested priority fee (wei per gas). */
  async fees(): Promise<{ baseFeePerGas: bigint; maxPriorityFeePerGas: bigint }> {
    const block = (await this.rpc.request('eth_getBlockByNumber', ['latest', false])) as Record<string, unknown> | null;
    if (block === null || typeof block !== 'object') throw new EvmRpcError('eth_getBlockByNumber: no block');
    const baseFeePerGas = quantity(block.baseFeePerGas, 'baseFeePerGas');
    const maxPriorityFeePerGas = quantity(await this.rpc.request('eth_maxPriorityFeePerGas', []), 'eth_maxPriorityFeePerGas');
    return { baseFeePerGas, maxPriorityFeePerGas };
  }

  /**
   * OP Stack L1 data fee upper bound for an unsigned transaction of `size` bytes, from the
   * GasPriceOracle predeploy (`getL1FeeUpperBound(uint256)`, Fjord and later).
   */
  async l1FeeUpperBound(size: number): Promise<bigint | null> {
    try {
      const data = new Uint8Array([...evmSelector('getL1FeeUpperBound(uint256)'), ...fromHex(size.toString(16).padStart(64, '0'))]);
      const out = await this.call(GAS_PRICE_ORACLE, data);
      return BigInt(`0x${toHex(out.subarray(0, 32))}`);
    } catch {
      return null;
    }
  }

  /**
   * Simulates `calls` in order in one block (eth_simulateV1, read-only): gas used and success of each,
   * or null when the endpoint does not support it. Used to estimate calls that depend on an earlier
   * one (setAgentURI right after register).
   */
  async simulate(calls: readonly { from: string; to: string; data: Uint8Array }[]): Promise<{ gasUsed: bigint; ok: boolean; returnData: Uint8Array }[] | null> {
    let raw: unknown;
    try {
      raw = await this.rpc.request('eth_simulateV1', [{ blockStateCalls: [{ calls: calls.map((c) => ({ from: c.from, to: c.to, data: hexData(c.data) })) }] }, 'latest']);
    } catch {
      return null;
    }
    const block = Array.isArray(raw) ? (raw[0] as { calls?: unknown } | undefined) : undefined;
    if (block === undefined || !Array.isArray(block.calls)) return null;
    return block.calls.map((c, i) => {
      const r = c as Record<string, unknown>;
      return { gasUsed: quantity(r.gasUsed, `simulate[${i}].gasUsed`), ok: quantity(r.status, `simulate[${i}].status`) === 1n, returnData: dataOf(r.returnData ?? '0x', `simulate[${i}].returnData`) };
    });
  }

  /** The block's timestamp (seconds). */
  async blockTimestamp(block: bigint): Promise<bigint> {
    const b = (await this.rpc.request('eth_getBlockByNumber', [hexQ(block), false])) as Record<string, unknown> | null;
    if (b === null || typeof b !== 'object') throw new EvmRpcError(`eth_getBlockByNumber ${block}: no block`);
    return quantity(b.timestamp, 'timestamp');
  }
}

/** OP Stack GasPriceOracle predeploy. */
export const GAS_PRICE_ORACLE = '0x420000000000000000000000000000000000000F';
