/**
 * Decodes the watched contracts' logged events in a {@link RawTx} with the codec, strictly: by
 * default an event the codec cannot decode throws {@link EventDecodeError}, which halts following
 * instead of letting the index silently miss a state change. With `{ undecodable: 'collect' }` such
 * events are returned in `undecodable` instead, for the caller's policy (src/ingest/undecodable.ts:
 * fail closed on the pinned module, record and continue for history before it).
 *
 * `index` is the ordinal of the event among the events the same contract logged in the transaction
 * (interrupted and resumed segments included, in trace order), matching the hosted registry indexer's
 * `event_index` for CIS-8004.
 */
import {
  type BureauEvent,
  type Cis8004Event,
  type Cis8Event,
  decodeBureauEvent,
  decodeCis8004Event,
  decodeCis8Event,
  fromHex,
} from '@opentab/codec';
import { contractEq, type EventSource, type RawTx, sourceOf, type WatchedContracts } from '../chain/types.js';
import { messageOf } from '../log.js';

export type DecodedEvent =
  | { readonly source: 'bureau'; readonly index: number; readonly rawHex: string; readonly event: BureauEvent }
  | { readonly source: 'cis8'; readonly index: number; readonly rawHex: string; readonly event: Cis8Event }
  | { readonly source: 'cis8004'; readonly index: number; readonly rawHex: string; readonly event: Cis8004Event };

export interface BureauCall {
  /** Entrypoint name without the contract prefix, e.g. `settleTab`. */
  readonly entrypoint: string;
  readonly parameter: Uint8Array;
  readonly amount: bigint;
}

/** A logged event of a watched contract that the codec could not decode (`collect` mode). */
export interface UndecodedEvent {
  readonly source: EventSource;
  /** Its ordinal among the contract's events in the transaction (it keeps its place in the count). */
  readonly index: number;
  readonly rawHex: string;
  readonly error: string;
}

export interface DecodeOptions {
  /** `throw` (default): an undecodable event throws {@link EventDecodeError}; `collect`: it is returned in `undecodable`. */
  readonly undecodable?: 'throw' | 'collect';
}

export interface DecodedTx {
  readonly tx: RawTx;
  readonly events: readonly DecodedEvent[];
  /** Events that did not decode (always empty in `throw` mode). */
  readonly undecodable: readonly UndecodedEvent[];
  /** The top-level tab_bureau call, when the transaction made one. */
  readonly bureauCall: BureauCall | null;
  /** CCD the bureau forwarded to accounts in this transaction (settleTab). */
  readonly bureauTransfers: readonly { readonly to: string; readonly amount: bigint }[];
  /** Upgrades of watched contracts (the node's `Upgraded` trace elements), in trace order. */
  readonly upgrades: readonly { readonly source: EventSource; readonly from: string; readonly to: string }[];
  /** The watched contract this transaction created, with its module (null in older fixtures). */
  readonly initialized: { readonly source: EventSource; readonly moduleRef: string | null } | null;
  /** Watched contracts this transaction touched (also when it was rejected). */
  readonly touches: ReadonlySet<EventSource>;
}

export class EventDecodeError extends Error {
  override readonly name: string = 'EventDecodeError';
}

function decodeOne(source: EventSource, hex: string, index: number): DecodedEvent {
  const bytes = fromHex(hex);
  switch (source) {
    case 'bureau':
      return { source, index, rawHex: hex, event: decodeBureauEvent(bytes) };
    case 'cis8':
      return { source, index, rawHex: hex, event: decodeCis8Event(bytes) };
    case 'cis8004':
      return { source, index, rawHex: hex, event: decodeCis8004Event(bytes) };
  }
}

/** The text of an {@link EventDecodeError} for one event. */
export function undecodableMessage(txHash: string, u: Pick<UndecodedEvent, 'source' | 'index' | 'error'>): string {
  return `tx ${txHash}: undecodable ${u.source} event #${u.index}: ${u.error}`;
}

/**
 * Decodes one transaction. `include(source)` says whether events of that contract are recorded at
 * this height (the CIS-8004 cut-over after the hosted bootstrap); excluded contracts are ignored.
 */
export function decodeTx(tx: RawTx, watched: WatchedContracts, include: (source: EventSource) => boolean = () => true, opts: DecodeOptions = {}): DecodedTx {
  const collect = opts.undecodable === 'collect';
  const events: DecodedEvent[] = [];
  const undecodable: UndecodedEvent[] = [];
  const counters: Record<EventSource, number> = { bureau: 0, cis8: 0, cis8004: 0 };
  const touches = new Set<EventSource>();
  const upgrades: { source: EventSource; from: string; to: string }[] = [];
  const bureauTransfers: { to: string; amount: bigint }[] = [];
  let bureauCall: BureauCall | null = null;
  let initialized: DecodedTx['initialized'] = null;

  const take = (source: EventSource, logged: readonly string[]): void => {
    for (const hex of logged) {
      const index = counters[source];
      counters[source] += 1;
      try {
        events.push(decodeOne(source, hex, index));
      } catch (e) {
        const u: UndecodedEvent = { source, index, rawHex: hex, error: messageOf(e) };
        if (!collect) throw new EventDecodeError(undecodableMessage(tx.hash, u));
        undecodable.push(u);
      }
    }
  };
  const watchedSource = (c: { index: bigint; subindex: bigint }): EventSource | null => {
    const s = sourceOf(watched, c);
    return s !== null && include(s) ? s : null;
  };

  for (const t of tx.traces) {
    switch (t.tag) {
      case 'updated': {
        const s = watchedSource(t.contract);
        if (s === null) break;
        touches.add(s);
        take(s, t.events);
        if (s === 'bureau' && !t.instigator.startsWith('<')) {
          const dot = t.receiveName.indexOf('.');
          bureauCall = { entrypoint: t.receiveName.slice(dot + 1), parameter: fromHex(t.parameter), amount: t.amount };
        }
        break;
      }
      case 'interrupted': {
        const s = watchedSource(t.contract);
        if (s === null) break;
        touches.add(s);
        take(s, t.events);
        break;
      }
      case 'transferred':
        if (contractEq(t.from, watched.bureau) && include('bureau')) bureauTransfers.push({ to: t.to, amount: t.amount });
        break;
      case 'upgraded': {
        const s = watchedSource(t.contract);
        if (s !== null) {
          touches.add(s);
          upgrades.push({ source: s, from: t.from, to: t.to });
        }
        break;
      }
      case 'resumed':
        break;
    }
  }
  if (tx.init !== null) {
    const s = watchedSource(tx.init.contract);
    if (s !== null) {
      touches.add(s);
      take(s, tx.init.events);
      initialized = { source: s, moduleRef: tx.init.moduleRef };
    }
  }
  if (tx.rejected?.contract != null) {
    const s = watchedSource(tx.rejected.contract);
    if (s !== null) touches.add(s);
  }
  return { tx, events, undecodable, bureauCall, bureauTransfers, upgrades, initialized, touches };
}
