/**
 * The persisted voucher-policy state: per (buyer key, tab, lane) high-water marks, closed cycles
 * and per-cycle spend, plus the generation counter used for restore detection.
 */
import { type ContractAddress, fromHex, toHex, zeroHash } from '@opentab/codec';
import { z } from 'zod';
import { KeydError } from '../errors.js';

/** Voucher `seq` is signed; keyd has not seen its receipt. Its charge is in [acked, acked + maxPrice]. */
export interface PendingHead {
  kind: 'pending';
  seq: bigint;
  /** The voucher's acked_cumulative: the receipted lane total before `seq`. */
  acked: bigint;
  maxPrice: bigint;
  /** H(receipt seq-1), as the voucher stated it. */
  prevReceiptHash: Uint8Array;
  /** commitment_id of the voucher. */
  commitment: Uint8Array;
}

/** The receipt for `seq` is known (from a resync or a close); the next voucher chains from it. */
export interface ReceiptedHead {
  kind: 'receipted';
  seq: bigint;
  cumulative: bigint;
  receiptHash: Uint8Array;
}

export type LaneHead = PendingHead | ReceiptedHead;

/**
 * The receipt that ends a lane's earlier cycle segment: the receipt of the last voucher keyd signed
 * on the lane in a cycle before `before` (a cycle is taken from the voucher's issued_at). It is the
 * lane's last receipt of every cycle from `cycle` up to `before - 1`, which is what a close naming
 * such a cycle must state for the lane (spec §2.6). keyd learns it exactly from the first voucher
 * of cycle `before`, which carries its cumulative and hash.
 */
export interface CycleTail {
  /** Cycle of the voucher this receipt answers; null when keyd cannot date it (a resynced head). */
  cycle: number | null;
  /** Cycle of the voucher signed after it. */
  before: number;
  seq: bigint;
  cumulative: bigint;
  receiptHash: Uint8Array;
}

/**
 * A voucher keyd signed at the lane's open position and then replaced: a seq-1 voucher signed
 * again before the lane's first receipt, or a voucher rewound with resyncLane. The seller holds at
 * most one voucher per position, so at most one of them (or the pending one) is ever receipted;
 * keyd still accepts that receipt, within the replaced voucher's own max_price.
 */
export interface SupersededVoucher {
  seq: bigint;
  acked: bigint;
  maxPrice: bigint;
  commitment: Uint8Array;
  /** Cycle of the voucher's issued_at, or null if unknown. */
  cycle: number | null;
}

/** Most replaced vouchers remembered per lane position (the oldest are kept). */
export const MAX_SUPERSEDED = 16;

export interface LaneState {
  head: LaneHead;
  /** False after a restore until resyncLane verifies a seller receipt. */
  synced: boolean;
  /** The lane values the last signed close stated. */
  closed: { seq: bigint; cumulative: bigint } | null;
  /** Cycle of the voucher the head belongs to (the last voucher signed); null when unknown. */
  cycle: number | null;
  /** The last receipt of the lane's previous cycle segment, or null. */
  boundary: CycleTail | null;
  /** Replaced vouchers at the lane's open position. */
  superseded: readonly SupersededVoucher[];
}

export interface TabState {
  /** Highest cycle a signed close named; vouchers in it or earlier are refused. */
  closedCycle: number | null;
  /** Σ max_price of vouchers signed in `cycle`, for the optional cycle budget. */
  spend: { cycle: number; amount: bigint } | null;
  lanes: ReadonlyMap<number, LaneState>;
}

export interface PolicyState {
  /** Random id fixed when the state was created (or re-anchored after a restore). */
  generation: string;
  /** Incremented on every commit; mirrored in the generation marker. */
  counter: number;
  /** When a restore was detected (ms), or null. Lanes with no record of tabs opened before it are unsynced. */
  restoredAt: number | null;
  tabs: ReadonlyMap<string, TabState>;
}

/** A lane keyd has never signed on: the next voucher is seq 1 with acked 0 and a zero prev hash. */
export const FRESH_HEAD: ReceiptedHead = Object.freeze({
  kind: 'receipted',
  seq: 0n,
  cumulative: 0n,
  receiptHash: zeroHash(),
});

/** Most the lane can be charged so far: the worst case for a pending voucher. */
export function laneExposure(head: LaneHead): bigint {
  return head.kind === 'pending' ? head.acked + head.maxPrice : head.cumulative;
}

/** The largest max_price of the replaced vouchers at position `seq` (0 when there are none). */
export function supersededMax(lane: Pick<LaneState, 'superseded'> | undefined, seq: bigint): bigint {
  let max = 0n;
  for (const s of lane?.superseded ?? []) if (s.seq === seq && s.maxPrice > max) max = s.maxPrice;
  return max;
}

/**
 * Most the lane can be charged so far, counting replaced vouchers at its open position (one of
 * them may still be receipted instead of the pending voucher).
 */
export function laneWorstCase(lane: LaneState): bigint {
  const h = lane.head;
  if (h.kind === 'pending') {
    const other = supersededMax(lane, h.seq);
    return h.acked + (other > h.maxPrice ? other : h.maxPrice);
  }
  return h.cumulative + supersededMax(lane, h.seq + 1n);
}

/** State key of a (buyer key, bureau, tab). */
export function tabKey(publicKey: Uint8Array, bureau: ContractAddress, tabId: bigint): string {
  return `${toHex(publicKey)}@${bureau.index}.${bureau.subindex}#${tabId}`;
}

export function emptyState(generation: string): PolicyState {
  return { generation, counter: 0, restoredAt: null, tabs: new Map() };
}

// ---------------------------------------------------------------------------
// JSON form (bigints as decimal strings, bytes as hex)

export const STATE_FORMAT = 'opentab-keyd-state/v1';

const dec = z
  .string()
  .regex(/^(0|[1-9][0-9]{0,19})$/)
  .transform((s) => BigInt(s));
const hex32 = z
  .string()
  .regex(/^[0-9a-f]{64}$/)
  .transform((s) => fromHex(s, 32));
const cycle = z.number().int().min(0).max(0xffff_ffff);

const headSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('pending'),
    seq: dec,
    acked: dec,
    maxPrice: dec,
    prevReceiptHash: hex32,
    commitment: hex32,
  }),
  z.strictObject({ kind: z.literal('receipted'), seq: dec, cumulative: dec, receiptHash: hex32 }),
]);

const tailSchema = z.strictObject({
  cycle: cycle.nullable(),
  before: cycle,
  seq: dec,
  cumulative: dec,
  receiptHash: hex32,
});

const supersededSchema = z.strictObject({
  seq: dec,
  acked: dec,
  maxPrice: dec,
  commitment: hex32,
  cycle: cycle.nullable(),
});

/** `cycle`, `boundary` and `superseded` are absent from state files written before keyd tracked them. */
const laneSchema = z.strictObject({
  head: headSchema,
  synced: z.boolean(),
  closed: z.strictObject({ seq: dec, cumulative: dec }).nullable(),
  cycle: cycle.nullable().optional(),
  boundary: tailSchema.nullable().optional(),
  superseded: z.array(supersededSchema).max(MAX_SUPERSEDED).optional(),
});

const tabSchema = z.strictObject({
  closedCycle: cycle.nullable(),
  spend: z.strictObject({ cycle, amount: dec }).nullable(),
  lanes: z.record(z.string().regex(/^(0|[1-9][0-9]?)$/), laneSchema),
});

const stateSchema = z.strictObject({
  format: z.literal(STATE_FORMAT),
  generation: z.string().regex(/^[0-9a-f-]{8,64}$/),
  counter: z.number().int().min(0),
  restoredAt: z.number().int().min(0).nullable(),
  tabs: z.record(z.string().max(200), tabSchema),
});

function headToJson(head: LaneHead): Record<string, string> {
  return head.kind === 'pending'
    ? {
        kind: 'pending',
        seq: head.seq.toString(),
        acked: head.acked.toString(),
        maxPrice: head.maxPrice.toString(),
        prevReceiptHash: toHex(head.prevReceiptHash),
        commitment: toHex(head.commitment),
      }
    : { kind: 'receipted', seq: head.seq.toString(), cumulative: head.cumulative.toString(), receiptHash: toHex(head.receiptHash) };
}

export function stateToJson(state: PolicyState): string {
  const tabs: Record<string, unknown> = {};
  for (const [key, tab] of state.tabs) {
    const lanes: Record<string, unknown> = {};
    for (const [lane, ls] of tab.lanes) {
      const b = ls.boundary;
      lanes[String(lane)] = {
        head: headToJson(ls.head),
        synced: ls.synced,
        closed: ls.closed === null ? null : { seq: ls.closed.seq.toString(), cumulative: ls.closed.cumulative.toString() },
        cycle: ls.cycle,
        boundary:
          b === null
            ? null
            : { cycle: b.cycle, before: b.before, seq: b.seq.toString(), cumulative: b.cumulative.toString(), receiptHash: toHex(b.receiptHash) },
        superseded: ls.superseded.map((x) => ({
          seq: x.seq.toString(),
          acked: x.acked.toString(),
          maxPrice: x.maxPrice.toString(),
          commitment: toHex(x.commitment),
          cycle: x.cycle,
        })),
      };
    }
    tabs[key] = {
      closedCycle: tab.closedCycle,
      spend: tab.spend === null ? null : { cycle: tab.spend.cycle, amount: tab.spend.amount.toString() },
      lanes,
    };
  }
  return `${JSON.stringify({
    format: STATE_FORMAT,
    generation: state.generation,
    counter: state.counter,
    restoredAt: state.restoredAt,
    tabs,
  })}\n`;
}

/** Parses a persisted state strictly; anything unexpected is `state_corrupt` (keyd refuses to start). */
export function stateFromJson(text: string): PolicyState {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new KeydError('state_corrupt', 'the policy state file is not valid JSON');
  }
  const parsed = stateSchema.safeParse(json);
  if (!parsed.success) throw new KeydError('state_corrupt', `the policy state file is malformed: ${parsed.error.issues[0]?.message ?? ''}`);
  const tabs = new Map<string, TabState>();
  for (const [key, tab] of Object.entries(parsed.data.tabs)) {
    const lanes = new Map<number, LaneState>();
    for (const [lane, ls] of Object.entries(tab.lanes)) {
      lanes.set(Number(lane), {
        head: ls.head,
        synced: ls.synced,
        closed: ls.closed,
        cycle: ls.cycle ?? null,
        boundary: ls.boundary ?? null,
        superseded: ls.superseded ?? [],
      });
    }
    tabs.set(key, { closedCycle: tab.closedCycle, spend: tab.spend, lanes });
  }
  return { generation: parsed.data.generation, counter: parsed.data.counter, restoredAt: parsed.data.restoredAt, tabs };
}

/** Every lane becomes unsynced; `restoredAt` is set (used when a restore is detected). */
export function markRestored(state: PolicyState, generation: string, now: number): PolicyState {
  const tabs = new Map<string, TabState>();
  for (const [key, tab] of state.tabs) {
    const lanes = new Map<number, LaneState>();
    for (const [lane, ls] of tab.lanes) lanes.set(lane, { ...ls, synced: false });
    tabs.set(key, { ...tab, lanes });
  }
  return { generation, counter: state.counter, restoredAt: now, tabs };
}
