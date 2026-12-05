/**
 * Test worlds: the recorded one (test/fixtures/recorded-2026-12-05.json, real answers) and a
 * synthetic one in which every link, consent and standing can be set, with a fake Base Sepolia
 * JSON-RPC. No network.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  type AgentView,
  accountAddressFromBase58,
  type BureauEvent,
  decodeAgentOfResult,
  decodeBureauEvent,
  decodeLineOfResult,
  decodeStandingOfResult,
  decodeTabOfResult,
  encodeBureauEvent,
  encodeExternalKeyId,
  type ExternalKeyId,
  fromHex,
  keccak256,
  type LineView,
  type Registration,
  secp256k1KeyId,
  sha256,
  type Standing,
  type StandingKey,
  type TabView,
  TESTNET_CIS8,
  TESTNET_GENESIS_HEX,
  toHex,
  utf8,
} from '@opentab/codec';
import { privateKeyToAccount } from 'viem/accounts';
import { parseTransaction, type Hex } from 'viem';
import { type AbiValue, decodeAbi, decodeCall, encodeAbi, type EvmLog, topic0, topicOf } from '../src/abi.js';
import type { BlockRef, BureauTx, CcdReads } from '../src/ccd.js';
import { decodeGetMetadataResult } from '../src/ccd.js';
import type { BureauEventLocator } from '../src/collect.js';
import { IDENTITY_REGISTRY, REPUTATION_REGISTRY } from '../src/constants.js';
import { buildConsentValue } from '../src/consent.js';
import type { EvmSigner } from '../src/evmKey.js';
import { EvmRpcError, type EvmRpc } from '../src/rpc.js';

// ---------------------------------------------------------------------------
// The recorded world

export interface Recorded {
  window: { fromMs: string; toMs: string; fromHeight: string; toHeight: string; toBlock: string };
  blocks: { height: string; hash: string; timeMs: string }[];
  lines: Record<string, string | null>;
  tabs: Record<string, string | null>;
  located: Record<string, string[]>;
  txs: Record<string, { blockHash: string; blockHeight: string; blockTime: string; ok: boolean; entrypoints: string[]; events: string[] }>;
  agents: Record<string, string>;
  consentMetadata: string;
  standingKey: { kind: 'account'; account: string };
  standing: string;
  base: { chainId: string; identityGetVersion: string; reputationGetVersion: string; blockNumber: string };
}

export const REC: Recorded = JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures', 'recorded-2026-12-05.json'), 'utf8')) as Recorded;
const h = (x: string): Uint8Array => fromHex(x);

export const recordedWindow = () => ({
  fromMs: BigInt(REC.window.fromMs),
  toMs: BigInt(REC.window.toMs),
  fromHeight: BigInt(REC.window.fromHeight),
  toHeight: BigInt(REC.window.toHeight),
  toBlock: REC.window.toBlock,
});

export function recordedBlock(i: number): BlockRef {
  const b = REC.blocks[i]!;
  return { hash: b.hash, height: BigInt(b.height), timeMs: BigInt(b.timeMs) };
}

export const recordedTx = (hash: string): BureauTx | null => {
  const t = REC.txs[hash];
  if (t === undefined) return null;
  return { hash, blockHash: t.blockHash, blockHeight: BigInt(t.blockHeight), blockTime: BigInt(t.blockTime), ok: t.ok, entrypoints: t.entrypoints, events: t.events.map((e) => decodeBureauEvent(h(e))) };
};

/** CcdReads answering from the recording (views at the window's end block only). */
export function recordedCcd(): CcdReads {
  // The views were recorded at the window's end block; the next block (the recorded "finalized"
  // one) changed none of them.
  const atEnd = (block: string) => {
    if (block !== REC.window.toBlock && block !== REC.blocks[3]!.hash) throw new Error(`not recorded at block ${block}`);
  };
  return {
    genesis: async () => TESTNET_GENESIS_HEX,
    finalizedBlock: async () => recordedBlock(3),
    blockAtHeight: async (height) => {
      const i = REC.blocks.findIndex((b) => BigInt(b.height) === height);
      if (i < 0) throw new Error(`block ${height} not recorded`);
      return recordedBlock(i);
    },
    agentOf: async (token, block) => (atEnd(block), decodeAgentOfResult(h(REC.agents[token.toString()] ?? '00'), token)),
    getMetadata: async (_token, _key, block) => (atEnd(block), decodeGetMetadataResult(h(REC.consentMetadata))),
    ownerOfKey: async () => null,
    lineOf: async (id, block) => (atEnd(block), decodeLineOfResult(h(REC.lines[id.toString()] ?? '00'))),
    tabOf: async (id, block) => (atEnd(block), decodeTabOfResult(h(REC.tabs[id.toString()] ?? '00'))),
    standingOf: async (_key, block) => (atEnd(block), decodeStandingOfResult(h(REC.standing))),
    bureauTx: async (hash) => recordedTx(hash),
  };
}

export const recordedLocator = (): BureauEventLocator => ({ tabTxs: async (tab) => REC.located[tab.toString()] ?? [] });

// ---------------------------------------------------------------------------
// Test keys (TEST ONLY: derived from public seeds, never funded or bound)

export interface TestKey {
  readonly secret: Hex;
  readonly address: string;
  readonly pk33: Uint8Array;
  readonly keyId: ExternalKeyId;
}

export function testKey(seed: string): TestKey {
  const secret = `0x${toHex(keccak256(utf8(`opentab TEST-ONLY seed: ${seed}`)))}` as Hex;
  const account = privateKeyToAccount(secret);
  const pk65 = fromHex(account.publicKey, 65);
  const keyId = secp256k1KeyId(pk65);
  return { secret, address: account.address, pk33: keyId.publicKey, keyId };
}

export function testSigner(k: TestKey): EvmSigner {
  const account = privateKeyToAccount(k.secret);
  return {
    address: account.address,
    publicKeyCompressed: k.pk33,
    signTransaction: (tx) =>
      account.signTransaction({
        type: 'eip1559',
        chainId: tx.chainId,
        nonce: Number(tx.nonce),
        to: tx.to as Hex,
        data: `0x${toHex(tx.data)}`,
        value: tx.value,
        gas: tx.gas,
        maxFeePerGas: tx.maxFeePerGas,
        maxPriorityFeePerGas: tx.maxPriorityFeePerGas,
      }),
    signMessageRaw: async (m) => fromHex(await account.signMessage({ message: { raw: m } }), 65),
  };
}

export const SCOUT_KEY = testKey('scout erc8004');
export const METER_KEY = testKey('meter erc8004');
export const NOTARY_KEY = testKey('notary erc8004');

// ---------------------------------------------------------------------------
// The synthetic Concordium world

export const O1 = '3dEYKfpWvasEeGJyfeRPvu28exxzWgn6jiXh98QaEYPZ6CDNBG';
export const O2 = '4s68H3GkZLJmAGUvjpc6oN7soAMqBTmkcxFcxPQDd5yNUXiS2X';
export const OTHER = '3Fw584tp3KzMeNfpRwbzc9aMoURZfmCzghpXwgYb9fmptLMFbE';
const GENESIS_MS = BigInt(Date.parse('2026-01-01T00:00:00Z'));
const BLOCK_MS = 2_000n;
export const AT = (iso: string): bigint => BigInt(Date.parse(iso));
export const heightAt = (ms: bigint): bigint => (ms - GENESIS_MS - 500n) / BLOCK_MS;
const blockHash = (height: bigint): string => toHex(sha256(utf8(`block ${height}`)));

const BASE_LINE: LineView = decodeLineOfResult(h(REC.lines['3']!))!;
const BASE_TAB: TabView = decodeTabOfResult(h(REC.tabs['33']!))!;
const BASE_AGENT: AgentView = decodeAgentOfResult(h(REC.agents['1492']!), 1492n)!;

export class World implements CcdReads {
  nowMs: bigint;
  lines = new Map<bigint, LineView>();
  tabs = new Map<bigint, { lineId: bigint; sellerToken: bigint }>();
  txs = new Map<string, BureauTx>();
  /** tab -> the hashes the indexer returns. */
  located = new Map<bigint, string[]>();
  agents = new Map<bigint, AgentView>();
  registrations = new Map<string, Registration>();
  /** token -> metadata value, with the height it was set at (the latest write wins at a block). */
  metadata = new Map<bigint, { height: bigint; value: Uint8Array | null }[]>();
  standing: Standing = decodeStandingOfResult(h(REC.standing));
  genesisHex = TESTNET_GENESIS_HEX;
  #txCount = 0;
  #byHash = new Map<string, bigint>();

  constructor(nowIso: string) {
    this.nowMs = AT(nowIso);
  }

  block(height: bigint): BlockRef {
    const hash = blockHash(height);
    this.#byHash.set(hash, height);
    return { hash, height, timeMs: GENESIS_MS + height * BLOCK_MS + 500n };
  }

  heightOf(hash: string): bigint {
    const height = this.#byHash.get(hash);
    if (height === undefined) throw new Error(`unknown block ${hash}`);
    return height;
  }

  // CcdReads
  genesis = async (): Promise<string> => this.genesisHex;
  finalizedBlock = async (): Promise<BlockRef> => this.block(heightAt(this.nowMs));
  blockAtHeight = async (height: bigint): Promise<BlockRef> => {
    if (height < 0n || height > heightAt(this.nowMs)) throw new Error(`no block at ${height}`);
    return this.block(height);
  };
  agentOf = async (token: bigint, _block: string): Promise<AgentView | null> => this.agents.get(token) ?? null;
  getMetadata = async (token: bigint, _key: string, block: string): Promise<Uint8Array | null> => {
    const at = this.heightOf(block);
    const writes = (this.metadata.get(token) ?? []).filter((w) => w.height <= at);
    return writes.length === 0 ? null : writes[writes.length - 1]!.value;
  };
  ownerOfKey = async (key: ExternalKeyId, _block: string): Promise<Registration | null> => this.registrations.get(toHex(encodeExternalKeyId(key))) ?? null;
  lineOf = async (id: bigint, _block: string): Promise<LineView | null> => this.lines.get(id) ?? null;
  standingOf = async (_key: StandingKey, _block: string): Promise<Standing> => this.standing;
  bureauTx = async (hash: string): Promise<BureauTx | null> => this.txs.get(hash) ?? null;
  tabOf = async (id: bigint, block: string): Promise<TabView | null> => {
    const tab = this.tabs.get(id);
    if (tab === undefined) return null;
    const at = this.heightOf(block);
    const view: TabView = { ...BASE_TAB, lineId: tab.lineId, sellerToken: tab.sellerToken, lastSettledCycle: null, lastSettledAt: null, status: 'Active' };
    const evs = [...this.txs.values()].filter((t) => t.blockHeight <= at).sort((a, b) => Number(a.blockHeight - b.blockHeight));
    for (const t of evs) {
      for (const e of t.events) {
        if (!('tabId' in e) || e.tabId !== id) continue;
        if (e.type === 'TabSettled') Object.assign(view, { lastSettledCycle: e.cycle, lastSettledAt: t.blockTime, lastOnTime: e.onTime, lastAcked: e.acked });
        if (e.type === 'DefaultReported') view.status = 'Defaulted';
        if (e.type === 'DefaultCured') view.status = 'Active';
        if (e.type === 'TabClosed') view.status = 'Closed';
      }
    }
    return view;
  };

  locator(): BureauEventLocator {
    return { tabTxs: async (tab) => this.located.get(tab) ?? [] };
  }

  /** Logs `events` in a new transaction at time `iso`, located for `tab` (unless `hidden`). */
  tx(iso: string, events: BureauEvent[], opts: { tab?: bigint; hidden?: boolean; ok?: boolean } = {}): string {
    const height = heightAt(AT(iso));
    const b = this.block(height);
    const hash = toHex(sha256(utf8(`tx ${this.#txCount++}`)));
    // Round-trip through the codec so the events are exactly what a node would decode.
    const entry = { TabOpened: 'openTab', TabSettled: 'settleTab', DefaultReported: 'reportDefault', DefaultCured: 'settleTab', TabClosed: 'closeTab' } as Record<string, string>;
    const entrypoints = [`tab_bureau.${entry[events[0]?.type ?? ''] ?? 'other'}`];
    this.txs.set(hash, { hash, blockHash: b.hash, blockHeight: height, blockTime: b.timeMs, ok: opts.ok ?? true, entrypoints, events: events.map((e) => decodeBureauEvent(encodeBureauEvent(e))) });
    const tab = opts.tab ?? events.map((e) => ('tabId' in e ? e.tabId : null)).find((t) => t !== null) ?? null;
    if (tab !== null && opts.hidden !== true) this.located.set(tab, [...(this.located.get(tab) ?? []), hash]);
    return hash;
  }

  line(id: bigint, buyerToken: bigint, owner = O2): void {
    this.lines.set(id, { ...BASE_LINE, buyerToken, owner: accountAddressFromBase58(owner), standingKey: { kind: 'account', account: accountAddressFromBase58(owner) } });
  }

  openTab(iso: string, tabId: bigint, lineId: bigint, sellerToken: bigint): string {
    this.tabs.set(tabId, { lineId, sellerToken });
    return this.tx(iso, [{ type: 'TabOpened', tabId, lineId, sellerToken }]);
  }

  settle(iso: string, tabId: bigint, cycle: number, onTime = true, acked = true): string {
    return this.tx(iso, [{ type: 'TabSettled', tabId, cycle, onTime, acked }]);
  }

  agent(token: bigint, owner: string, key: ExternalKeyId | null, status: 'Active' | 'Revoked' = 'Active'): void {
    this.agents.set(token, { ...BASE_AGENT, tokenId: token, ownerAccount: accountAddressFromBase58(owner), status, externalReference: key === null ? null : { contract: TESTNET_CIS8, kind: 'Cis8', key } });
  }

  bind(key: ExternalKeyId, owner: string, status: 'Active' | 'Revoked' = 'Active'): void {
    this.registrations.set(toHex(encodeExternalKeyId(key)), { owner: accountAddressFromBase58(owner), externalKey: key, proofScheme: 'ethereum-personal-sign', metadata: [], status, lastUpdated: 0n });
  }

  setMetadata(token: bigint, iso: string, value: Uint8Array | null): void {
    this.metadata.set(token, [...(this.metadata.get(token) ?? []), { height: heightAt(AT(iso)), value }]);
  }
}

export const consentFor = (agentId: string, opts: { owner?: string; sellers?: string[]; notAfter?: string } = {}): Uint8Array =>
  buildConsentValue({ owner: opts.owner ?? O2, agentId, sellers: opts.sellers ?? ['1494', '1495'], notAfter: opts.notAfter ?? '2027-03-31T00:00:00Z' });

/**
 * The standard synthetic world: Scout (1492, owner O2) bound to SCOUT_KEY, which owns ERC-8004
 * agent 7; Meter (1494) and Notary (1495), owner O1, bound to their keys; consent given on
 * 1 Nov; line 0 with tab 0 (Meter, 20 on-time cycles in November) and tab 1 (Notary, 2 cycles);
 * line 1 of another buyer with a defaulted tab 2 with Meter. Ids are sequential, as on chain.
 */
export function standardWorld(): World {
  const w = new World('2026-12-05T10:00:00Z');
  w.agent(1492n, O2, SCOUT_KEY.keyId);
  w.agent(1494n, O1, METER_KEY.keyId);
  w.agent(1495n, O1, NOTARY_KEY.keyId);
  w.bind(SCOUT_KEY.keyId, O2);
  w.bind(METER_KEY.keyId, O1);
  w.bind(NOTARY_KEY.keyId, O1);
  w.setMetadata(1492n, '2026-11-01T00:00:00Z', consentFor('7'));
  w.line(0n, 1492n);
  w.line(1n, 1497n, OTHER);
  w.openTab('2026-11-02T00:00:00Z', 0n, 0n, 1494n);
  for (let c = 0; c < 20; c++) w.settle(`2026-11-${String(5 + c).padStart(2, '0')}T12:00:00Z`, 0n, c);
  w.openTab('2026-11-02T01:00:00Z', 1n, 0n, 1495n);
  w.settle('2026-11-10T08:00:00Z', 1n, 0);
  w.settle('2026-11-11T08:00:00Z', 1n, 1);
  // Another buyer's defaulted tab with Meter: not Scout's standing.
  w.openTab('2026-11-03T00:00:00Z', 2n, 1n, 1494n);
  w.tx('2026-11-20T00:00:00Z', [{ type: 'DefaultReported', tabId: 2n, evidenceHash: new Uint8Array(32) }]);
  return w;
}

// ---------------------------------------------------------------------------
// The fake Base Sepolia

const word = (v: AbiValue, t: Parameters<typeof encodeAbi>[0][number]): string => `0x${toHex(encodeAbi([t], [v]))}`;
const decodeAbiData = (data: Uint8Array) =>
  decodeAbi(['uint64', 'int128', 'uint8', 'string', 'string', 'string', 'string', 'bytes32'], data) as [bigint, bigint, bigint, string, string, string, string, Uint8Array];

export class FakeEvm implements EvmRpc {
  chainId = 84532;
  versions: Record<string, string> = { [IDENTITY_REGISTRY.toLowerCase()]: '2.0.0', [REPUTATION_REGISTRY.toLowerCase()]: '2.0.0' };
  owners = new Map<bigint, string>();
  tokenUris = new Map<bigint, string>();
  /** `${agentId}:${client lowercase}:${index}` of revoked posts. */
  revoked = new Set<string>();
  logs: EvmLog[] = [];
  receipts = new Map<string, unknown>();
  sent: string[] = [];
  block = 67_900_000n;
  gasEstimate = 380_000n;
  baseFee = 1_000_000n;
  tip = 1_000n;
  calls: string[] = [];

  async request(method: string, params: readonly unknown[]): Promise<unknown> {
    this.calls.push(method);
    switch (method) {
      case 'eth_chainId':
        return `0x${this.chainId.toString(16)}`;
      case 'eth_blockNumber':
        return `0x${this.block.toString(16)}`;
      case 'eth_getBlockByNumber':
        return { baseFeePerGas: `0x${this.baseFee.toString(16)}`, timestamp: '0x0' };
      case 'eth_maxPriorityFeePerGas':
        return `0x${this.tip.toString(16)}`;
      case 'eth_estimateGas':
        return `0x${this.gasEstimate.toString(16)}`;
      case 'eth_getTransactionCount':
        return `0x${this.sent.length.toString(16)}`;
      case 'eth_getTransactionReceipt':
        return this.receipts.get(String(params[0])) ?? null;
      case 'eth_getLogs': {
        const f = params[0] as { topics: string[]; fromBlock: string; toBlock: string };
        return this.logs
          .filter((l) => l.blockNumber >= BigInt(f.fromBlock) && l.blockNumber <= BigInt(f.toBlock) && f.topics.every((t, i) => t === null || l.topics[i] === t))
          .map((l) => this.#rawLog(l));
      }
      case 'eth_call':
        return this.#call(params[0] as { to: string; data: string }, params[1] === 'latest' || params[1] === undefined ? this.block : BigInt(String(params[1])));
      case 'eth_sendRawTransaction':
        return this.#send(String(params[0]));
      default:
        throw new Error(`fake RPC: ${method} not supported`);
    }
  }

  #rawLog(l: EvmLog) {
    return { address: l.address, topics: l.topics, data: `0x${toHex(l.data)}`, blockNumber: `0x${l.blockNumber.toString(16)}`, blockHash: l.blockHash, transactionHash: l.transactionHash, logIndex: `0x${l.logIndex.toString(16)}` };
  }

  #call(tx: { to: string; data: string }, block: bigint): string {
    const data = fromHex(tx.data);
    const to = tx.to.toLowerCase();
    if (toHex(data.subarray(0, 4)) === toHex(keccak256(utf8('getL1FeeUpperBound(uint256)')).subarray(0, 4))) return word(20_000_000_000n, 'uint256');
    const call = decodeCall(data);
    if (call === null) throw new EvmRpcError('execution reverted', 3);
    switch (call.name) {
      case 'getVersion':
        return word(this.versions[to] ?? 'none', 'string');
      case 'ownerOf': {
        const owner = this.owners.get(call.args[0] as bigint);
        if (owner === undefined) throw new EvmRpcError('execution reverted: ERC721NonexistentToken', 3);
        return word(owner, 'address');
      }
      case 'tokenURI': {
        const uri = this.tokenUris.get(call.args[0] as bigint);
        if (uri === undefined) throw new EvmRpcError('execution reverted: ERC721NonexistentToken', 3);
        return word(uri, 'string');
      }
      case 'readFeedback': {
        const [agentId, client, index] = call.args as [bigint, string, bigint];
        const mine = this.logs.filter((l) => l.topics[1] === topicOf(agentId) && l.topics[2] === topicOf(client.toLowerCase()));
        const log = mine[Number(index) - 1];
        if (log === undefined || index === 0n) throw new EvmRpcError('execution reverted: index out of bounds', 3);
        const [, value, decimals, tag1, tag2] = decodeAbiData(log.data);
        return `0x${toHex(encodeAbi(['int128', 'uint8', 'string', 'string', 'bool'], [value, decimals, tag1, tag2, this.revoked.has(`${agentId}:${client.toLowerCase()}:${index}`)]))}`;
      }
      case 'getLastIndex': {
        const [agentId, client] = call.args as [bigint, string];
        return word(BigInt(this.logs.filter((l) => l.blockNumber <= block && l.topics[1] === topicOf(agentId) && l.topics[2] === topicOf(client.toLowerCase())).length), 'uint64');
      }
      default:
        throw new Error(`fake RPC: eth_call ${call.name} not supported`);
    }
  }

  /** Adds a NewFeedback log as the registry would emit it for `client`'s giveFeedback `calldata`. */
  addFeedback(client: string, calldata: Uint8Array, txHash: string): EvmLog {
    const call = decodeCall(calldata)!;
    const [agentId, value, decimals, tag1, tag2, endpoint, uri, hash] = call.args as [bigint, bigint, bigint, string, string, string, string, Uint8Array];
    const index = BigInt(this.logs.filter((l) => l.topics[1] === topicOf(agentId) && l.topics[2] === topicOf(client)).length + 1);
    const log: EvmLog = {
      address: REPUTATION_REGISTRY,
      topics: [topic0('NewFeedback'), topicOf(agentId), topicOf(client), `0x${toHex(keccak256(utf8(tag1)))}`],
      data: encodeAbi(['uint64', 'int128', 'uint8', 'string', 'string', 'string', 'string', 'bytes32'], [index, value, decimals, tag1, tag2, endpoint, uri, hash]),
      blockNumber: this.block,
      blockHash: `0x${'ab'.repeat(32)}`,
      transactionHash: txHash,
      logIndex: 0,
    };
    this.logs.push(log);
    return log;
  }

  #send(raw: string): string {
    this.sent.push(raw);
    return `0x${toHex(keccak256(fromHex(raw)))}`;
  }

  /** Confirms a sent raw transaction from `client` (adds its log and a success receipt). */
  confirm(raw: string, client: string): string {
    const tx = parseTransaction(raw as Hex);
    return this.confirmCalldata(fromHex(tx.data!), client, `0x${toHex(keccak256(fromHex(raw)))}`);
  }

  /** Mines a giveFeedback `calldata` from `client` as transaction `hash` (its log and a success receipt). */
  confirmCalldata(calldata: Uint8Array, client: string, hash: string): string {
    const log = this.addFeedback(client, calldata, hash);
    this.receipts.set(hash, {
      transactionHash: hash,
      status: '0x1',
      blockNumber: `0x${this.block.toString(16)}`,
      blockHash: log.blockHash,
      from: client,
      to: REPUTATION_REGISTRY,
      gasUsed: '0x5a000',
      logs: [this.#rawLog(log)],
    });
    return hash;
  }
}
