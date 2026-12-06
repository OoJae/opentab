/**
 * Ports: the narrow interfaces through which the SDK reaches the chain and the facilitator. Real
 * adapters live in bureau.ts (gRPC views), watcher.ts (finalized-block events) and relay.ts
 * (facilitator POST /relay); tests use in-memory fakes.
 */
import type {
  BureauEvent,
  Cis8004Event,
  Cis8Event,
  LineView,
  SellerView,
  SpendDecision,
  TabView,
} from '@opentab/codec';

/** Read-only `tab_bureau` views (spec §3.9). Implementations throw when the chain cannot be read. */
export interface BureauPort {
  tabOf(tabId: bigint): Promise<TabView | null>;
  lineOf(lineId: bigint): Promise<LineView | null>;
  sellerOf(tokenId: bigint): Promise<SellerView | null>;
  /** `check_spend(tab_id, amount_after)`: amount_after is the tab's cumulative charged total after the call. */
  checkSpend(tabId: bigint, amountAfter: bigint): Promise<SpendDecision>;
}

/** One decoded event from a finalized block, or a signal to drop every cached decision. */
export type ChainEvent =
  | { readonly source: 'bureau'; readonly event: BureauEvent }
  | { readonly source: 'cis8'; readonly event: Cis8Event }
  | { readonly source: 'cis8004'; readonly event: Cis8004Event }
  /** The stream (re)started, or an event of a watched contract could not be decoded. */
  | { readonly source: 'resync'; readonly reason: string };

export type ChainEventHandler = (event: ChainEvent) => void;

/** How a {@link ChainEventSource} is doing, for metrics (read at any time). */
export interface ChainEventSourceStats {
  /** Streams started: the first, and one per reconnect. */
  readonly streams: number;
  /** Streams that failed with an error (each is followed by a reconnect). */
  readonly errors: number;
  /** Finalized blocks whose events were delivered. */
  readonly blocks: number;
  /** Height of the last such block, or null before the first. */
  readonly lastBlockHeight: bigint | null;
  /** When the last such block was delivered (local clock, ms), or null before the first. */
  readonly lastBlockAtMs: number | null;
}

/** A stream of finalized-block events of the bureau and both registries. */
export interface ChainEventSource {
  /** Starts delivering events to `handler`; returns a function that stops it. */
  subscribe(handler: ChainEventHandler): () => void;
  /** The stream's counters, when the source keeps them (FinalizedBlockWatcher does). */
  readonly stats?: ChainEventSourceStats;
}

/** Entry points the facilitator's relay account R may send (facilitator POST /relay). */
export type RelayEntrypoint = 'reportDefault' | 'pruneExpired';

export interface RelayResult {
  readonly txHash: string;
  readonly blockHash: string;
}

/** The facilitator relay: sends a `tab_bureau` update from relay account R and waits for finalization. */
export interface RelayPort {
  relay(entrypoint: RelayEntrypoint, parameter: Uint8Array): Promise<RelayResult>;
}
