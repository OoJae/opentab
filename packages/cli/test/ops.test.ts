/**
 * The verify kit on the bureau's housekeeping and review calls: closeLine, raiseLimit,
 * pruneExpired, clearFlag and resolveDefault, each re-derived from its parameter and the views at
 * the block before and at its block, on the fake chain of world.ts. Every key is TEST-ONLY.
 */
import {
  accountAddressFromBase58,
  encodeBureauEvent,
  encodeClearFlagParams,
  encodeCloseLineParams,
  encodeLimitV1,
  encodeLineOfParams,
  encodeLineOfResult,
  encodePruneExpiredParams,
  encodeRaiseLimitParams,
  encodeResolveDefaultParams,
  encodeStanding,
  encodeStandingOfParams,
  encodeTabOfParams,
  encodeTabOfResult,
  ed25519Sign,
  type LimitV1,
  type Standing,
  type StandingKey,
  sha256,
  utf8,
} from '@opentab/codec';
import { describe, expect, it } from 'vitest';
import { parseEvidenceBundle } from '../src/bundle.js';
import type { Report } from '../src/report.js';
import type { ContractCall, TxRecord } from '../src/verify/chain.js';
import { prunedStanding } from '../src/verify/ops.js';
import { inferKind, verifyTx } from '../src/verify/tx.js';
import { account, BUREAU, blockHash, GENESIS, makeWorld, OWNER, SELLER_OWNER, SELLER_SEED, seed, txHash, type World } from './world.js';

const CCD = 1_000_000n;
const ADMIN = account('admin');
const ZERO: Standing = { k: 0, openLimits: 0n, openDefaults: 0, flagUntil: 0n, defaultsTotal: 0, onTimeCycles: 0 };
const OWNER_KEY: StandingKey = { kind: 'account', account: accountAddressFromBase58(OWNER) };
const EVIDENCE = sha256(utf8('review decision record'));

const timeOf = (height: number): bigint => 1_795_000_000_000n + BigInt(height) * 1000n;

function failed(r: Report): string[] {
  return [...r.checks.filter((c) => !c.ok).map((c) => c.name), ...r.children.flatMap(failed)];
}

/** A finalized bureau call at `height` (the same shape as world.ts's transactions). */
function bureauTx(hash: string, height: number, sender: string, entrypoint: string, parameter: Uint8Array, events: Uint8Array[]): TxRecord {
  const c: ContractCall = { contract: BUREAU, receiveName: `tab_bureau.${entrypoint}`, amount: 0n, parameter, events };
  return {
    hash,
    blockHash: blockHash(height),
    blockHeight: BigInt(height),
    parentBlock: blockHash(height - 1),
    blockTime: timeOf(height),
    type: 'update',
    sender,
    sponsor: null,
    costMicroCcd: 1000n,
    ok: true,
    rejectReason: null,
    rejectCode: null,
    calls: [c],
    interruptedEvents: [],
    transfers: [],
    accountTransfer: null,
    registeredData: null,
  };
}

function setStanding(w: World, key: StandingKey, s: Standing, height: number): void {
  w.chain.setView('standingOf', encodeStandingOfParams(key), encodeStanding(s), blockHash(height));
}

/** raiseLimit of tab 7 from 100 to 150 CCD at block 60, signed by `signer` (default: the pinned seller key). */
function raiseWorld(o: { signer?: Uint8Array; limitAfter?: bigint; expiry?: bigint; events?: Uint8Array[] } = {}): { w: World; hash: string; limit: LimitV1 } {
  const w = makeWorld();
  const limit: LimitV1 = { genesis: GENESIS, bureau: BUREAU, tabId: w.tabId, newLimit: 150n * CCD, nonce: 4n, expiry: o.expiry ?? timeOf(60) + 600_000n };
  const sellerSig = ed25519Sign(encodeLimitV1(limit), o.signer ?? SELLER_SEED);
  const hash = txHash('raiseLimit');
  w.chain.setTx(bureauTx(hash, 60, SELLER_OWNER, 'raiseLimit', encodeRaiseLimitParams({ tabId: w.tabId, limit, sellerSig }), o.events ?? []));
  w.chain.setView('tabOf', encodeTabOfParams(w.tabId), encodeTabOfResult(w.tabAfter), blockHash(59));
  w.chain.setView('tabOf', encodeTabOfParams(w.tabId), encodeTabOfResult({ ...w.tabAfter, limit: o.limitAfter ?? limit.newLimit }), blockHash(60));
  w.chain.setView('lineOf', encodeLineOfParams(w.lineId), encodeLineOfResult(w.line), blockHash(59));
  w.chain.setView('lineOf', encodeLineOfParams(w.lineId), encodeLineOfResult({ ...w.line, openTotal: w.line.openTotal + 50n * CCD }), blockHash(60));
  return { w, hash, limit };
}

describe('raiseLimit', () => {
  it('passes: a grant signed by the pinned key, the tab and line raised by exactly the grant, no event', async () => {
    const { w, hash } = raiseWorld();
    const r = await verifyTx(w.ctx, hash, { kind: 'raiseLimit' });
    expect(failed(r)).toEqual([]);
    expect(r.facts).toMatchObject({ kind: 'raiseLimit', tab: '7', limit: '100.000000 CCD -> 150.000000 CCD' });
    // Without a bundle entry the kind comes from the entrypoint.
    const found = await w.chain.transaction(hash);
    expect(found.status === 'finalized' && inferKind(found.tx)).toBe('raiseLimit');
  });

  it('fails a grant signed by another key, an expired grant, a limit that did not move to new_limit, and a logged event', async () => {
    const other = raiseWorld({ signer: seed('someone else') });
    expect(failed(await verifyTx(other.w.ctx, other.hash, { kind: 'raiseLimit' }))).toEqual(['signed by the seller’s pinned session key']);
    const late = raiseWorld({ expiry: timeOf(60) });
    expect(failed(await verifyTx(late.w.ctx, late.hash, { kind: 'raiseLimit' }))).toEqual(['LimitV1 had not expired at the block']);
    const wrong = raiseWorld({ limitAfter: 120n * CCD });
    expect(failed(await verifyTx(wrong.w.ctx, wrong.hash, { kind: 'raiseLimit' }))).toEqual(['the limit rose to exactly new_limit']);
    const noisy = raiseWorld({ events: [encodeBureauEvent({ type: 'TabClosed', tabId: 7n })] });
    expect(failed(await verifyTx(noisy.w.ctx, noisy.hash, { kind: 'raiseLimit' }))).toEqual(['logged no bureau event']);
  });
});

describe('closeLine', () => {
  function closeWorld(sender = OWNER, releasedTo = 0n): { w: World; hash: string } {
    const w = makeWorld();
    const hash = txHash('closeLine');
    const emptyLine = { ...w.line, openTotal: 0n, openTabs: [] };
    w.chain.setTx(bureauTx(hash, 70, sender, 'closeLine', encodeCloseLineParams(w.lineId), [encodeBureauEvent({ type: 'LineClosed', lineId: w.lineId })]));
    w.chain.setView('lineOf', encodeLineOfParams(w.lineId), encodeLineOfResult(emptyLine), blockHash(69));
    w.chain.setView('lineOf', encodeLineOfParams(w.lineId), encodeLineOfResult({ ...emptyLine, status: 'Closed' }), blockHash(70));
    setStanding(w, OWNER_KEY, { ...ZERO, openLimits: 400n * CCD }, 69);
    setStanding(w, OWNER_KEY, { ...ZERO, openLimits: releasedTo }, 70);
    return { w, hash };
  }

  it('passes: sent by the owner, LineClosed, Closed after, the whole unused limit released', async () => {
    const { w, hash } = closeWorld();
    const r = await verifyTx(w.ctx, hash, { kind: 'closeLine', expect: { lineId: '3', sender: OWNER } });
    expect(failed(r)).toEqual([]);
    expect(r.facts).toMatchObject({ 'released from the standing key': '400.000000 CCD', 'tabs closed': 'none' });
  });

  it('fails another sender, and a release that does not match the line', async () => {
    const other = closeWorld(account('stranger'));
    expect(failed(await verifyTx(other.w.ctx, other.hash, { kind: 'closeLine' }))).toEqual(['sent by the line’s owner']);
    const short = closeWorld(OWNER, 100n * CCD);
    expect(failed(await verifyTx(short.w.ctx, short.hash, { kind: 'closeLine' }))).toEqual(['the owner’s standing released the line’s unused limit']);
  });
});

describe('pruneExpired', () => {
  const block = 80;
  const now = timeOf(block);
  const subject: StandingKey = { kind: 'subject', subjectKey: sha256(utf8('subject')) };
  const busy: StandingKey = { kind: 'account', account: accountAddressFromBase58(account('busy owner')) };
  const before = {
    owner: { ...ZERO, defaultsTotal: 1, flagUntil: now - 1n },
    subject: { ...ZERO, k: 2, defaultsTotal: 1, flagUntil: now - 1n },
    busy: { ...ZERO, openLimits: 5n * CCD, defaultsTotal: 1, flagUntil: now - 1n },
  };

  it('applies the rule per key: delete, keep earned steps, skip a key with something open', () => {
    expect(prunedStanding(before.owner, now)).toEqual({ effect: 'delete', after: ZERO });
    expect(prunedStanding(before.subject, now)).toEqual({ effect: 'clear_default', after: { ...before.subject, flagUntil: 0n, defaultsTotal: 0 } });
    expect(prunedStanding(before.busy, now)).toEqual({ effect: 'skip', after: before.busy });
    expect(prunedStanding({ ...before.owner, flagUntil: now + 1n }, now).effect).toBe('skip');
  });

  function pruneWorld(busyAfter: Standing = before.busy): { w: World; hash: string } {
    const w = makeWorld();
    const hash = txHash('pruneExpired');
    w.chain.setTx(bureauTx(hash, block, account('anyone'), 'pruneExpired', encodePruneExpiredParams([OWNER_KEY, subject, busy]), []));
    setStanding(w, OWNER_KEY, before.owner, block - 1);
    setStanding(w, OWNER_KEY, ZERO, block);
    setStanding(w, subject, before.subject, block - 1);
    setStanding(w, subject, { ...before.subject, flagUntil: 0n, defaultsTotal: 0 }, block);
    setStanding(w, busy, before.busy, block - 1);
    setStanding(w, busy, busyAfter, block);
    return { w, hash };
  }

  it('passes when every record after the block is what the rule makes of it', async () => {
    const { w, hash } = pruneWorld();
    const r = await verifyTx(w.ctx, hash, { kind: 'pruneExpired' });
    expect(failed(r)).toEqual([]);
    expect(r.facts).toMatchObject({ keys: '3', deleted: '1', 'default fields zeroed': '1', skipped: '1' });
  });

  it('fails when a skipped key changed', async () => {
    const { w, hash } = pruneWorld(ZERO);
    expect(failed(await verifyTx(w.ctx, hash, { kind: 'pruneExpired' }))).toEqual([`${account('busy owner')}: left as it was`]);
  });
});

describe('clearFlag and resolveDefault', () => {
  function clearWorld(sender = ADMIN, evidence = EVIDENCE): { w: World; hash: string } {
    const w = makeWorld();
    const hash = txHash('clearFlag');
    w.chain.setTx(bureauTx(hash, 90, sender, 'clearFlag', encodeClearFlagParams({ key: OWNER_KEY, evidenceHash: EVIDENCE }), [encodeBureauEvent({ type: 'FlagCleared', evidenceHash: evidence })]));
    setStanding(w, OWNER_KEY, { ...ZERO, openDefaults: 1, defaultsTotal: 1, flagUntil: timeOf(90) + 86_400_000n }, 89);
    setStanding(w, OWNER_KEY, { ...ZERO, openDefaults: 1, defaultsTotal: 1, flagUntil: timeOf(90) }, 90);
    return { w, hash };
  }

  it('clearFlag passes from the admin with the evidence hash, and the key is no longer flagged', async () => {
    const { w, hash } = clearWorld();
    const r = await verifyTx(w.ctx, hash, { kind: 'clearFlag', expect: { sender: ADMIN } });
    expect(failed(r)).toEqual([]);
    expect(r.facts).toMatchObject({ 'flagged before': 'true', 'open defaults (unchanged by clearFlag)': '1' });
  });

  it('clearFlag fails from another account or with another evidence hash', async () => {
    const other = clearWorld(account('stranger'));
    expect(failed(await verifyTx(other.w.ctx, other.hash, { kind: 'clearFlag' }))).toEqual(['sent by the bureau’s admin']);
    const swapped = clearWorld(ADMIN, sha256(utf8('another record')));
    expect(failed(await verifyTx(swapped.w.ctx, swapped.hash, { kind: 'clearFlag' }))).toEqual(['logged FlagCleared with the evidence hash']);
  });

  function resolveWorld(events?: Uint8Array[]): { w: World; hash: string } {
    const w = makeWorld();
    const hash = txHash('resolveDefault');
    const logged = events ?? [encodeBureauEvent({ type: 'DefaultCured', tabId: w.tabId }), encodeBureauEvent({ type: 'FlagCleared', evidenceHash: EVIDENCE })];
    w.chain.setTx(bureauTx(hash, 95, ADMIN, 'resolveDefault', encodeResolveDefaultParams({ tabId: w.tabId, evidenceHash: EVIDENCE }), logged));
    w.chain.setView('tabOf', encodeTabOfParams(w.tabId), encodeTabOfResult({ ...w.tabAfter, status: 'Defaulted', reportedTotal: 8n * CCD }), blockHash(94));
    w.chain.setView('tabOf', encodeTabOfParams(w.tabId), encodeTabOfResult({ ...w.tabAfter, status: 'Active', reportedTotal: 8n * CCD, curedAt: timeOf(95) }), blockHash(95));
    return { w, hash };
  }

  it('resolveDefault passes: DefaultCured then FlagCleared, Defaulted before and Active after', async () => {
    const { w, hash } = resolveWorld();
    const r = await verifyTx(w.ctx, hash, { kind: 'resolveDefault', expect: { tabId: '7' } });
    expect(failed(r)).toEqual([]);
    expect(r.facts).toMatchObject({ 'reported total (kept)': '8.000000 CCD' });
  });

  it('resolveDefault fails when the events come in another order', async () => {
    const { w, hash } = resolveWorld([encodeBureauEvent({ type: 'FlagCleared', evidenceHash: EVIDENCE }), encodeBureauEvent({ type: 'DefaultCured', tabId: 7n })]);
    expect(failed(await verifyTx(w.ctx, hash, { kind: 'resolveDefault' }))).toEqual(['logged DefaultCured for the tab, then FlagCleared with the evidence hash']);
  });
});

describe('bundles', () => {
  it('accept the new kinds', () => {
    const w = makeWorld();
    const b = { ...w.bundle(), transactions: ['raiseLimit', 'pruneExpired', 'clearFlag', 'resolveDefault'].map((kind, i) => ({ hash: txHash(`k${i}`), kind })) };
    expect(parseEvidenceBundle(utf8(JSON.stringify(b))).transactions.map((t) => t.kind)).toEqual(['raiseLimit', 'pruneExpired', 'clearFlag', 'resolveDefault']);
  });
});
