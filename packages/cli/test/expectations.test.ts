/**
 * Expectations a bundle can state beyond "this transaction succeeded": an expected on-chain
 * rejection (`expect.rejectCode`), whether a settlement earned a ladder step (`expect.capStepped`),
 * and DRP-1 anchors (`anchorDRP`, `expect.drpRoot`).
 */
import {
  AccountAddress,
  ContractAddress,
  Energy,
  Parameter,
  ReceiveName,
  RejectReasonTag,
  TransactionHash,
  TransactionKindString,
  TransactionSummaryType,
  type BlockItemSummary,
} from '@concordium/web-sdk';
import {
  accountAddressFromBase58,
  ascii,
  concatBytes,
  encodeBureauEvent,
  encodeStanding,
  encodeStandingOfParams,
  fromHex,
  type Standing,
  sha256,
  toHex,
  utf8,
} from '@opentab/codec';
import { describe, expect, it } from 'vitest';
import { parseEvidenceBundle } from '../src/bundle.js';
import type { Report } from '../src/report.js';
import type { TxRecord } from '../src/verify/chain.js';
import { verifyDemo } from '../src/verify/demo.js';
import { txRecordOf } from '../src/verify/grpc.js';
import { inferKind, verifyTx } from '../src/verify/tx.js';
import { account, ANCHOR, BUREAU, blockHash, makeWorld, OWNER, txHash, type World } from './world.js';

function failed(r: Report): string[] {
  return [...r.checks.filter((c) => !c.ok).map((c) => c.name), ...r.children.flatMap(failed)];
}

const FLAGGED = -7316;
const REJECTED = txHash('openLine refused');

function standing(patch: Partial<Standing> = {}): Standing {
  return { k: 0, openLimits: 0n, openDefaults: 0, flagUntil: 0n, defaultsTotal: 0, onTimeCycles: 0, ...patch };
}

/** The world's openLine parameter, sent again in block 61 and refused with `code`. */
function refusedOpenLine(w: World, code = FLAGGED, patch: Partial<TxRecord> = {}): TxRecord {
  const found = w.chain.txs.get(w.hashes.openLine);
  if (found?.status !== 'finalized') throw new Error('no openLine');
  const parameter = found.tx.calls[0]!.parameter;
  return {
    ...found.tx,
    hash: REJECTED,
    blockHash: blockHash(61),
    blockHeight: 61n,
    parentBlock: blockHash(60),
    blockTime: 1_795_000_061_000n,
    type: 'failed',
    ok: false,
    rejectReason: 'RejectedReceive',
    rejectCode: code,
    calls: [],
    rejectedCall: { contract: BUREAU, receiveName: 'tab_bureau.openLine', parameter },
    ...patch,
  };
}

/** Sets the line owner's standing at the block before the refusal: flagged unless told otherwise. */
function ownerStanding(w: World, s: Standing): void {
  w.chain.setView('standingOf', encodeStandingOfParams({ kind: 'account', account: accountAddressFromBase58(OWNER) }), encodeStanding(s), blockHash(60));
}

describe('expected rejections', () => {
  it('passes an openLine refused with the expected code while the owner was flagged, and names the code', async () => {
    const w = makeWorld();
    w.chain.setTx(refusedOpenLine(w));
    ownerStanding(w, standing({ openDefaults: 1, flagUntil: 1_795_100_000_000n, defaultsTotal: 1 }));
    const r = await verifyTx(w.ctx, REJECTED, { kind: 'openLine', expect: { sender: OWNER, rejectCode: FLAGGED } });
    expect(failed(r)).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.facts['reject code']).toBe('-7316 (Flagged)');
    expect(r.facts['buyer token']).toBe('41');
    expect(r.facts['line owner']).toBe(OWNER);
  });

  it('still fails a rejected transaction when the bundle expects none', async () => {
    const w = makeWorld();
    w.chain.setTx(refusedOpenLine(w));
    expect(failed(await verifyTx(w.ctx, REJECTED, { kind: 'openLine' }))).toEqual(['transaction succeeded']);
  });

  it.each([
    ['a transaction that succeeded', (w: World) => w.chain.setTx({ ...refusedOpenLine(w), ok: true, type: 'update', rejectReason: null, rejectCode: null, rejectedCall: null }), ['transaction was rejected', 'rejected with code -7316 (Flagged)']],
    ['another reject code', (w: World) => w.chain.setTx(refusedOpenLine(w, -7320)), ['rejected with code -7316 (Flagged)']],
    ['a rejection by another entrypoint', (w: World) => w.chain.setTx(refusedOpenLine(w, FLAGGED, { rejectedCall: { contract: BUREAU, receiveName: 'tab_bureau.openTab', parameter: new Uint8Array() } })), ['rejected by tab_bureau.openLine on this bureau']],
    ['a rejection by another contract', (w: World) => w.chain.setTx(refusedOpenLine(w, FLAGGED, { rejectedCall: { contract: { index: 1n, subindex: 0n }, receiveName: 'tab_bureau.openLine', parameter: new Uint8Array() } })), ['rejected by tab_bureau.openLine on this bureau']],
    ['a rejection that is not a contract rejection', (w: World) => w.chain.setTx(refusedOpenLine(w, FLAGGED, { rejectReason: 'OutOfEnergy', rejectCode: null, rejectedCall: null })), ['rejected by tab_bureau.openLine on this bureau', 'rejected with code -7316 (Flagged)']],
  ])('fails %s', async (_name, tamper, checks) => {
    const w = makeWorld();
    ownerStanding(w, standing({ openDefaults: 1, flagUntil: 1_795_100_000_000n }));
    tamper(w);
    const r = await verifyTx(w.ctx, REJECTED, { kind: 'openLine', expect: { rejectCode: FLAGGED } });
    expect(r.ok).toBe(false);
    expect(failed(r)).toEqual(checks);
  });

  it('fails a Flagged refusal when the owner was not flagged at the block before', async () => {
    for (const s of [standing(), standing({ openDefaults: 1, flagUntil: 1_795_000_000_000n }), standing({ openDefaults: 0, flagUntil: 1_795_100_000_000n })]) {
      const w = makeWorld();
      w.chain.setTx(refusedOpenLine(w));
      ownerStanding(w, s);
      expect(failed(await verifyTx(w.ctx, REJECTED, { kind: 'openLine', expect: { rejectCode: FLAGGED } }))).toEqual(['the line owner’s standing key was flagged at the block before']);
    }
  });

  it('fails an expected rejection that is missing or not finalized', async () => {
    const w = makeWorld();
    expect(failed(await verifyTx(w.ctx, txHash('nothing'), { kind: 'openLine', expect: { rejectCode: FLAGGED } }))).toEqual(['transaction is finalized']);
  });
});

describe('ladder steps', () => {
  const capStepped = (lineId: bigint, k: number): Uint8Array => encodeBureauEvent({ type: 'CapStepped', lineId, k });

  /** The world's settlement, with a CapStepped event and the owner's standing after it. */
  function stepped(w: World, event: Uint8Array | null, k: number): void {
    w.patchTx(w.hashes.settle, (tx) => ({ ...tx, calls: tx.calls.map((c) => ({ ...c, events: event === null ? c.events : [...c.events, event] })) }));
    w.chain.setView('standingOf', encodeStandingOfParams({ kind: 'account', account: accountAddressFromBase58(OWNER) }), encodeStanding(standing({ k })), blockHash(40));
  }

  it('passes a settlement that stepped the line as expected, and one that did not', async () => {
    const w = makeWorld();
    stepped(w, capStepped(3n, 1), 1);
    const r = await verifyTx(w.ctx, w.hashes.settle, { kind: 'settleTab', expect: { capStepped: true } });
    expect(failed(r)).toEqual([]);
    expect(r.facts['cap step']).toBe('line 3 to k = 1');
    const w2 = makeWorld();
    stepped(w2, null, 0);
    expect(failed(await verifyTx(w2.ctx, w2.hashes.settle, { kind: 'settleTab', expect: { capStepped: false } }))).toEqual([]);
  });

  it('fails a missing, unexpected, misplaced or miscounted step', async () => {
    const w = makeWorld();
    stepped(w, null, 0);
    expect(failed(await verifyTx(w.ctx, w.hashes.settle, { kind: 'settleTab', expect: { capStepped: true } }))).toEqual(['logged CapStepped for the tab’s line']);
    const w2 = makeWorld();
    stepped(w2, capStepped(3n, 1), 1);
    expect(failed(await verifyTx(w2.ctx, w2.hashes.settle, { kind: 'settleTab', expect: { capStepped: false } }))).toEqual(['logged no CapStepped']);
    const w3 = makeWorld();
    stepped(w3, capStepped(4n, 1), 1);
    expect(failed(await verifyTx(w3.ctx, w3.hashes.settle, { kind: 'settleTab', expect: { capStepped: true } }))).toEqual(['logged CapStepped for the tab’s line']);
    const w4 = makeWorld();
    stepped(w4, capStepped(3n, 2), 1);
    expect(failed(await verifyTx(w4.ctx, w4.hashes.settle, { kind: 'settleTab', expect: { capStepped: true } }))).toEqual(['CapStepped.k = the standing key’s k after the block']);
  });
});

describe('DRP-1 anchors', () => {
  const ROOT = toHex(sha256(utf8('pack root')));
  const DRP = txHash('drp anchor');
  const payload = (root: string, prefix = 'OTDRP1'): Uint8Array => concatBytes(ascii(prefix), fromHex(root, 32));

  function anchored(w: World, data: Uint8Array, sender = ANCHOR): void {
    const found = w.chain.txs.get(w.hashes.vra);
    if (found?.status !== 'finalized') throw new Error('no anchor');
    w.chain.setTx({ ...found.tx, hash: DRP, sender, registeredData: data });
  }

  it('infers anchorDRP from the OTDRP1 payload and checks it against the expected root', async () => {
    const w = makeWorld();
    anchored(w, payload(ROOT));
    const found = w.chain.txs.get(DRP);
    if (found?.status !== 'finalized') throw new Error('x');
    expect(inferKind(found.tx)).toBe('anchorDRP');
    const r = await verifyTx(w.ctx, DRP);
    expect(failed(r)).toEqual([]);
    expect(r.facts.kind).toBe('anchorDRP');
    expect(r.facts['DRP-1 root']).toBe(ROOT);
    expect(failed(await verifyTx(w.ctx, DRP, { kind: 'anchorDRP', expect: { drpRoot: ROOT, sender: ANCHOR } }))).toEqual([]);
  });

  it('fails another root, payload or sender', async () => {
    const w = makeWorld();
    anchored(w, payload(ROOT));
    expect(failed(await verifyTx(w.ctx, DRP, { kind: 'anchorDRP', expect: { drpRoot: toHex(sha256(utf8('other'))) } }))).toEqual(['anchors the expected DRP-1 root']);
    const w2 = makeWorld();
    anchored(w2, payload(ROOT, 'OTSTD1'));
    expect(failed(await verifyTx(w2.ctx, DRP, { kind: 'anchorDRP', expect: { drpRoot: ROOT } }))).toEqual(['payload is "OTDRP1" ‖ a 32-byte root', 'anchors the expected DRP-1 root']);
    const w3 = makeWorld();
    anchored(w3, payload(ROOT), account('somebody'));
    expect(failed(await verifyTx(w3.ctx, DRP, { kind: 'anchorDRP' }))).toEqual(['sent by a DRP-1 anchor account']);
  });

  it('accepts a DRP-1 anchor from any account in drpAnchorAccounts, and only those', async () => {
    const w = makeWorld();
    anchored(w, payload(ROOT), account('bureau-drp'));
    const listed = { ...w.ctx, drpAnchorAccounts: [ANCHOR, account('bureau-drp')] };
    expect(failed(await verifyTx(listed, DRP, { kind: 'anchorDRP', expect: { drpRoot: ROOT } }))).toEqual([]);
    const other = { ...w.ctx, drpAnchorAccounts: [ANCHOR] };
    expect(failed(await verifyTx(other, DRP, { kind: 'anchorDRP' }))).toEqual(['sent by a DRP-1 anchor account']);
    // Without a list, only the verifier's anchor account sends DRP-1 anchors (the earlier rule).
    expect(failed(await verifyTx(w.ctx, DRP, { kind: 'anchorDRP' }))).toEqual(['sent by a DRP-1 anchor account']);
  });
});

describe('bundle expectations', () => {
  it('accepts and checks rejectCode, capStepped, drpRoot and the anchorDRP kind in a bundle', async () => {
    const w = makeWorld();
    w.chain.setTx(refusedOpenLine(w));
    ownerStanding(w, standing({ openDefaults: 1, flagUntil: 1_795_100_000_000n }));
    const root = toHex(sha256(utf8('pack root')));
    const found = w.chain.txs.get(w.hashes.vra);
    if (found?.status !== 'finalized') throw new Error('no anchor');
    w.chain.setTx({ ...found.tx, hash: txHash('drp'), registeredData: concatBytes(ascii('OTDRP1'), fromHex(root, 32)) });
    w.chain.setView('standingOf', encodeStandingOfParams({ kind: 'account', account: accountAddressFromBase58(OWNER) }), encodeStanding(standing()), blockHash(40));
    const base = w.bundle();
    const bundle = parseEvidenceBundle(
      utf8(
        JSON.stringify({
          ...base,
          transactions: [
            ...base.transactions.map((t) => (t.hash === w.hashes.settle ? { ...t, expect: { ...t.expect, capStepped: false } } : t)),
            { hash: REJECTED, kind: 'openLine', expect: { sender: OWNER, rejectCode: FLAGGED } },
            { hash: txHash('drp'), kind: 'anchorDRP', expect: { drpRoot: root } },
          ],
        }),
      ),
    );
    const r = await verifyDemo(w.ctx, bundle);
    expect(failed(r)).toEqual([]);
  });

  it.each([
    ['a fractional reject code', { rejectCode: -7316.5 }],
    ['a reject code out of i32 range', { rejectCode: -(2 ** 31) - 1 }],
    ['a reject code as text', { rejectCode: '-7316' }],
    ['capStepped as text', { capStepped: 'yes' }],
    ['an uppercase DRP root', { drpRoot: 'AB'.repeat(32) }],
  ])('refuses %s', (_name, expectation) => {
    const w = makeWorld();
    const b = { ...w.bundle(), transactions: [{ hash: 'ab'.repeat(32), kind: 'openLine', expect: expectation }] };
    expect(() => parseEvidenceBundle(utf8(JSON.stringify(b)))).toThrow(expect.objectContaining({ code: 'bad_bundle' }));
  });
});

describe('txRecordOf of a rejected contract call', () => {
  it('keeps the rejected entrypoint, contract and parameter', () => {
    const summary = {
      type: TransactionSummaryType.AccountTransaction,
      index: 0n,
      energyCost: Energy.create(1n),
      hash: TransactionHash.fromHexString('ab'.repeat(32)),
      cost: 7n,
      sender: AccountAddress.fromBase58(OWNER),
      transactionType: TransactionKindString.Failed,
      rejectReason: {
        tag: RejectReasonTag.RejectedReceive,
        rejectReason: FLAGGED,
        contractAddress: ContractAddress.create(13064n, 0n),
        receiveName: ReceiveName.fromString('tab_bureau.openLine'),
        parameter: Parameter.fromHexString('0a0b'),
      },
    } as unknown as BlockItemSummary;
    const r = txRecordOf(summary, { hash: 'ab'.repeat(32), blockHash: 'cd'.repeat(32), blockHeight: 9n, parentBlock: 'ef'.repeat(32), blockTime: 5n });
    expect(r).toMatchObject({ ok: false, rejectCode: FLAGGED, rejectReason: 'RejectedReceive', rejectedCall: { contract: { index: 13064n, subindex: 0n }, receiveName: 'tab_bureau.openLine' } });
    expect(toHex(r.rejectedCall?.parameter ?? new Uint8Array())).toBe('0a0b');
  });
});
