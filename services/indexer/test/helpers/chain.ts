/**
 * A fake ChainPort: blocks by height, a fake tab_bureau / CIS-8 state answering views per height
 * (codec-encoded, like the contract), and failure injection.
 */
import {
  accountAddressFromBase58,
  BUREAU_CONTRACT_NAME,
  CIS8_CONTRACT_NAME,
  contractAddress,
  decodeCapOfParams,
  decodeExternalKeyId,
  decodeIdParams,
  decodeStandingKey,
  encodeCapOfResult,
  encodeLineOfResult,
  encodeOwnerOfKeyResult,
  encodeSellerOfResult,
  encodeStanding,
  encodeTabOfResult,
  encodeWith,
  externalKeyIdEqual,
  type LineView,
  type Registration,
  type SellerView,
  sha256,
  type Standing,
  TESTNET_CIS8,
  TESTNET_CIS8004,
  testnetGenesis,
  type TabView,
  toHex,
  utf8,
} from '@opentab/codec';
import { cis8ViewResult } from '../../src/bureau/reader.js';
import { formatStandingKey } from '../../src/bureau/views.js';
import { type BlockInfo, type ChainPort, type ChainRates, type ContractRef, contractEq, InvokeRejectedError, type RawTx, type WatchedContracts } from '../../src/chain/types.js';

export const BUREAU: ContractRef = contractAddress(13064n, 0n);
export const WATCHED: WatchedContracts = { bureau: BUREAU, cis8: TESTNET_CIS8, cis8004: TESTNET_CIS8004 };
/** 1 EUR = 2 CCD: 2 000 000 microCCD per EUR. */
export const RATES: ChainRates = { microCcdPerEuro: { numerator: 2_000_000n, denominator: 1n } };

/** Heights of the hashes {@link blockHash} has made, for fake `getAncestors` streams. */
const HEIGHTS = new Map<string, bigint>();
export const blockHash = (height: bigint): string => {
  const hash = toHex(sha256(utf8(`block ${height}`)));
  HEIGHTS.set(hash, height);
  return hash;
};

/** A fake node's `getAncestors(n, hash)`: the block and its ancestors, newest first, as hex. */
export function fakeAncestors(n: bigint, from: string): string[] {
  const top = HEIGHTS.get(from);
  if (top === undefined) throw Object.assign(new Error(`unknown block ${from}`), { code: 'NOT_FOUND' });
  const out: string[] = [];
  for (let h = top; h > top - n && h >= 0n; h--) out.push(blockHash(h));
  return out;
}
export const txHash = (label: string): string => toHex(sha256(utf8(`tx ${label}`)));

/** tab_bureau state at one height; absent entries are None / zero. */
export interface BureauState {
  readonly sellers: ReadonlyMap<bigint, SellerView>;
  readonly lines: ReadonlyMap<bigint, LineView>;
  readonly tabs: ReadonlyMap<bigint, TabView>;
  /** By standing-key text. */
  readonly standing: ReadonlyMap<string, Standing>;
  /** By `${keyText}/${tier}`. */
  readonly caps: ReadonlyMap<string, bigint>;
}

export const EMPTY_STATE: BureauState = { sellers: new Map(), lines: new Map(), tabs: new Map(), standing: new Map(), caps: new Map() };
const ZERO_STANDING: Standing = { k: 0, openLimits: 0n, openDefaults: 0, flagUntil: 0n, defaultsTotal: 0, onTimeCycles: 0 };

export interface FakeBlock {
  readonly height: bigint;
  readonly hash: string;
  readonly at: number;
  readonly txs: RawTx[];
}

export class FakeChain implements ChainPort {
  readonly blocks = new Map<bigint, FakeBlock>();
  readonly bureauStates = new Map<bigint, BureauState>();
  /** CIS-8 registrations visible from a height on (registration height → registration). */
  readonly cis8: { readonly from: bigint; readonly reg: Registration }[] = [];
  /** Heights from which a contract exists. */
  readonly instances: { readonly contract: ContractRef; readonly from: bigint }[] = [];
  /** The module a contract runs from a height on (the latest entry at or below a height applies). */
  readonly modules: { readonly contract: ContractRef; readonly from: bigint; readonly moduleRef: string }[] = [];
  tip = 0n;
  rateTable: ChainRates = RATES;
  readonly calls: string[] = [];
  /** `method` or `method:arg` → failures left (each throws `error`). */
  readonly failures = new Map<string, { left: number; error: () => Error }>();
  readonly #hashes = new Map<string, bigint>();

  addBlock(height: bigint, txs: RawTx[] = [], at?: number): FakeBlock {
    const b = { height, hash: blockHash(height), at: at ?? this.timeOf(height), txs };
    this.blocks.set(height, b);
    this.#hashes.set(b.hash, height);
    if (height > this.tip) this.tip = height;
    return b;
  }

  /** Slot time of a height without an explicit block (overridable for locator tests). */
  timeOf = (height: bigint): number => 1_700_000_000_000 + Number(height) * 2_000;

  /** Bureau state from `height` on. */
  setBureau(height: bigint, s: BureauState): void {
    this.bureauStates.set(height, s);
  }

  fail(key: string, times = 1, error: () => Error = () => Object.assign(new Error('Received HTTP status code 429'), { code: 'UNAVAILABLE' })): void {
    this.failures.set(key, { left: times, error });
  }

  #maybeFail(...keys: string[]): void {
    for (const k of keys) {
      const f = this.failures.get(k);
      if (f !== undefined && f.left > 0) {
        f.left -= 1;
        throw f.error();
      }
    }
  }

  #heightOf(hash: string): bigint {
    const h = this.#hashes.get(hash);
    if (h === undefined) throw Object.assign(new Error(`unknown block ${hash}`), { code: 'NOT_FOUND' });
    return h;
  }

  #bureauAt(height: bigint): BureauState {
    let best: bigint | null = null;
    for (const h of this.bureauStates.keys()) if (h <= height && (best === null || h > best)) best = h;
    return best === null ? EMPTY_STATE : (this.bureauStates.get(best) as BureauState);
  }

  async lastFinalizedHeight(): Promise<bigint> {
    this.calls.push('lastFinalizedHeight');
    this.#maybeFail('lastFinalizedHeight');
    return this.tip;
  }

  async blockAt(height: bigint): Promise<string> {
    this.calls.push(`blockAt:${height}`);
    this.#maybeFail('blockAt', `blockAt:${height}`);
    if (height > this.tip) throw new Error(`height ${height} is not finalized`);
    const hash = this.blocks.get(height)?.hash ?? blockHash(height);
    this.#hashes.set(hash, height);
    return hash;
  }

  async blockHashes(from: bigint, to: bigint): Promise<string[]> {
    this.calls.push(`blockHashes:${from}-${to}`);
    this.#maybeFail('blockHashes');
    if (to > this.tip) throw new Error(`height ${to} is not finalized`);
    const out: string[] = [];
    for (let h = from; h <= to; h++) {
      const hash = this.blocks.get(h)?.hash ?? blockHash(h);
      this.#hashes.set(hash, h);
      out.push(hash);
    }
    return out;
  }

  async blockInfo(hash: string): Promise<BlockInfo> {
    this.#maybeFail('blockInfo');
    const h = this.#heightOf(hash);
    const b = this.blocks.get(h);
    return { hash, height: h, at: b?.at ?? this.timeOf(h) };
  }

  async blockItems(hash: string): Promise<RawTx[]> {
    const h = this.#heightOf(hash);
    this.calls.push(`blockItems:${h}`);
    this.#maybeFail('blockItems', `blockItems:${h}`);
    return this.blocks.get(h)?.txs ?? [];
  }

  async rates(_blockHash: string): Promise<ChainRates> {
    this.#maybeFail('rates');
    return this.rateTable;
  }

  async invoke(contract: ContractRef, method: string, parameter: Uint8Array, blockHash: string): Promise<Uint8Array> {
    this.calls.push(`invoke:${method}`);
    this.#maybeFail('invoke', `invoke:${method}`);
    const h = this.#heightOf(blockHash);
    if (contractEq(contract, BUREAU)) return this.#bureauView(method, parameter, h);
    if (contractEq(contract, TESTNET_CIS8)) return this.#cis8View(method, parameter, h);
    throw new InvokeRejectedError(method, null, 'InvalidContractAddress');
  }

  #bureauView(method: string, p: Uint8Array, h: bigint): Uint8Array {
    const s = this.#bureauAt(h);
    switch (method) {
      case `${BUREAU_CONTRACT_NAME}.sellerOf`:
        return encodeSellerOfResult(s.sellers.get(decodeIdParams(p)) ?? null);
      case `${BUREAU_CONTRACT_NAME}.lineOf`:
        return encodeLineOfResult(s.lines.get(decodeIdParams(p)) ?? null);
      case `${BUREAU_CONTRACT_NAME}.tabOf`:
        return encodeTabOfResult(s.tabs.get(decodeIdParams(p)) ?? null);
      case `${BUREAU_CONTRACT_NAME}.standingOf`:
        return encodeStanding(s.standing.get(formatStandingKey(decodeStandingKey(p))) ?? ZERO_STANDING);
      case `${BUREAU_CONTRACT_NAME}.capOf`: {
        const c = decodeCapOfParams(p);
        return encodeCapOfResult(s.caps.get(`${formatStandingKey(c.key)}/${c.tier}`) ?? 0n);
      }
      default:
        throw new InvokeRejectedError(method, -7300, 'RejectedReceive');
    }
  }

  #cis8View(method: string, p: Uint8Array, h: bigint): Uint8Array {
    const visible = this.cis8.filter((r) => r.from <= h);
    if (method === `${CIS8_CONTRACT_NAME}.view`) {
      return encodeWith(cis8ViewResult, { registrations: visible.map((r) => r.reg), genesis: testnetGenesis(), admin: null });
    }
    if (method === `${CIS8_CONTRACT_NAME}.ownerOfKey`) {
      const key = decodeExternalKeyId(p);
      return encodeOwnerOfKeyResult(visible.find((r) => externalKeyIdEqual(r.reg.externalKey, key))?.reg ?? null);
    }
    throw new InvokeRejectedError(method, -1, 'RejectedReceive');
  }

  async finalizedTxBlock(hash: string): Promise<string | null> {
    this.#maybeFail('finalizedTxBlock');
    for (const b of this.blocks.values()) if (b.txs.some((t) => t.hash === hash)) return b.hash;
    return null;
  }

  async instanceExists(contract: ContractRef, blockHash: string): Promise<boolean> {
    const h = this.#heightOf(blockHash);
    return this.instances.some((i) => contractEq(i.contract, contract) && h >= i.from);
  }

  async instanceModule(contract: ContractRef, blockHash: string): Promise<string | null> {
    this.calls.push('instanceModule');
    this.#maybeFail('instanceModule');
    const h = this.#heightOf(blockHash);
    let best: { from: bigint; moduleRef: string } | null = null;
    for (const m of this.modules) if (contractEq(m.contract, contract) && m.from <= h && (best === null || m.from >= best.from)) best = m;
    return best?.moduleRef ?? null;
  }
}

export const account = (base58: string): Uint8Array => accountAddressFromBase58(base58);
