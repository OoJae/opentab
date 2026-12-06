/**
 * `verify tx` of a reportDefault applies the contract's rules (contracts/tab_bureau/src/contract.rs
 * `report_default`, rules.rs `proven_total`), not narrower ones of its own:
 *
 * - a voucher counts for every cycle from the tab's opening to the end of the reported cycle, both
 *   ends included, so a later cycle's report may carry an earlier cycle's lane heads (the
 *   contract's tests/review_fixes.rs reports cycle 3 with a voucher of cycle 1);
 * - proven = Σ over the tab's lanes of max(recorded, acked), capped at settled total + limit, and
 *   it must exceed the settled total and what earlier reports proved, before the block;
 * - after the block the tab is Defaulted with exactly that reported total;
 * - the block comes no earlier than the cycle's report window opens, and a report sent by anyone
 *   but the seller's owner or wallet carries the seller's signed ReportV1.
 */
import {
  accountAddressFromBase58,
  contractAddress,
  decodeSellerOfResult,
  ed25519KeyId,
  ed25519PublicKey,
  ed25519Sign,
  encodeBureauEvent,
  encodeReportDefaultParams,
  encodeReportV1,
  encodeSellerOfParams,
  encodeSellerOfResult,
  encodeTabOfParams,
  encodeTabOfResult,
  encodeVoucherV1,
  type TabView,
  toHex,
  type VoucherV1,
  vouchersHash,
} from '@opentab/codec';
import { describe, expect, it } from 'vitest';
import type { Report } from '../src/report.js';
import { verifyTx } from '../src/verify/tx.js';
import { account, blockHash, BUYER_SEED, GENESIS, makeWorld, reportOpensAt, reportVoucher, SELLER_SEED, seed } from './world.js';

const CCD = 1_000_000n;
const MINUTE = 60_000n;
const HOUR = 3_600_000n;

type World = ReturnType<typeof makeWorld>;
type Signed = { voucher: VoucherV1; sig: Uint8Array };

function failed(r: Report): string[] {
  return [...r.checks.filter((c) => !c.ok).map((c) => c.name), ...r.children.flatMap(failed)];
}

/**
 * Re-encodes the world's reportDefault (block 50) and sets the tab before (block 49) and after it.
 * The block comes 10 s after the cycle's report window opened, unless `blockTime` says otherwise.
 */
function report(w: World, o: { cycle?: number; vouchers: Signed[]; before?: TabView; after?: TabView; reportSig?: Uint8Array | null; blockTime?: bigint }): void {
  const cycle = o.cycle ?? 0;
  const parameter = encodeReportDefaultParams({ tabId: w.tabId, cycle, vouchers: o.vouchers, reportSig: o.reportSig ?? null });
  const event = encodeBureauEvent({ type: 'DefaultReported', tabId: w.tabId, evidenceHash: vouchersHash(o.vouchers) });
  const blockTime = o.blockTime ?? reportOpensAt(o.before ?? w.tabAfter, cycle) + 10_000n;
  w.patchTx(w.hashes.report, (tx) => ({ ...tx, blockTime, calls: [{ ...tx.calls[0]!, parameter, events: [event] }] }));
  if (o.before !== undefined) w.chain.setView('tabOf', encodeTabOfParams(w.tabId), encodeTabOfResult(o.before), blockHash(49));
  if (o.after !== undefined) w.chain.setView('tabOf', encodeTabOfParams(w.tabId), encodeTabOfResult(o.after), blockHash(50));
}

const defaulted = (tab: TabView, reportedTotal: bigint): TabView => ({ ...tab, status: 'Defaulted', reportedTotal });
const lanes = (...cumulative: bigint[]): TabView['lanes'] => [0, 1, 2, 3].map((i) => ({ seq: cumulative[i] === undefined || cumulative[i] === 0n ? 0n : 2n, chargedCumulative: cumulative[i] ?? 0n }));

describe('verify tx: a reportDefault, by the contract’s rules', () => {
  it('passes the world’s report, which proves 11 CCD against 8 settled', async () => {
    const w = makeWorld();
    const r = await verifyTx(w.ctx, w.hashes.report);
    expect(failed(r)).toEqual([]);
    expect(r.facts['proven by the buyer’s own vouchers']).toBe('11.000000 CCD');
  });

  it('passes a later cycle’s report carrying an earlier cycle’s voucher, after a cure (review_fixes.rs, a_cure_restarts_the_sellers_report_window)', async () => {
    // Cycle 0: 1 CCD used, then a 99 CCD voucher in cycle 1's grace; cycle 0 reported (1 CCD) and
    // cured by settling 1 CCD. The seller then reports cycle 3 with the 99 CCD voucher of cycle 1.
    const w = makeWorld();
    const t0 = w.tabBefore.openedAt;
    const v2 = reportVoucher(w.tabId, 0, 50n, 99n * CCD, t0 + HOUR + 5n * MINUTE);
    const before: TabView = { ...w.tabAfter, lanes: lanes(1n * CCD), settledTotal: 1n * CCD, reportedTotal: 1n * CCD, status: 'Active', lastSettledCycle: 3, curedAt: t0 + 3n * HOUR + 20n * MINUTE };
    report(w, { cycle: 3, vouchers: [v2], before, after: defaulted(before, 99n * CCD) });
    const r = await verifyTx(w.ctx, w.hashes.report);
    expect(failed(r)).toEqual([]);
    expect(r.checks.map((c) => c.name)).toContain('voucher 1 (lane 0, seq 50) issued between the tab’s opening and the end of cycle 3');
    expect(r.facts).toMatchObject({ cycle: '3', 'proven by the buyer’s own vouchers': '99.000000 CCD', 'tab status before': 'Active', 'tab status after': 'Defaulted' });
  });

  it('passes later-cycle evidence added to a tab already Defaulted (review_fixes.rs, defaulted_tab_takes_later_cycle_evidence)', async () => {
    const w = makeWorld();
    const t0 = w.tabBefore.openedAt;
    const v2 = reportVoucher(w.tabId, 0, 50n, 99n * CCD, t0 + HOUR + 5n * MINUTE);
    const before: TabView = { ...w.tabBefore, status: 'Defaulted', reportedTotal: 1n * CCD };
    report(w, { cycle: 1, vouchers: [v2], before, after: defaulted(before, 99n * CCD) });
    const r = await verifyTx(w.ctx, w.hashes.report);
    expect(failed(r)).toEqual([]);
    expect(r.facts['tab status before']).toBe('Defaulted');
    // The same evidence again proves nothing new: NoDebt.
    const again = makeWorld();
    const after = defaulted(before, 99n * CCD);
    report(again, { cycle: 1, vouchers: [v2], before: after, after });
    expect(failed(await verifyTx(again.ctx, again.hashes.report))).toEqual(['proves more than the settled total and than earlier reports, before the block']);
  });

  it('takes the window ends as the contract does: the tab’s opening and the end of the reported cycle, both included', async () => {
    const at = async (issuedAt: (w: World) => bigint): Promise<string[]> => {
      const w = makeWorld();
      const v = reportVoucher(w.tabId, 0, 5n, 9n * CCD, issuedAt(w));
      report(w, { vouchers: [v], after: defaulted(w.tabAfter, 12n * CCD) });
      return failed(await verifyTx(w.ctx, w.hashes.report));
    };
    const end = (w: World): bigint => w.tabBefore.openedAt + w.tabBefore.cycleMs;
    expect(await at((w) => w.tabBefore.openedAt)).toEqual([]);
    expect(await at(end)).toEqual([]);
    expect(await at((w) => end(w) + 1n)).toEqual(['voucher 1 (lane 0, seq 5) issued between the tab’s opening and the end of cycle 0']);
    expect(await at((w) => w.tabBefore.openedAt - 1n)).toEqual(['voucher 1 (lane 0, seq 5) issued between the tab’s opening and the end of cycle 0']);
  });

  it('counts each lane at the larger of its recorded total and the voucher’s acked total, and every lane the vouchers leave out', async () => {
    // Lane 0's voucher acks 2 CCD, under the 5 CCD the settlement recorded; lane 1's acks 4 CCD over 3.
    const w = makeWorld();
    report(w, {
      vouchers: [reportVoucher(w.tabId, 0, 2n, 2n * CCD, 1_795_000_300_000n), reportVoucher(w.tabId, 1, 4n, 4n * CCD, 1_795_000_301_000n)],
      after: defaulted(w.tabAfter, 9n * CCD),
    });
    const r = await verifyTx(w.ctx, w.hashes.report);
    expect(failed(r)).toEqual([]);
    expect(r.facts['proven by the buyer’s own vouchers']).toBe('9.000000 CCD');
    // The vouchers' own sum (6 CCD) is not what the contract recorded.
    const sum = makeWorld();
    report(sum, { vouchers: [reportVoucher(sum.tabId, 0, 2n, 2n * CCD, 1_795_000_300_000n), reportVoucher(sum.tabId, 1, 4n, 4n * CCD, 1_795_000_301_000n)], after: defaulted(sum.tabAfter, 6n * CCD) });
    expect(failed(await verifyTx(sum.ctx, sum.hashes.report))).toEqual(['the tab is Defaulted after the block, its reported total = proven']);
  });

  it('caps what is proven at the settled total plus the tab limit', async () => {
    const w = makeWorld();
    report(w, { vouchers: [reportVoucher(w.tabId, 0, 9n, 500n * CCD, 1_795_000_300_000n)], after: defaulted(w.tabAfter, 108n * CCD) });
    const r = await verifyTx(w.ctx, w.hashes.report);
    expect(failed(r)).toEqual([]);
    expect(r.facts['proven by the buyer’s own vouchers']).toBe('108.000000 CCD');
    expect(r.checks.find((c) => c.name.startsWith('proves more'))?.detail).toMatch(/^proven 108\.000000 CCD \(capped at settled total \+ limit\); settled 8\.000000 CCD/);
  });

  it.each([
    ['vouchers that prove no more than was settled (NoDebt)', (w: World) => report(w, { vouchers: [reportVoucher(w.tabId, 0, 3n, 5n * CCD, 1_795_000_300_000n), reportVoucher(w.tabId, 1, 2n, 3n * CCD, 1_795_000_301_000n)] }), 'proves more than the settled total and than earlier reports, before the block'],
    ['vouchers that prove no more than an earlier report', (w: World) => w.chain.setView('tabOf', encodeTabOfParams(w.tabId), encodeTabOfResult({ ...w.tabAfter, reportedTotal: 11n * CCD }), blockHash(49)), 'proves more than the settled total and than earlier reports, before the block'],
    ['a reported total after the block other than proven', (w: World) => w.chain.setView('tabOf', encodeTabOfParams(w.tabId), encodeTabOfResult(defaulted(w.tabAfter, 4n * CCD)), blockHash(50)), 'the tab is Defaulted after the block, its reported total = proven'],
    ['a tab left Active after the block', (w: World) => w.chain.setView('tabOf', encodeTabOfParams(w.tabId), encodeTabOfResult({ ...w.tabAfter, reportedTotal: w.proven }), blockHash(50)), 'the tab is Defaulted after the block, its reported total = proven'],
    ['a tab Closed before the block', (w: World) => w.chain.setView('tabOf', encodeTabOfParams(w.tabId), encodeTabOfResult({ ...w.tabAfter, status: 'Closed' }), blockHash(49)), 'the tab was not Closed before the block'],
    ['vouchers out of lane order', (w: World) => report(w, { vouchers: [...w.reportVouchers].reverse() }), 'vouchers are on increasing lanes below the tab’s lane count'],
    ['a voucher on a lane the tab does not have', (w: World) => report(w, { vouchers: [reportVoucher(w.tabId, 4, 1n, 20n * CCD, 1_795_000_300_000n)] }), 'vouchers are on increasing lanes below the tab’s lane count'],
    ['no tab before the block', (w: World) => w.chain.views.delete(`tabOf:${toHex(encodeTabOfParams(w.tabId))}:${blockHash(49)}`), 'the tab and its line exist before and after'],
  ])('fails %s', async (_name, tamper, check) => {
    const w = makeWorld();
    tamper(w);
    const r = await verifyTx(w.ctx, w.hashes.report);
    expect(r.ok).toBe(false);
    expect(failed(r)).toContain(check);
  });

  it('fails a report sent before the cycle’s report window opened (end of the cycle, plus grace and settle window)', async () => {
    const at = async (blockTime: (opens: bigint) => bigint): Promise<string[]> => {
      const w = makeWorld();
      report(w, { vouchers: w.reportVouchers, blockTime: blockTime(reportOpensAt(w.tabAfter, 0)) });
      return failed(await verifyTx(w.ctx, w.hashes.report));
    };
    expect(await at((opens) => opens)).toEqual([]);
    expect(await at((opens) => opens - 1n)).toEqual(['the report window of cycle 0 had opened by the block']);
  });

  it('takes a report from another account only with the seller’s signed ReportV1, as the contract does', async () => {
    /** The world's report, sent by a stranger with `sig` (the vouchers and cycle unchanged). */
    const sentBy = async (sig: (w: World) => Uint8Array | null): Promise<{ failed: string[]; r: Report }> => {
      const w = makeWorld();
      report(w, { vouchers: w.reportVouchers, reportSig: sig(w) });
      w.patchTx(w.hashes.report, (tx) => ({ ...tx, sender: account('stranger') }));
      const r = await verifyTx(w.ctx, w.hashes.report);
      return { failed: failed(r), r };
    };
    const signed = (w: World, patch: { cycle?: number; issuedAt?: bigint } = {}): Uint8Array =>
      ed25519Sign(
        encodeReportV1({ genesis: GENESIS, bureau: w.ctx.bureau, tabId: w.tabId, cycle: patch.cycle ?? 0, vouchersHash: vouchersHash(w.reportVouchers), issuedAt: patch.issuedAt ?? w.tabAfter.openedAt + w.tabAfter.cycleMs }),
        SELLER_SEED,
      );
    const ok = await sentBy((w) => signed(w));
    expect(ok.failed).toEqual([]);
    expect(ok.r.facts['reported by']).toBe(`another account, ${account('stranger')} (on the seller’s signed report)`);
    const CHECK = 'sent by the seller side, or carries the seller’s signed report';
    expect((await sentBy(() => null)).failed).toEqual([CHECK]);
    // Signed by another key, for another cycle, or issued at another time than the cycle's end.
    expect((await sentBy((w) => ed25519Sign(encodeReportV1({ genesis: GENESIS, bureau: w.ctx.bureau, tabId: w.tabId, cycle: 0, vouchersHash: vouchersHash(w.reportVouchers), issuedAt: w.tabAfter.openedAt + w.tabAfter.cycleMs }), BUYER_SEED))).failed).toEqual([CHECK]);
    expect((await sentBy((w) => signed(w, { cycle: 1 }))).failed).toEqual([CHECK]);
    expect((await sentBy((w) => signed(w, { issuedAt: w.tabAfter.openedAt + w.tabAfter.cycleMs - 1n }))).failed).toEqual([CHECK]);
    // The seller's own accounts need no signature.
    const w = makeWorld();
    expect((await verifyTx(w.ctx, w.hashes.report)).facts['reported by']).toBe('the seller owner');
  });

  it('checks a stranger’s ReportV1 with the key the contract does: the seller’s current key while its record keeps the tab’s seller owner, else the tab’s snapshot key', async () => {
    // rules.rs seller_key_for: the seller rotated its session key (sellerOf at the block before
    // names another key), and either kept its owner or the token's seller record changed hands.
    const ROTATED_SEED = seed('rotated seller session');
    const CHECK = 'sent by the seller side, or carries the seller’s signed report';
    const run = async (owner: 'kept' | 'changed', signer: Uint8Array): Promise<string[]> => {
      const w = makeWorld();
      const params = encodeSellerOfParams(w.tabAfter.sellerToken);
      const seller = decodeSellerOfResult(await w.chain.bureauView('sellerOf', params, blockHash(49)));
      if (seller === null) throw new Error('the world has no seller');
      const rotated = { ...seller, sessionKey: ed25519KeyId(ed25519PublicKey(ROTATED_SEED)), ...(owner === 'changed' ? { owner: accountAddressFromBase58(account('new seller owner')) } : {}) };
      w.chain.setView('sellerOf', params, encodeSellerOfResult(rotated), blockHash(49));
      const signed = encodeReportV1({ genesis: GENESIS, bureau: w.ctx.bureau, tabId: w.tabId, cycle: 0, vouchersHash: vouchersHash(w.reportVouchers), issuedAt: w.tabAfter.openedAt + w.tabAfter.cycleMs });
      report(w, { vouchers: w.reportVouchers, reportSig: ed25519Sign(signed, signer) });
      w.patchTx(w.hashes.report, (tx) => ({ ...tx, sender: account('stranger') }));
      return failed(await verifyTx(w.ctx, w.hashes.report));
    };
    expect(await run('kept', ROTATED_SEED)).toEqual([]);
    expect(await run('kept', SELLER_SEED)).toEqual([CHECK]);
    expect(await run('changed', SELLER_SEED)).toEqual([]);
    expect(await run('changed', ROTATED_SEED)).toEqual([CHECK]);
  });

  it('fails a voucher for another bureau or another tab, even one the line key signed', async () => {
    for (const patch of [{ bureau: contractAddress(9n, 0n) }, { tabId: 8n }]) {
      const w = makeWorld();
      const voucher: VoucherV1 = { ...w.reportVouchers[0]!.voucher, ...patch };
      report(w, { vouchers: [{ voucher, sig: ed25519Sign(encodeVoucherV1(voucher), BUYER_SEED) }, w.reportVouchers[1]!] });
      expect(failed(await verifyTx(w.ctx, w.hashes.report)), JSON.stringify(Object.keys(patch))).toContain('voucher 1 (lane 0, seq 5) names this network, bureau and tab');
    }
  });
});
