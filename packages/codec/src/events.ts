/**
 * `tab_bureau` events (spec §3.10) and error codes (spec §3.11).
 *
 * Event tags avoid CIS-2 (251-255), CIS-8004 (240-245) and CIS-8 (231-233). Events carry ids,
 * counters, flags and unkeyed hashes (`policy_hash`, `commitment`, `evidence_hash`) of the
 * logging transaction's own parameters, never owner addresses or amounts. Anyone can recompute
 * each hash from that public parameter, so the hashes hide nothing the transaction does not show.
 */
import { CodecError } from './bytes.js';
import { bool, decodeWith, encodeWith, type FieldCodec, hash, type StructFields, struct, u8, u32, u64 } from './codec.js';

export interface SellerRegisteredEvent {
  type: 'SellerRegistered';
  tokenId: bigint;
  policyHash: Uint8Array;
}
export interface LineOpenedEvent {
  type: 'LineOpened';
  lineId: bigint;
  /** H(terms_hash ‖ attestation hash). */
  commitment: Uint8Array;
}
export interface TabOpenedEvent {
  type: 'TabOpened';
  tabId: bigint;
  lineId: bigint;
  sellerToken: bigint;
}
export interface TabSettledEvent {
  type: 'TabSettled';
  tabId: bigint;
  cycle: number;
  onTime: boolean;
  acked: boolean;
}
export interface CapSteppedEvent {
  type: 'CapStepped';
  lineId: bigint;
  k: number;
}
export interface DefaultReportedEvent {
  type: 'DefaultReported';
  tabId: bigint;
  /** H(serialized vouchers). */
  evidenceHash: Uint8Array;
}
export interface DefaultCuredEvent {
  type: 'DefaultCured';
  tabId: bigint;
}
export interface TabClosedEvent {
  type: 'TabClosed';
  tabId: bigint;
}
export interface LineClosedEvent {
  type: 'LineClosed';
  lineId: bigint;
}
export interface FlagClearedEvent {
  type: 'FlagCleared';
  evidenceHash: Uint8Array;
}
export interface ParamsChangedEvent {
  type: 'ParamsChanged';
  what: number;
}

export type BureauEvent =
  | SellerRegisteredEvent
  | LineOpenedEvent
  | TabOpenedEvent
  | TabSettledEvent
  | CapSteppedEvent
  | DefaultReportedEvent
  | DefaultCuredEvent
  | TabClosedEvent
  | LineClosedEvent
  | FlagClearedEvent
  | ParamsChangedEvent;

export type BureauEventType = BureauEvent['type'];

type Payload<E extends BureauEvent> = Omit<E, 'type'>;

interface EventDef<E extends BureauEvent> {
  tag: number;
  type: E['type'];
  body: FieldCodec<Payload<E>>;
}

function def<E extends BureauEvent>(tag: number, type: E['type'], fields: StructFields<Payload<E>>): EventDef<E> {
  return { tag, type, body: struct<Payload<E>>(type, fields) };
}

const EVENT_DEFS = [
  def<SellerRegisteredEvent>(1, 'SellerRegistered', [
    ['tokenId', u64],
    ['policyHash', hash],
  ]),
  def<LineOpenedEvent>(2, 'LineOpened', [
    ['lineId', u64],
    ['commitment', hash],
  ]),
  def<TabOpenedEvent>(3, 'TabOpened', [
    ['tabId', u64],
    ['lineId', u64],
    ['sellerToken', u64],
  ]),
  def<TabSettledEvent>(4, 'TabSettled', [
    ['tabId', u64],
    ['cycle', u32],
    ['onTime', bool],
    ['acked', bool],
  ]),
  def<CapSteppedEvent>(5, 'CapStepped', [
    ['lineId', u64],
    ['k', u8],
  ]),
  def<DefaultReportedEvent>(6, 'DefaultReported', [
    ['tabId', u64],
    ['evidenceHash', hash],
  ]),
  def<DefaultCuredEvent>(7, 'DefaultCured', [['tabId', u64]]),
  def<TabClosedEvent>(8, 'TabClosed', [['tabId', u64]]),
  def<LineClosedEvent>(9, 'LineClosed', [['lineId', u64]]),
  def<FlagClearedEvent>(10, 'FlagCleared', [['evidenceHash', hash]]),
  def<ParamsChangedEvent>(11, 'ParamsChanged', [['what', u8]]),
] as const;

/** `ParamsChanged.what` values: the admin entrypoint that changed the configuration (spec §3.10). */
export const PARAMS_CHANGED_WHAT = Object.freeze({
  setParams: 1,
  setAllowLists: 2,
  repinRegistry: 3,
  upgrade: 4,
  /** The admin proposed by setParams accepted the role. */
  acceptAdmin: 5,
} as const);

/** Event tag by event type. */
export const BUREAU_EVENT_TAGS: Readonly<Record<BureauEventType, number>> = Object.freeze(
  Object.fromEntries(EVENT_DEFS.map((d) => [d.type, d.tag])) as Record<BureauEventType, number>,
);

const BY_TAG = new Map<number, EventDef<BureauEvent>>(EVENT_DEFS.map((d) => [d.tag, d as unknown as EventDef<BureauEvent>]));
const BY_TYPE = new Map<string, EventDef<BureauEvent>>(EVENT_DEFS.map((d) => [d.type, d as unknown as EventDef<BureauEvent>]));

/**
 * The contract's `Event` enum (`#[concordium(repr(u8))]`): the tag byte, then the fields of
 * that event in order. `desc` lists every variant with its field layout.
 */
export const bureauEvent: FieldCodec<BureauEvent> = {
  desc: {
    kind: 'enum',
    name: 'Event',
    variants: EVENT_DEFS.map((d) => ({ tag: d.tag, name: d.type, payload: d.body })),
  },
  size: null,
  write: (w, event, what) => {
    const d = event === null || typeof event !== 'object' ? undefined : BY_TYPE.get(event.type);
    if (!d) throw new CodecError(`${what}: unknown event type ${String((event as { type?: unknown } | null)?.type)}`);
    w.u8(d.tag);
    const { type: _type, ...payload } = event;
    d.body.write(w, payload, event.type);
  },
  read: (r, what) => {
    const tag = r.u8(`${what} tag`);
    const d = BY_TAG.get(tag);
    if (!d) throw new CodecError(`unknown tab_bureau event tag ${tag}`);
    return { type: d.type, ...d.body.read(r, d.type) } as BureauEvent;
  },
};

export function encodeBureauEvent(event: BureauEvent): Uint8Array {
  return encodeWith(bureauEvent, event, 'Event');
}

/** Decodes one logged event strictly. Unknown tags and trailing bytes throw. */
export function decodeBureauEvent(bytes: Uint8Array): BureauEvent {
  return decodeWith(bureauEvent, bytes, 'Event');
}

// ---------------------------------------------------------------------------
// §3.11 errors (-7300 to -7399)

export const BUREAU_ERRORS = Object.freeze({
  [-7300]: 'ParseParams',
  [-7301]: 'Unauthorized',
  [-7302]: 'WrongDomain',
  [-7303]: 'Expired',
  [-7304]: 'Replay',
  [-7305]: 'RegistryChanged',
  [-7306]: 'RegistryParse',
  [-7307]: 'AgentNotActive',
  [-7308]: 'NotAgentOwner',
  [-7309]: 'NoAgentWallet',
  [-7310]: 'KeyNotBound',
  [-7311]: 'BadSignature',
  [-7312]: 'UnknownAttestor',
  [-7313]: 'PolicyIdp',
  [-7314]: 'PolicyValidity',
  [-7315]: 'PolicyAge',
  [-7316]: 'Flagged',
  [-7317]: 'UnknownSeller',
  [-7318]: 'SellerPolicy',
  [-7319]: 'DailyBudget',
  [-7320]: 'OverLimit',
  [-7321]: 'CycleOutOfRange',
  [-7322]: 'LaneOutOfRange',
  [-7323]: 'LaneRegressed',
  [-7324]: 'TotalMismatch',
  [-7325]: 'AmountMismatch',
  [-7326]: 'TooEarly',
  [-7327]: 'NoDebt',
  [-7328]: 'TabNotActive',
  [-7329]: 'LineNotActive',
  [-7330]: 'NonZeroAmount',
  [-7331]: 'TransferFailed',
  [-7332]: 'SameOwner',
  [-7333]: 'NotFound',
  [-7334]: 'Overflow',
  [-7335]: 'WalletChanged',
} as const);

export type BureauErrorName = (typeof BUREAU_ERRORS)[keyof typeof BUREAU_ERRORS];

/** The error name for a reject code, or null when it is not a tab_bureau code. */
export function bureauErrorName(code: number): BureauErrorName | null {
  return (BUREAU_ERRORS as Record<number, BureauErrorName | undefined>)[code] ?? null;
}

/** The reject code for an error name. */
export function bureauErrorCode(name: BureauErrorName): number {
  for (const [code, n] of Object.entries(BUREAU_ERRORS)) if (n === name) return Number(code);
  throw new CodecError(`unknown tab_bureau error ${name}`);
}
