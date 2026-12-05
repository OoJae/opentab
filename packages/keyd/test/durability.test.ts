import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { CloseVoucherV1Codec, contractAddress, VoucherV1Codec } from '@opentab/codec';
import { afterEach, describe, expect, it } from 'vitest';
import { KeydError } from '../src/errors.js';
import { LocalKeyring } from '../src/local.js';
import { FRESH_REREAD_WITHIN_MS } from '../src/policy/engine.js';
import type { PolicyState } from '../src/policy/state.js';
import { FileStateStore, MemoryStateStore, NO_STATE_REASON, restoreReason } from '../src/policy/store.js';
import { StaticTabDirectory, type TabDirectory, type TabTerms } from '../src/policy/tabs.js';
import {
  BUREAU,
  BUYER_PUB,
  BUYER_SEED,
  Clock,
  closeFor,
  Lane,
  OTHER_SELLER_SEED,
  receiptFor,
  SELLER_SEED,
  sellerSign,
  signedVoucher,
  T0,
  tabTerms,
  tempDir,
} from './helpers.js';

const TAB = 7n;
const POLICY = { tabLimit: 1_000_000n };
const opened: LocalKeyring[] = [];

afterEach(async () => {
  for (const k of opened.splice(0)) await k.close().catch(() => undefined);
});

async function keyring(
  clock: Clock,
  opts: { stateDir?: string; store?: FileStateStore | MemoryStateStore; tabs?: TabDirectory; restored?: boolean; markerPath?: string } = {},
): Promise<LocalKeyring> {
  let tabs = opts.tabs;
  if (tabs === undefined) {
    const s = new StaticTabDirectory();
    s.set(tabTerms(TAB));
    tabs = s;
  }
  const k = await LocalKeyring.open({
    keys: [{ name: 'buyer', role: 'buyer', seed: BUYER_SEED }],
    bureau: BUREAU,
    now: clock.fn,
    tabs,
    ...(opts.stateDir === undefined ? {} : { stateDir: opts.stateDir }),
    ...(opts.store === undefined ? {} : { store: opts.store }),
    ...(opts.restored === undefined ? {} : { restored: opts.restored }),
    ...(opts.markerPath === undefined ? {} : { markerPath: opts.markerPath }),
  });
  opened.push(k);
  return k;
}

async function expectCode(p: Promise<unknown>, code: string): Promise<void> {
  await expect(p).rejects.toSatisfy((e: unknown) => e instanceof KeydError && e.code === code);
}

/** Signs `n` calls on `lane`, receipting each with the seller key. */
async function calls(k: LocalKeyring, lane: Lane, n: number, now: bigint): Promise<void> {
  for (let i = 0; i < n; i++) {
    const v = lane.next(100n, now);
    const sig = await k.buyer('buyer').signVoucher(v, POLICY);
    expect(VoucherV1Codec.verify(v, sig, BUYER_PUB)).toBe(true);
    lane.receive(v, 60n);
  }
}

async function readState(
  dir: string,
): Promise<{ counter: number; restoreFlag?: string; tabs: Record<string, { lanes: Record<string, { head: { seq: string } }> }> }> {
  return JSON.parse(await fsp.readFile(path.join(dir, 'state.json'), 'utf8'));
}

/** A store whose commit persists and then "crashes" before keyd can return. */
class CrashAfterPersist extends FileStateStore {
  crash = false;
  override async commit(state: PolicyState): Promise<void> {
    await super.commit(state);
    if (this.crash) throw new Error('simulated crash after persist');
  }
}

describe('durable lane high-water marks', () => {
  it('persists the lane head (state + marker, mode 0600, dir 0700) before releasing the signature', async () => {
    const dir = await tempDir();
    const clock = new Clock();
    const k = await keyring(clock, { stateDir: dir });
    await calls(k, new Lane(TAB, 0), 2, BigInt(T0));
    const state = await readState(dir);
    const tab = Object.values(state.tabs)[0]!;
    expect(tab.lanes['0']!.head.seq).toBe('2');
    for (const f of ['state.json', 'generation.json']) {
      expect((await fsp.stat(path.join(dir, f))).mode & 0o777).toBe(0o600);
    }
    expect((await fsp.stat(dir)).mode & 0o777).toBe(0o700);
    const marker = JSON.parse(await fsp.readFile(path.join(dir, 'generation.json'), 'utf8'));
    expect(marker.counter).toBe(state.counter);
    expect((await fsp.readdir(dir)).filter((f) => f.includes('.tmp-'))).toEqual([]);
  });

  it('does not resolve the signature until the commit has finished', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let committed = false;
    class SlowStore extends MemoryStateStore {
      armed = false;
      override async commit(state: PolicyState): Promise<void> {
        if (this.armed) await gate;
        await super.commit(state);
        committed = true;
      }
    }
    const store = new SlowStore();
    const clock = new Clock();
    const k = await keyring(clock, { store });
    store.armed = true;
    committed = false;
    let done = false;
    const p = k.buyer('buyer').signVoucher(new Lane(TAB, 0).next(100n, BigInt(T0)), POLICY).then(() => {
      done = true;
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(done).toBe(false);
    expect(committed).toBe(false);
    release();
    await p;
    expect(committed).toBe(true);
  });

  it('groups concurrent vouchers into one commit and releases none before it is durable', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const counters: number[] = [];
    class GatedStore extends MemoryStateStore {
      armed = false;
      override async commit(state: PolicyState): Promise<void> {
        if (this.armed) {
          counters.push(state.counter);
          await gate;
        }
        await super.commit(state);
      }
    }
    const store = new GatedStore();
    const k = await keyring(new Clock(), { store });
    store.armed = true;
    let released = 0;
    const all = Array.from({ length: 4 }, (_, lane) =>
      k.buyer('buyer').signVoucher(new Lane(TAB, lane).next(100n, BigInt(T0)), POLICY).then((sig) => {
        released++;
        return sig;
      }),
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(released).toBe(0);
    expect(counters).toHaveLength(1);
    release();
    const sigs = await Promise.all(all);
    expect(sigs).toHaveLength(4);
    // The first commit carried lane 0; the three planned meanwhile shared the second.
    expect(counters).toHaveLength(2);
    expect(counters[1]).toBe((counters[0] ?? 0) + 1);
    const persisted = JSON.parse(store.snapshot() ?? '{}') as { counter: number; tabs: Record<string, { lanes: Record<string, unknown> }> };
    expect(persisted.counter).toBe(counters[1]);
    expect(Object.keys(Object.values(persisted.tabs)[0]?.lanes ?? {})).toHaveLength(4);
  });

  it('a failed group commit refuses every voucher it carried', async () => {
    let fail = false;
    class FailingStore extends MemoryStateStore {
      override async commit(state: PolicyState): Promise<void> {
        await new Promise((r) => setTimeout(r, 5));
        if (fail) throw new Error('disk full');
        await super.commit(state);
      }
    }
    const k = await keyring(new Clock(), { store: new FailingStore() });
    fail = true;
    const results = await Promise.allSettled(
      Array.from({ length: 4 }, (_, lane) => k.buyer('buyer').signVoucher(new Lane(TAB, lane).next(100n, BigInt(T0)), POLICY)),
    );
    expect(results.every((r) => r.status === 'rejected' && r.reason instanceof KeydError && r.reason.code === 'persist_failed')).toBe(true);
    fail = false;
    await expectCode(k.buyer('buyer').signVoucher(new Lane(TAB, 0).next(100n, BigInt(T0)), POLICY), 'persist_failed');
  });

  it('a crash between persist and return releases nothing; after restart the seq is burnt until a resync rewinds it', async () => {
    const dir = await tempDir();
    const clock = new Clock();
    const store = new CrashAfterPersist({ dir, firstStart: true });
    const k = await keyring(clock, { store });
    const lane = new Lane(TAB, 0);
    await calls(k, lane, 2, BigInt(T0));
    store.crash = true;
    const lost = lane.next(100n, BigInt(T0));
    await expectCode(k.buyer('buyer').signVoucher(lost, POLICY), 'persist_failed');
    // the crashed instance refuses everything until restarted
    store.crash = false;
    await expectCode(k.buyer('buyer').signVoucher(new Lane(TAB, 1).next(100n, BigInt(T0)), POLICY), 'persist_failed');
    expect(k.core.status().failure).toMatch(/persisting/);

    // restart from disk: voucher 3 is recorded as signed, so it cannot be signed again blindly
    const k2 = await keyring(clock, { stateDir: dir });
    expect(k2.core.status().restored).toBe(false);
    await expectCode(k2.buyer('buyer').signVoucher(lost, POLICY), 'seq_not_next');
    // the client resyncs from receipt 2 (which it verified before asking for voucher 3)
    const r2 = lane.lastReceipt!;
    const synced = await k2.buyer('buyer').resyncLane(r2, sellerSign(r2));
    expect(synced).toEqual({ tabId: TAB, lane: 0, seq: 2n, chargedCumulative: 120n });
    // seq 3 again, as a new voucher dated after the lost one (issued_at strictly increases on a lane)
    await expectCode(k2.buyer('buyer').signVoucher(lost, POLICY), 'clock_skew');
    const again = lane.next(100n, BigInt(T0));
    expect(again).toMatchObject({ seq: 3n, issuedAt: lost.issuedAt + 1n });
    const sig = await k2.buyer('buyer').signVoucher(again, POLICY);
    expect(VoucherV1Codec.verify(again, sig, BUYER_PUB)).toBe(true);
  });

  it('keeps one winner when the same seq is requested concurrently, and serializes lanes', async () => {
    const clock = new Clock();
    const k = await keyring(clock, { stateDir: await tempDir() });
    const v = new Lane(TAB, 0).next(100n, BigInt(T0));
    const results = await Promise.allSettled([1, 2, 3, 4].map(() => k.buyer('buyer').signVoucher(v, POLICY)));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const lanes = await Promise.all([1, 2, 3].map((l) => k.buyer('buyer').signVoucher(new Lane(TAB, l).next(100n, BigInt(T0)), POLICY)));
    expect(lanes).toHaveLength(3);
  });

  it('refuses to start on a corrupt or exposed state file', async () => {
    const clock = new Clock();
    const dir = await tempDir();
    await keyring(clock, { stateDir: dir });
    await fsp.writeFile(path.join(dir, 'state.json'), '{"format":"opentab-keyd-state/v1"', { mode: 0o600 });
    await expectCode(keyring(clock, { stateDir: dir }), 'state_corrupt');
    await fsp.chmod(path.join(dir, 'state.json'), 0o644);
    await expectCode(keyring(clock, { stateDir: dir }), 'insecure_permissions');
  });
});

describe('restore detection', () => {
  async function seeded(): Promise<{ dir: string; clock: Clock; lane: Lane; k: LocalKeyring }> {
    const dir = await tempDir();
    const clock = new Clock();
    const k = await keyring(clock, { stateDir: dir });
    const lane = new Lane(TAB, 0);
    await calls(k, lane, 2, BigInt(T0));
    return { dir, clock, lane, k };
  }

  async function expectRestored(k: LocalKeyring, lane: Lane, reason: RegExp): Promise<void> {
    const status = k.core.status();
    expect(status.restored).toBe(true);
    expect(status.restoreReason).toMatch(reason);
    await expectCode(k.buyer('buyer').signVoucher(lane.next(100n, BigInt(T0)), POLICY), 'lane_unsynced');
  }

  it('detects a state copied without its marker', async () => {
    const { dir, clock, lane } = await seeded();
    const copy = await tempDir();
    await fsp.copyFile(path.join(dir, 'state.json'), path.join(copy, 'state.json'));
    const k = await keyring(clock, { stateDir: copy });
    await expectRestored(k, lane, /marker is missing/);
    expect(k.core.status().unsyncedLanes).toBe(1);
  });

  it('detects an older state put back under a newer marker (counter mismatch)', async () => {
    const { dir, clock, lane, k } = await seeded();
    const old = await fsp.readFile(path.join(dir, 'state.json'));
    await calls(k, lane, 3, BigInt(T0));
    await fsp.writeFile(path.join(dir, 'state.json'), old, { mode: 0o600 });
    const k2 = await keyring(clock, { stateDir: dir });
    await expectRestored(k2, lane, /counter/);
  });

  it('detects a generation mismatch', async () => {
    const { dir, clock, lane } = await seeded();
    const other = await tempDir();
    await keyring(clock, { stateDir: other });
    await fsp.copyFile(path.join(other, 'generation.json'), path.join(dir, 'generation.json'));
    const k = await keyring(clock, { stateDir: dir });
    await expectRestored(k, lane, /generations differ/);
  });

  it('persists a detected restore: reopening keeps lanes unsynced without detecting it again', async () => {
    const { dir, clock, lane } = await seeded();
    await fsp.rm(path.join(dir, 'generation.json'));
    await keyring(clock, { stateDir: dir });
    const again = await keyring(clock, { stateDir: dir });
    const status = again.core.status();
    expect(status.restoreReason).toBeNull();
    expect(status.restored).toBe(true);
    expect(status.unsyncedLanes).toBe(1);
    await expectCode(again.buyer('buyer').signVoucher(lane.next(100n, BigInt(T0)), POLICY), 'lane_unsynced');
  });

  it('honours an explicit restored flag', async () => {
    const { dir, clock, lane } = await seeded();
    const k = await keyring(clock, { stateDir: dir, restored: true });
    await expectRestored(k, lane, /operator/);
  });

  it('treats a missing state with a surviving marker as a total loss: every pre-restore lane is unsynced', async () => {
    const { dir, clock } = await seeded();
    await fsp.rm(path.join(dir, 'state.json'));
    const k = await keyring(clock, { stateDir: dir });
    expect(k.core.status().restoreReason).toMatch(/state file is missing/);
    // a lane keyd has no record of, on a tab opened before the restore
    await expectCode(k.buyer('buyer').signVoucher(new Lane(TAB, 3).next(100n, BigInt(T0)), POLICY), 'lane_unsynced');
  });

  it('accepts the crash window (marker one ahead of the state) as consistent', () => {
    const state = { generation: 'abcdef01', counter: 4, restoredAt: null, tabs: new Map() };
    const marker = { format: 'opentab-keyd-marker/v1' as const, generation: 'abcdef01', counter: 5 };
    expect(restoreReason(state, marker, false)).toBeNull();
    expect(restoreReason(state, { ...marker, counter: 6 }, false)).toMatch(/counter/);
    expect(restoreReason(state, { ...marker, counter: 3 }, false)).toMatch(/counter/);
    // Neither file: a restore from nothing, unless the operator says this is the first start.
    expect(restoreReason(null, null, false)).toBe(NO_STATE_REASON);
    expect(restoreReason(null, null, false, true)).toBeNull();
    expect(restoreReason(null, null, true, true)).toMatch(/operator/);
  });

  it('treats a missing state and marker as a lost volume unless told it is the first start', async () => {
    const { clock, lane } = await seeded();
    // The volume is lost or not mounted: the daemon finds an empty state directory.
    const empty = await tempDir();
    const k = await keyring(clock, { store: new FileStateStore({ dir: empty }) });
    const status = k.core.status();
    expect(status).toMatchObject({ restored: true, restoredAt: T0, restoreReason: NO_STATE_REASON });
    // Lane 0 of tab 7 (opened before this start) signs nothing until the seller's receipt resyncs it ...
    await expectCode(k.buyer('buyer').signVoucher(lane.next(100n, BigInt(T0)), POLICY), 'lane_unsynced');
    const r2 = lane.lastReceipt!;
    // A receipt alone does not resync it (keyd lost its record of the lane): it comes with the voucher it answers.
    await expectCode(k.buyer('buyer').resyncLane(r2, sellerSign(r2)), 'receipt_mismatch');
    expect(await k.buyer('buyer').resyncLane(r2, sellerSign(r2), signedVoucher(lane.lastVoucher!))).toEqual({
      tabId: TAB,
      lane: 0,
      seq: 2n,
      chargedCumulative: 120n,
    });
    // ... and then the tab can be closed at that receipt, which keyd refused before (no voucher on record).
    const close = closeFor(TAB, 0, [lane], BigInt(T0));
    expect(CloseVoucherV1Codec.verify(close, await k.buyer('buyer').signClose(close), BUYER_PUB)).toBe(true);
    // A tab opened after the start is unaffected.
    const tabs = k.tabs as StaticTabDirectory;
    tabs.set(tabTerms(8n, { openedAt: BigInt(T0) + 1n }));
    clock.advance(1_000);
    const v = new Lane(8n, 0).next(100n, BigInt(clock.now));
    expect(VoucherV1Codec.verify(v, await k.buyer('buyer').signVoucher(v, POLICY), BUYER_PUB)).toBe(true);

    // With the first-start flag (`serve --init`, KEYD_INIT=1) an empty directory is a fresh state.
    const fresh = await keyring(clock, { store: new FileStateStore({ dir: await tempDir(), firstStart: true }) });
    expect(fresh.core.status()).toMatchObject({ restored: false, restoreReason: null });
    // An existing state starts unchanged without the flag: nothing is unsynced.
    const { dir: kept, clock: c2, lane: l2 } = await seeded();
    const again = await keyring(c2, { store: new FileStateStore({ dir: kept }) });
    expect(again.core.status()).toMatchObject({ restored: false, restoreReason: null, unsyncedLanes: 0 });
    const v3 = l2.next(100n, BigInt(T0));
    expect(VoucherV1Codec.verify(v3, await again.buyer('buyer').signVoucher(v3, POLICY), BUYER_PUB)).toBe(true);
  });

  it('applies a restore flag once: a flag left set does not unsync the lanes again', async () => {
    const { dir, clock, lane } = await seeded();
    const flagged = (flag: string) => keyring(clock, { store: new FileStateStore({ dir, restoreFlag: flag }) });
    const k = await flagged('2026-11-29T10:00Z');
    await expectRestored(k, lane, /operator/);
    const r2 = lane.lastReceipt!;
    await k.buyer('buyer').resyncLane(r2, sellerSign(r2), signedVoucher(lane.lastVoucher!));
    await k.close();
    // The same flag on the next start: nothing is marked again, and status says to remove it.
    const k2 = await flagged('2026-11-29T10:00Z');
    expect(k2.core.status()).toMatchObject({ restoreReason: null, unsyncedLanes: 0 });
    expect(k2.core.status().warnings).toEqual([expect.stringMatching(/restore flag 2026-11-29T10:00Z was already applied.*NOT applied/)]);
    await calls(k2, lane, 1, BigInt(T0));
    await k2.close();
    // A later restore names its own date and time and is applied.
    const k3 = await flagged('2026-12-01T09:30Z');
    await expectRestored(k3, lane, /operator/);
    expect((await readState(dir)).restoreFlag).toBe('2026-12-01T09:30Z');
    await k3.close();
    // A restore detected from the files keeps the recorded flag, so that value stays spent.
    await fsp.rm(path.join(dir, 'generation.json'));
    const k4 = await keyring(clock, { stateDir: dir });
    expect(k4.core.status().restoreReason).toMatch(/marker is missing/);
    expect((await readState(dir)).restoreFlag).toBe('2026-12-01T09:30Z');
    await k4.close();
    expect((await flagged('2026-12-01T09:30Z')).core.status().restoreReason).toBeNull();
  });

  it('takes only a date and time as the restore flag, because a reused value is not applied again', async () => {
    const { dir, clock, lane, k } = await seeded();
    await k.close();
    const flagged = (flag: string) => keyring(clock, { store: new FileStateStore({ dir, restoreFlag: flag }) });
    const k1 = await flagged('2026-11-29T10:00Z');
    const r2 = lane.lastReceipt!;
    await k1.buyer('buyer').resyncLane(r2, sellerSign(r2), signedVoucher(lane.lastVoucher!));
    await k1.close();
    // A backup taken after that restore records its flag, and keyd signs on after the backup.
    const backup = { state: await fsp.readFile(path.join(dir, 'state.json')), marker: await fsp.readFile(path.join(dir, 'generation.json')) };
    const k2 = await keyring(clock, { stateDir: dir });
    await calls(k2, lane, 2, BigInt(T0));
    await k2.close();
    await fsp.writeFile(path.join(dir, 'state.json'), backup.state, { mode: 0o600 });
    await fsp.writeFile(path.join(dir, 'generation.json'), backup.marker, { mode: 0o600 });
    // Restored again under the same value: the flag cannot tell, and the notice says the restore was not applied.
    const reused = await flagged('2026-11-29T10:00Z');
    expect(reused.core.status().restoreReason).toBeNull();
    expect(reused.core.status().warnings).toEqual([
      expect.stringMatching(/If this volume was just restored again, that restore was NOT applied: set KEYD_RESTORED to the new restore's date and time/),
    ]);
    await reused.close();
    // So a value that cannot be a new restore's date and time is refused outright (the old KEYD_RESTORED=1 included).
    for (const bad of ['1', 'yes', '2026-11-29', 'restored from backup', '2026-13-01T10:00Z']) {
      expect(() => new FileStateStore({ dir, restoreFlag: bad })).toThrow(KeydError);
    }
    await expectRestored(await flagged('2026-12-02T08:15:30.500+01:00'), lane, /operator/);
  });

  it('keeps a marker placed outside the state directory', async () => {
    const dir = await tempDir();
    const markerDir = await tempDir();
    const markerPath = path.join(markerDir, 'keyd.generation');
    const clock = new Clock();
    const k = await keyring(clock, { stateDir: dir, markerPath });
    await calls(k, new Lane(TAB, 0), 1, BigInt(T0));
    expect(JSON.parse(await fsp.readFile(markerPath, 'utf8')).counter).toBeGreaterThan(0);
    const k2 = await keyring(clock, { stateDir: dir, markerPath });
    expect(k2.core.status().restored).toBe(false);
  });

  it('after a restore: refuse, resync from the seller receipt, then sign again', async () => {
    const { dir, clock, lane, k } = await seeded();
    const old = await fsp.readFile(path.join(dir, 'state.json'));
    await calls(k, lane, 3, BigInt(T0)); // reality moves to seq 5
    await fsp.writeFile(path.join(dir, 'state.json'), old, { mode: 0o600 });
    const k2 = await keyring(clock, { stateDir: dir });
    await expectCode(k2.buyer('buyer').signVoucher(lane.next(100n, BigInt(T0)), POLICY), 'lane_unsynced');
    // the seller's snapshot carries its last receipt (seq 5) and the voucher it answers, as the buyer signed it
    const r5 = lane.lastReceipt!;
    await expectCode(k2.buyer('buyer').resyncLane(r5, sellerSign(r5)), 'receipt_mismatch');
    expect(k2.core.status().unsyncedLanes).toBe(1);
    expect(await k2.buyer('buyer').resyncLane(r5, sellerSign(r5), signedVoucher(lane.lastVoucher!))).toEqual({
      tabId: TAB,
      lane: 0,
      seq: 5n,
      chargedCumulative: 300n,
    });
    expect(k2.core.status().unsyncedLanes).toBe(0);
    const v6 = lane.next(100n, BigInt(T0));
    expect(VoucherV1Codec.verify(v6, await k2.buyer('buyer').signVoucher(v6, POLICY), BUYER_PUB)).toBe(true);
  });

  it('after a restore: a forged or foreign receipt does not resync', async () => {
    const { dir, clock, lane } = await seeded();
    const k = await keyring(clock, { stateDir: dir, restored: true });
    const r = lane.lastReceipt!;
    // signed by a key that is not the tab's seller key
    await expectCode(k.buyer('buyer').resyncLane(r, sellerSign(r, OTHER_SELLER_SEED)), 'receipt_bad_signature');
    // a valid signature over different content
    const inflated = { ...r, seq: 50n, chargedCumulative: 1n };
    await expectCode(k.buyer('buyer').resyncLane(inflated, sellerSign(r)), 'receipt_bad_signature');
    // a seller-signed receipt for another bureau
    const foreign = { ...r, bureau: contractAddress(1n, 0n) };
    await expectCode(k.buyer('buyer').resyncLane(foreign, sellerSign(foreign)), 'wrong_bureau');
    // a correctly signed receipt 1 that is not the receipt voucher 2 acknowledged
    const first = { ...r, seq: 1n, chargedCumulative: 60n, charged: 60n };
    await expectCode(k.buyer('buyer').resyncLane(first, sellerSign(first)), 'receipt_mismatch');
    // nothing was resynced
    await expectCode(k.buyer('buyer').signVoucher(lane.next(100n, BigInt(T0)), POLICY), 'lane_unsynced');
  });

  it('after a restore: the 50-on-10 probe is refused (no receipt without the buyer-signed voucher it answers; no close above the bound)', async () => {
    const dir = await tempDir();
    const clock = new Clock();
    const tabs = new StaticTabDirectory();
    tabs.set(tabTerms(TAB, { onChainLimit: 10_000_000n }));
    const k = await keyring(clock, { stateDir: dir, tabs });
    const lane = new Lane(TAB, 0);
    for (let i = 0; i < 2; i++) {
      const v = lane.next(1_000_000n, BigInt(T0));
      await k.buyer('buyer').signVoucher(v, { tabLimit: 10_000_000n });
      lane.receive(v, 1_000_000n);
    }
    await k.close();
    const k2 = await keyring(clock, { stateDir: dir, tabs, restored: true });
    // The seller signs a 50 CCD receipt on a 10 CCD tab, for a voucher keyd never signed.
    const fake = lane.next(1_000_000n, BigInt(T0), { seq: 9n, ackedCumulative: 40_000_000n, maxPrice: 10_000_000n });
    const r = receiptFor(fake, 10_000_000n);
    await expectCode(k2.buyer('buyer').resyncLane(r, sellerSign(r)), 'receipt_mismatch');
    // A voucher signed by another key (or not signed at all) is not the buyer's.
    await expectCode(k2.buyer('buyer').resyncLane(r, sellerSign(r), signedVoucher(fake, OTHER_SELLER_SEED)), 'receipt_mismatch');
    await expectCode(k2.buyer('buyer').resyncLane(r, sellerSign(r), { voucher: fake, signature: new Uint8Array(64) }), 'receipt_mismatch');
    // A voucher keyd did sign, with a receipt claiming more than its max_price on top of its acked total.
    const real = lane.lastVoucher!;
    const inflated = { ...receiptFor(real, 1_000_000n), charged: 49_000_000n, chargedCumulative: 50_000_000n };
    await expectCode(k2.buyer('buyer').resyncLane(inflated, sellerSign(inflated), signedVoucher(real)), 'receipt_mismatch');
    // Nothing resynced, so no close: the lane is still unsynced.
    expect(k2.core.status().unsyncedLanes).toBe(1);
    const fakeLane = Object.assign(new Lane(TAB, 0), { seq: 9n, cumulative: 50_000_000n, lastReceipt: r });
    await expectCode(k2.buyer('buyer').signClose(closeFor(TAB, 0, [fakeLane], BigInt(T0))), 'lane_unsynced');
    // The honest receipt with its voucher resyncs, and the close states exactly it.
    const r2 = lane.lastReceipt!;
    expect(await k2.buyer('buyer').resyncLane(r2, sellerSign(r2), signedVoucher(real))).toMatchObject({ seq: 2n, chargedCumulative: 2_000_000n });
    const close = closeFor(TAB, 0, [lane], BigInt(T0));
    expect(CloseVoucherV1Codec.verify(close, await k2.buyer('buyer').signClose(close), BUYER_PUB)).toBe(true);
  });

  it('never signs a close above the on-chain bound, and reads a cached bound again before refusing', async () => {
    const clock = new Clock();
    let bound = 10_000_000n;
    let fresh = 0;
    let cached: TabTerms | null = null;
    const tabs: TabDirectory = {
      tabTerms: async (id, opts) => {
        if (opts?.fresh === true) fresh++;
        if (opts?.fresh === true || cached === null) cached = tabTerms(id, { onChainLimit: bound });
        return cached;
      },
    };
    const k = await keyring(clock, { tabs });
    const lane = new Lane(TAB, 0);
    for (let i = 0; i < 3; i++) {
      const v = lane.next(3_000_000n, BigInt(T0));
      await k.buyer('buyer').signVoucher(v, { tabLimit: 10_000_000n });
      lane.receive(v, 3_000_000n);
    }
    // A close is checked against the bound keyd reads: lowered under the lane total, it is refused,
    // after one fresh read (a cached bound may be stale).
    bound = 8_000_000n;
    cached = tabTerms(TAB, { onChainLimit: bound });
    const close = closeFor(TAB, 0, [lane], BigInt(T0));
    expect(close.total).toBe(9_000_000n);
    await expectCode(k.buyer('buyer').signClose(close), 'over_tab_limit');
    expect(fresh).toBe(1);
    // A cached bound that is behind (a settlement or limit raise moved it up) is read again, and the close is signed.
    bound = 20_000_000n;
    expect(CloseVoucherV1Codec.verify(close, await k.buyer('buyer').signClose(close), BUYER_PUB)).toBe(true);
    expect(fresh).toBe(2);
  });

  it('after a restore: tabs opened later need no resync', async () => {
    const { dir, clock } = await seeded();
    const tabs = new StaticTabDirectory();
    tabs.set(tabTerms(TAB));
    tabs.set(tabTerms(8n, { openedAt: BigInt(T0) + 1_000n }));
    const k = await keyring(clock, { stateDir: dir, restored: true, tabs });
    clock.advance(2_000);
    const v = new Lane(8n, 0).next(100n, BigInt(clock.now));
    expect(VoucherV1Codec.verify(v, await k.buyer('buyer').signVoucher(v, POLICY), BUYER_PUB)).toBe(true);
  });

  it('a memory snapshot restored with the flag behaves the same', async () => {
    const clock = new Clock();
    const store = new MemoryStateStore();
    const k = await keyring(clock, { store });
    const lane = new Lane(TAB, 0);
    await calls(k, lane, 1, BigInt(T0));
    const restored = new MemoryStateStore({ snapshot: store.snapshot()!, restored: true });
    const k2 = await keyring(clock, { store: restored });
    await expectCode(k2.buyer('buyer').signVoucher(lane.next(100n, BigInt(T0)), POLICY), 'lane_unsynced');
  });
});

describe('seller keys for resync', () => {
  it('re-reads the tab once when the cached seller key fails (seller rotated its key)', async () => {
    const clock = new Clock();
    let fresh = 0;
    const rotated: TabTerms = tabTerms(TAB, { sellerKeys: [new Uint8Array(32).fill(1)] });
    const tabs: TabDirectory = {
      async tabTerms(_id, opts) {
        if (opts?.fresh === true) {
          fresh++;
          return tabTerms(TAB);
        }
        return rotated;
      },
    };
    const k = await keyring(clock, { tabs });
    const lane = new Lane(TAB, 0);
    const v = lane.next(100n, BigInt(T0));
    await k.buyer('buyer').signVoucher(v, POLICY);
    const r = lane.receive(v, 10n);
    await k.buyer('buyer').resyncLane(r, sellerSign(r, SELLER_SEED));
    expect(fresh).toBe(1);
  });

  it('re-reads a cached on-chain bound before refusing over it (settled_total grows with each settlement)', async () => {
    const clock = new Clock();
    let settled = 0n;
    const reads: boolean[] = [];
    let cached: ReturnType<typeof tabTerms> | null = null;
    const chain: TabDirectory = {
      tabTerms: async (id, opts) => {
        reads.push(opts?.fresh === true);
        if (opts?.fresh === true || cached === null) cached = tabTerms(id, { onChainLimit: settled + 300n });
        return cached;
      },
    };
    const k = await keyring(clock, { tabs: chain });
    const lane = new Lane(TAB, 0);
    const v1 = lane.next(300n, BigInt(T0));
    await k.buyer('buyer').signVoucher(v1, { tabLimit: 10n ** 9n });
    lane.receive(v1, 300n);
    // Over the cached bound: refused after one fresh read that still says 300.
    await expectCode(k.buyer('buyer').signVoucher(lane.next(1n, BigInt(T0)), { tabLimit: 10n ** 9n }), 'over_tab_limit');
    expect(reads.at(-1)).toBe(true);
    // The buyer settles 300: the fresh read raises the bound and the voucher is signed.
    settled = 300n;
    await k.buyer('buyer').signVoucher(lane.next(300n, BigInt(T0)), { tabLimit: 10n ** 9n });
    expect(reads.at(-1)).toBe(true);
  });

  it('does not read the bound again after a slow first read, so a voucher waits for one slow lookup at most', async () => {
    const clock = new Clock();
    const reads: boolean[] = [];
    let slow = false;
    const chain: TabDirectory = {
      tabTerms: async (id, opts) => {
        reads.push(opts?.fresh === true);
        if (slow) clock.advance(FRESH_REREAD_WITHIN_MS + 1); // a node read on a slow node
        return tabTerms(id, { onChainLimit: 300n });
      },
    };
    const k = await keyring(clock, { tabs: chain });
    const lane = new Lane(TAB, 0);
    const v1 = lane.next(300n, BigInt(T0));
    await k.buyer('buyer').signVoucher(v1, { tabLimit: 10n ** 9n });
    lane.receive(v1, 300n);
    slow = true;
    reads.length = 0;
    await expectCode(k.buyer('buyer').signVoucher(lane.next(1n, BigInt(clock.now)), { tabLimit: 10n ** 9n }), 'over_tab_limit');
    expect(reads).toEqual([false]);
    // A quick first read (a cache hit) is still checked on a fresh read before refusing.
    slow = false;
    reads.length = 0;
    await expectCode(k.buyer('buyer').signVoucher(lane.next(1n, BigInt(clock.now)), { tabLimit: 10n ** 9n }), 'over_tab_limit');
    expect(reads).toEqual([false, true]);
  });

  it('fails closed in production mode when the directory gives no on-chain bound', async () => {
    const clock = new Clock();
    const s = new StaticTabDirectory();
    s.set(tabTerms(TAB));
    const k = await LocalKeyring.open({ keys: [{ name: 'buyer', role: 'buyer', seed: BUYER_SEED }], bureau: BUREAU, now: clock.fn, tabs: s, requireOnChainLimit: true });
    await expectCode(k.buyer('buyer').signVoucher(new Lane(TAB, 0).next(100n, BigInt(T0)), POLICY), 'unavailable');
    await k.close();
  });

  it('fails closed when the tab is unknown, the directory is down, or returns malformed terms', async () => {
    const clock = new Clock();
    const v = new Lane(99n, 0).next(100n, BigInt(T0));
    await expectCode((await keyring(clock)).buyer('buyer').signVoucher(v, POLICY), 'tab_unknown');
    const down: TabDirectory = {
      tabTerms: async () => {
        throw new Error('ECONNREFUSED');
      },
    };
    await expectCode((await keyring(clock, { tabs: down })).buyer('buyer').signVoucher(v, POLICY), 'unavailable');
    const bad: TabDirectory = { tabTerms: async (id) => tabTerms(id, { maxLanes: 0 }) };
    await expectCode((await keyring(clock, { tabs: bad })).buyer('buyer').signVoucher(v, POLICY), 'tab_unknown');
    const wrongId: TabDirectory = { tabTerms: async () => tabTerms(1n) };
    await expectCode((await keyring(clock, { tabs: wrongId })).buyer('buyer').signVoucher(v, POLICY), 'tab_unknown');
    const noCycle: TabDirectory = { tabTerms: async (id) => tabTerms(id, { cycleMs: 0n }) };
    await expectCode((await keyring(clock, { tabs: noCycle })).buyer('buyer').signVoucher(v, POLICY), 'tab_unknown');
  });
});
