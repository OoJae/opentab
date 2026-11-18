/**
 * The real {@link TabDirectory}: tab_bureau `tabOf` and `sellerOf` read through gRPC
 * `InvokeInstance` (web-sdk 12), decoded strictly by the codec. Read-only; it never sends a
 * transaction. Terms are cached for `ttlMs` (a tab's lanes and cycle never change; the seller's
 * current key can, so a failed receipt check re-reads with `fresh`; `settled_total + limit` only
 * grows, so a cached bound is never too loose, and keyd re-reads it before refusing over it).
 */
import {
  BlockHash,
  type ConcordiumGRPCClient,
  ContractAddress as SdkContractAddress,
  Energy,
  isKnown,
  Parameter,
  ReceiveName,
  ReturnValue,
} from '@concordium/web-sdk';
import {
  BUREAU_CONTRACT_NAME,
  bytesEqual,
  type ContractAddress,
  decodeSellerOfResult,
  decodeTabOfResult,
  encodeSellerOfParams,
  encodeTabOfParams,
  KEY_TYPE_ED25519,
  toHex,
} from '@opentab/codec';
import { KeydError } from '../errors.js';
import type { TabDirectory, TabLookupOptions, TabTerms } from '../policy/tabs.js';

/** The part of the web-sdk gRPC client this adapter uses. */
export type BureauGrpcClient = Pick<ConcordiumGRPCClient, 'invokeContract' | 'getConsensusStatus'>;

export interface BureauTabDirectoryOptions {
  bureau: ContractAddress;
  /** Cache lifetime (default 5 min). */
  ttlMs?: number;
  /** Energy ceiling per view call (default 100 000 NRG). */
  energy?: bigint;
  now?: () => number;
  /** When set, the first read checks that the node's genesis block is this one (fail closed). */
  expectGenesis?: Uint8Array;
}

export class BureauTabDirectory implements TabDirectory {
  readonly #client: BureauGrpcClient;
  readonly #bureau: ContractAddress;
  readonly #ttlMs: number;
  readonly #energy: bigint;
  readonly #now: () => number;
  readonly #cache = new Map<bigint, { at: number; terms: TabTerms }>();
  readonly #expectGenesis: Uint8Array | undefined;
  #genesisChecked = false;

  constructor(client: BureauGrpcClient, opts: BureauTabDirectoryOptions) {
    this.#client = client;
    this.#bureau = opts.bureau;
    this.#ttlMs = opts.ttlMs ?? 300_000;
    this.#energy = opts.energy ?? 100_000n;
    this.#now = opts.now ?? Date.now;
    this.#expectGenesis = opts.expectGenesis;
  }

  async tabTerms(tabId: bigint, opts: TabLookupOptions = {}): Promise<TabTerms | null> {
    const hit = this.#cache.get(tabId);
    if (opts.fresh !== true && hit !== undefined && this.#now() - hit.at < this.#ttlMs) return hit.terms;
    const terms = await this.#read(tabId);
    if (terms === null) return null; // not cached: the tab may be opened any moment
    this.#cache.delete(tabId);
    this.#cache.set(tabId, { at: this.#now(), terms });
    if (this.#cache.size > 4096) {
      const oldest = this.#cache.keys().next().value;
      if (oldest !== undefined) this.#cache.delete(oldest);
    }
    return terms;
  }

  async #checkGenesis(): Promise<void> {
    if (this.#expectGenesis === undefined || this.#genesisChecked) return;
    const status = await this.#client.getConsensusStatus();
    const genesis = BlockHash.toHexString(status.genesisBlock);
    if (genesis !== toHex(this.#expectGenesis)) {
      throw new KeydError('wrong_network', `the gRPC node is on genesis ${genesis}, not ${toHex(this.#expectGenesis)}`);
    }
    this.#genesisChecked = true;
  }

  async #read(tabId: bigint): Promise<TabTerms | null> {
    await this.#checkGenesis();
    const tab = decodeTabOfResult(await this.#view('tabOf', encodeTabOfParams(tabId)));
    if (tab === null) return null;
    const sellerKeys = [tab.sellerKey];
    const seller = decodeSellerOfResult(await this.#view('sellerOf', encodeSellerOfParams(tab.sellerToken)));
    if (
      seller !== null &&
      bytesEqual(seller.owner, tab.sellerOwner) &&
      seller.sessionKey.keyType === KEY_TYPE_ED25519 &&
      seller.sessionKey.publicKey.length === 32 &&
      !bytesEqual(seller.sessionKey.publicKey, tab.sellerKey)
    ) {
      sellerKeys.push(seller.sessionKey.publicKey);
    }
    return { tabId, maxLanes: tab.maxLanes, openedAt: tab.openedAt, cycleMs: tab.cycleMs, sellerKeys, onChainLimit: tab.settledTotal + tab.limit };
  }

  async #view(entrypoint: string, parameter: Uint8Array): Promise<Uint8Array> {
    const method = `${BUREAU_CONTRACT_NAME}.${entrypoint}`;
    const res = await this.#client.invokeContract({
      contract: SdkContractAddress.create(this.#bureau.index, this.#bureau.subindex),
      method: ReceiveName.fromString(method),
      parameter: Parameter.fromHexString(toHex(parameter)),
      energy: Energy.create(this.#energy),
    });
    if (res.tag === 'failure') {
      const reason = isKnown(res.reason) ? res.reason.tag : 'unknown reason';
      throw new KeydError('unavailable', `${method} failed (${reason})`);
    }
    if (res.returnValue === undefined) throw new KeydError('unavailable', `${method} returned no value`);
    return Uint8Array.from(ReturnValue.toBuffer(res.returnValue));
  }
}
