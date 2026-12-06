/**
 * The real {@link TabDirectory}: tab_bureau `tabOf` and `sellerOf` read through gRPC
 * `InvokeInstance` (web-sdk 12), decoded strictly by the codec. Read-only; it never sends a
 * transaction. Terms are cached for `ttlMs` (a tab's lanes and cycle never change; the seller's
 * current key can, so a failed receipt check re-reads with `fresh`; `settled_total + limit` only
 * grows, so a cached bound is never too loose, and keyd re-reads it before refusing over it).
 *
 * Under load and on a slow node:
 * - one read per tab is in flight at a time: concurrent lookups of a tab (16 lanes opening it at
 *   once) share it, and a failed read fails all of them; nothing of a failed read is cached;
 * - a `fresh` lookup skips the cache and never shares a read that was started without `fresh`. It
 *   may join a `fresh` read already in flight, which can have begun before this lookup did (so its
 *   answer can come from a node read started before this caller found its cached terms wanting);
 *   otherwise it starts a new read. A read that began earlier never overwrites the cached terms of
 *   a later one;
 * - each node call is retried on transient errors ({@link ReadRetry}: bounded attempts, backoff
 *   with jitter, a time budget per lookup, a shared pause after HTTP 429);
 * - the genesis check (once per process) runs beside the first `tabOf` and is shared too; terms are
 *   only returned once it passed.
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
import { ReadRetry, type ReadRetryOptions } from './retry.js';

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
  /**
   * Retries of transient node errors: a {@link ReadRetry} (shared with other readers) or its
   * options (default: 4 attempts per call, 250 ms to 4 s backoff with jitter, 30 s per lookup).
   */
  retry?: ReadRetry | ReadRetryOptions;
}

interface InFlight {
  /** Order in which reads started. */
  read: number;
  fresh: boolean;
  promise: Promise<TabTerms | null>;
}

export class BureauTabDirectory implements TabDirectory {
  readonly #client: BureauGrpcClient;
  readonly #bureau: ContractAddress;
  readonly #ttlMs: number;
  readonly #energy: bigint;
  readonly #now: () => number;
  readonly #cache = new Map<bigint, { at: number; read: number; terms: TabTerms }>();
  readonly #inflight = new Map<bigint, InFlight>();
  readonly #expectGenesis: Uint8Array | undefined;
  readonly #retry: ReadRetry;
  #reads = 0;
  #genesisChecked = false;
  #genesisCheck: Promise<void> | null = null;

  constructor(client: BureauGrpcClient, opts: BureauTabDirectoryOptions) {
    this.#client = client;
    this.#bureau = opts.bureau;
    this.#ttlMs = opts.ttlMs ?? 300_000;
    this.#energy = opts.energy ?? 100_000n;
    this.#now = opts.now ?? Date.now;
    this.#expectGenesis = opts.expectGenesis;
    this.#retry = opts.retry instanceof ReadRetry ? opts.retry : new ReadRetry({ now: this.#now, ...opts.retry });
  }

  async tabTerms(tabId: bigint, opts: TabLookupOptions = {}): Promise<TabTerms | null> {
    const fresh = opts.fresh === true;
    const hit = this.#cache.get(tabId);
    if (!fresh && hit !== undefined && this.#now() - hit.at < this.#ttlMs) return hit.terms;
    const running = this.#inflight.get(tabId);
    if (running !== undefined && (running.fresh || !fresh)) return running.promise;
    return this.#start(tabId, fresh);
  }

  /** Starts the read of a tab that concurrent lookups share until it settles. */
  #start(tabId: bigint, fresh: boolean): Promise<TabTerms | null> {
    const read = ++this.#reads;
    const promise = this.#read(tabId)
      .then((terms) => {
        if (terms !== null) this.#store(tabId, read, terms); // a missing tab is not cached: it may be opened any moment
        return terms;
      })
      .finally(() => {
        if (this.#inflight.get(tabId)?.read === read) this.#inflight.delete(tabId);
      });
    this.#inflight.set(tabId, { read, fresh, promise });
    return promise;
  }

  #store(tabId: bigint, read: number, terms: TabTerms): void {
    const cached = this.#cache.get(tabId);
    if (cached !== undefined && cached.read > read) return; // a later read already answered
    this.#cache.delete(tabId);
    this.#cache.set(tabId, { at: this.#now(), read, terms });
    if (this.#cache.size > 4096) {
      const oldest = this.#cache.keys().next().value;
      if (oldest !== undefined) this.#cache.delete(oldest);
    }
  }

  /** The once-per-process genesis check, shared by concurrent reads; retried on transient errors. */
  #checkGenesis(deadline: number): Promise<void> {
    const expected = this.#expectGenesis;
    if (expected === undefined || this.#genesisChecked) return Promise.resolve();
    this.#genesisCheck ??= this.#retry
      .run(() => this.#client.getConsensusStatus(), deadline)
      .then((status) => {
        const genesis = BlockHash.toHexString(status.genesisBlock);
        if (genesis !== toHex(expected)) {
          throw new KeydError('wrong_network', `the gRPC node is on genesis ${genesis}, not ${toHex(expected)}`);
        }
        this.#genesisChecked = true;
      })
      .finally(() => {
        this.#genesisCheck = null;
      });
    return this.#genesisCheck;
  }

  async #read(tabId: bigint): Promise<TabTerms | null> {
    const deadline = this.#retry.deadline();
    // The genesis check runs beside tabOf; no terms are returned unless it passed.
    const [, tabBytes] = await Promise.all([this.#checkGenesis(deadline), this.#view('tabOf', encodeTabOfParams(tabId), deadline)]);
    const tab = decodeTabOfResult(tabBytes);
    if (tab === null) return null;
    const sellerKeys = [tab.sellerKey];
    const seller = decodeSellerOfResult(await this.#view('sellerOf', encodeSellerOfParams(tab.sellerToken), deadline));
    if (
      seller !== null &&
      bytesEqual(seller.owner, tab.sellerOwner) &&
      seller.sessionKey.keyType === KEY_TYPE_ED25519 &&
      seller.sessionKey.publicKey.length === 32 &&
      !bytesEqual(seller.sessionKey.publicKey, tab.sellerKey)
    ) {
      sellerKeys.push(seller.sessionKey.publicKey);
    }
    return {
      tabId,
      maxLanes: tab.maxLanes,
      openedAt: tab.openedAt,
      cycleMs: tab.cycleMs,
      sellerKeys,
      onChainLimit: tab.settledTotal + tab.limit,
      closed: tab.status === 'Closed',
      lineId: tab.lineId,
      settledTotal: tab.settledTotal,
    };
  }

  async #view(entrypoint: string, parameter: Uint8Array, deadline: number): Promise<Uint8Array> {
    const method = `${BUREAU_CONTRACT_NAME}.${entrypoint}`;
    const res = await this.#retry.run(
      () =>
        this.#client.invokeContract({
          contract: SdkContractAddress.create(this.#bureau.index, this.#bureau.subindex),
          method: ReceiveName.fromString(method),
          parameter: Parameter.fromHexString(toHex(parameter)),
          energy: Energy.create(this.#energy),
        }),
      deadline,
    );
    if (res.tag === 'failure') {
      const reason = isKnown(res.reason) ? res.reason.tag : 'unknown reason';
      throw new KeydError('unavailable', `${method} failed (${reason})`);
    }
    if (res.returnValue === undefined) throw new KeydError('unavailable', `${method} returned no value`);
    return Uint8Array.from(ReturnValue.toBuffer(res.returnValue));
  }
}
