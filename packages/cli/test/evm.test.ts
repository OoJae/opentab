/**
 * A line that pins an EVM session key (`eip155:<chain id>`, compressed secp256k1, spec §1.2): the
 * verify kit checks the buyer's signatures (the openTab agreement, the closes, the default report's
 * vouchers, the receipt log's vouchers) in the scheme the line's key id names, EIP-191 personal_sign
 * over the exact message bytes, and an ed25519 line's as before. Every signature of the seller stays
 * ed25519. The key is the TEST-ONLY one of spec/vectors.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  agreementHash,
  contractAddress,
  decodeLineOfResult,
  decodeOpenTabParams,
  decodeReportDefaultParams,
  decodeSettleTabParams,
  encodeBureauEvent,
  encodeCloseVoucherV1,
  encodeExternalKeyId,
  encodeLineOfParams,
  encodeLineOfResult,
  encodeOpenTabParams,
  encodeReportDefaultParams,
  encodeSettleTabParams,
  encodeTabAgreementV1,
  encodeTabOfParams,
  encodeTabOfResult,
  encodeVoucherV1,
  fromHex,
  secp256k1KeyId,
  secp256k1PublicKey,
  secp256k1SignEip191,
  type TabView,
  toHex,
  utf8,
  type VoucherV1,
  vouchersHash,
} from '@opentab/codec';
import { describe, expect, it } from 'vitest';
import { parseReceiptLog, type ReceiptLog } from '../src/bundle.js';
import type { Report } from '../src/report.js';
import { verifyDemo } from '../src/verify/demo.js';
import { verifyLine } from '../src/verify/line.js';
import { verifyReceipts } from '../src/verify/receipts.js';
import { verifySettlement } from '../src/verify/settlement.js';
import { verifyTab } from '../src/verify/tab.js';
import { verifyTx } from '../src/verify/tx.js';
import { blockHash, type BuyerKey, ED25519_BUYER, EVM_BUYER, EVM_KEY_ID, GENESIS, makeWorld, reportOpensAt, reportVoucher, type World } from './world.js';

const CCD = 1_000_000n;
const VECTORS = path.resolve(import.meta.dirname, '../../../spec/vectors');
interface ContractType {
  name: string;
  bytes: string;
  hash?: string;
}
const contractTypes = JSON.parse(readFileSync(path.join(VECTORS, 'contract-types.json'), 'utf8')) as ContractType[];
const entry = (prefix: string): ContractType => {
  const e = contractTypes.find((c) => c.name.startsWith(prefix));
  if (e === undefined) throw new Error(`contract-types.json has no ${prefix}`);
  return e;
};
const EVM_ADDRESS = (JSON.parse(readFileSync(path.join(VECTORS, 'VoucherV1.json'), 'utf8')) as { evm: { address: string } }[])[0]!.evm.address;

const SCHEME_CHECK = 'the session key is a buyer session key (ed25519, or EVM secp256k1)';
const TAB_SIG = 'buyer signed with the line’s pinned session key';
const CLOSE_SIG = 'close signed by the line’s pinned session key';

/** Another EVM key on the same chain, for signatures the line did not pin. */
const OTHER_EVM_SECRET = fromHex('11'.repeat(32), 32);
const OTHER_EVM: BuyerKey = { keyId: secp256k1KeyId(secp256k1PublicKey(OTHER_EVM_SECRET)), sign: (m) => secp256k1SignEip191(m, OTHER_EVM_SECRET) };

function failed(r: Report): string[] {
  return [...r.checks.filter((c) => !c.ok).map((c) => c.name), ...r.children.flatMap(failed)];
}
const check = (r: Report, name: string): Report['checks'][number] | undefined => r.checks.find((c) => c.name === name);

/** The world's openTab with the agreement signed again by `by`. */
function signTabBy(w: World, by: BuyerKey): void {
  w.patchTx(w.hashes.openTab, (tx) => ({
    ...tx,
    calls: tx.calls.map((c) => {
      const p = decodeOpenTabParams(c.parameter);
      return { ...c, parameter: encodeOpenTabParams({ ...p, buyerSig: by.sign(encodeTabAgreementV1(p.agreement)) }) };
    }),
  }));
}

/** The world's settlement with the close signed again by `by`. */
function signCloseBy(w: World, by: BuyerKey): void {
  w.patchTx(w.hashes.settle, (tx) => ({
    ...tx,
    calls: tx.calls.map((c) => {
      const p = decodeSettleTabParams(c.parameter);
      return { ...c, parameter: encodeSettleTabParams({ ...p, buyerSig: by.sign(encodeCloseVoucherV1(p.close)) }) };
    }),
  }));
}

/** The world's reportDefault (block 50) with these vouchers, its evidence hash to match, and the tab after it. */
function report(w: World, vouchers: { voucher: VoucherV1; sig: Uint8Array }[], after?: TabView): void {
  w.patchTx(w.hashes.report, (tx) => {
    const p = decodeReportDefaultParams(tx.calls[0]!.parameter);
    const event = encodeBureauEvent({ type: 'DefaultReported', tabId: w.tabId, evidenceHash: vouchersHash(vouchers) });
    return { ...tx, calls: [{ ...tx.calls[0]!, parameter: encodeReportDefaultParams({ ...p, vouchers }), events: [event] }] };
  });
  if (after !== undefined) w.chain.setView('tabOf', encodeTabOfParams(w.tabId), encodeTabOfResult(after), blockHash(50));
}

/** The receipt log with every voucher signed again by `by`. */
function signLogBy(log: ReceiptLog, by: BuyerKey): ReceiptLog {
  return { ...log, calls: log.calls.map((c) => ({ ...c, voucherSig: toHex(by.sign(fromHex(c.voucher))) })) };
}

const parseLog = (log: unknown): ReceiptLog => parseReceiptLog(utf8(JSON.stringify(log)));

describe('verify: a line that pins an EVM session key', () => {
  it('passes the whole evidence bundle of a buyer with an EVM key', async () => {
    const w = makeWorld({ buyer: 'evm' });
    expect(w.buyer.keyId).toEqual(EVM_KEY_ID);
    const r = await verifyDemo(w.ctx, w.bundle());
    expect(failed(r)).toEqual([]);
    expect(r.facts.passed).toBe('13 of 13');
  });

  it('names the key, its hash and its EIP-55 address in the line', async () => {
    const w = makeWorld({ buyer: 'evm' });
    const r = await verifyLine(w.ctx, w.lineId, w.hashes.openLine);
    expect(failed(r)).toEqual([]);
    expect(check(r, SCHEME_CHECK)).toEqual({ name: SCHEME_CHECK, ok: true, detail: 'EVM secp256k1 (eip155:84532), signing with EIP-191 personal_sign' });
    expect(r.facts).toMatchObject({
      'session key': `eip155:84532 / secp256k1-compressed / ${toHex(EVM_KEY_ID.publicKey)}`,
      'session key hash': entry('ExternalKeyId/evm session key').hash,
      'session key address (EIP-55)': EVM_ADDRESS,
    });
    expect(EVM_ADDRESS).toBe('0xd672c4C476B0FA5d73611f714B4767871c95C647');
    // An ed25519 line has no address.
    const ed = makeWorld();
    const r0 = await verifyLine(ed.ctx, ed.lineId, ed.hashes.openLine);
    expect(check(r0, SCHEME_CHECK)?.detail).toBe('ed25519 (ccdtab:session-v1)');
    expect(r0.facts['session key']).toBe(`ccdtab:session-v1 / ed25519 / ${toHex(ED25519_BUYER.keyId.publicKey)}`);
    expect(r0.facts).not.toHaveProperty(['session key address (EIP-55)']);
  });

  it('checks the agreement, the close, the report’s vouchers and the receipts in the key’s scheme', async () => {
    const w = makeWorld({ buyer: 'evm' });
    const tab = await verifyTab(w.ctx, w.tabId, w.hashes.openTab);
    expect(check(tab, TAB_SIG)?.ok).toBe(true);
    expect(check(await verifySettlement(w.ctx, w.hashes.settle), CLOSE_SIG)?.ok).toBe(true);
    const rep = await verifyTx(w.ctx, w.hashes.report);
    expect(failed(rep)).toEqual([]);
    expect(rep.checks.filter((c) => c.name.endsWith('signed by the line’s session key')).map((c) => c.ok)).toEqual([true, true]);
    expect(rep.facts['proven by the buyer’s own vouchers']).toBe('11.000000 CCD');
    // EVM signatures are 64 bytes r ‖ s, as ed25519's: the report carries them as they are.
    const found = w.chain.txs.get(w.hashes.report);
    if (found?.status !== 'finalized') throw new Error('no report');
    const p = decodeReportDefaultParams(found.tx.calls[0]!.parameter);
    expect(p.vouchers.map((v) => v.sig)).toEqual(w.reportVouchers.map((v) => v.sig));
    expect(p.vouchers.every((v) => v.sig.length === 64)).toBe(true);
    expect(failed(await verifyReceipts(w.receipts, null, GENESIS))).toEqual([]);
    expect(failed(await verifyReceipts(w.receipts, w.ctx, GENESIS))).toEqual([]);
  });

  it.each([
    ['an ed25519 signature on an EVM line', 'evm' as const, ED25519_BUYER],
    ['an EVM signature on an ed25519 line', 'ed25519' as const, EVM_BUYER],
    ['a signature by another EVM key on an EVM line', 'evm' as const, OTHER_EVM],
  ])('fails %s: agreement, close, report vouchers and receipts', async (_name, buyer, by) => {
    const w = makeWorld({ buyer });
    signTabBy(w, by);
    expect(failed(await verifyTab(w.ctx, w.tabId, w.hashes.openTab))).toEqual([TAB_SIG]);
    signCloseBy(w, by);
    expect(failed(await verifySettlement(w.ctx, w.hashes.settle))).toEqual([CLOSE_SIG]);
    report(
      w,
      w.reportVouchers.map(({ voucher }) => ({ voucher, sig: by.sign(encodeVoucherV1(voucher)) })),
    );
    expect(failed(await verifyTx(w.ctx, w.hashes.report))).toEqual(['voucher 1 (lane 0, seq 5) signed by the line’s session key', 'voucher 2 (lane 1, seq 4) signed by the line’s session key']);
    const forged = await verifyReceipts(signLogBy(w.receipts, by), null, GENESIS);
    expect(forged.ok).toBe(false);
    expect(forged.checks.filter((c) => c.name === 'call').every((c) => /voucher signature does not verify with the buyer key/.test(c.detail ?? ''))).toBe(true);
  });

  it('keeps the contract’s reportDefault rules with EVM vouchers: the window and max(recorded, acked) per lane', async () => {
    const w = makeWorld({ buyer: 'evm' });
    // Lane 0's voucher acks 2 CCD, under the 5 CCD the settlement recorded; lane 1's acks 4 CCD over 3.
    report(w, [reportVoucher(w.tabId, 0, 2n, 2n * CCD, 1_795_000_300_000n, EVM_BUYER), reportVoucher(w.tabId, 1, 4n, 4n * CCD, 1_795_000_301_000n, EVM_BUYER)], { ...w.tabAfter, status: 'Defaulted', reportedTotal: 9n * CCD });
    const r = await verifyTx(w.ctx, w.hashes.report);
    expect(failed(r)).toEqual([]);
    expect(r.facts['proven by the buyer’s own vouchers']).toBe('9.000000 CCD');
    // A voucher issued after the reported cycle fails the window alone: its signature still verifies.
    const late = makeWorld({ buyer: 'evm' });
    const end = late.tabBefore.openedAt + late.tabBefore.cycleMs;
    report(late, [reportVoucher(late.tabId, 0, 5n, 9n * CCD, end + 1n, EVM_BUYER)], { ...late.tabAfter, status: 'Defaulted', reportedTotal: 12n * CCD });
    expect(failed(await verifyTx(late.ctx, late.hashes.report))).toEqual(['voucher 1 (lane 0, seq 5) issued between the tab’s opening and the end of cycle 0']);
    expect(reportOpensAt(late.tabAfter, 0)).toBeGreaterThan(end);
  });

  it('verifies the contract-types EVM openTab against its EVM line, as the contract stores them', async () => {
    // OpenTabParams/evm and Option<Line>/Some, EVM of spec/vectors/contract-types.json, on their
    // bureau <13042,0>; the seller signed with the ReceiptV1/1 key of spec/vectors.
    const w = makeWorld();
    const bureau = contractAddress(13042n, 0n);
    const bytes = fromHex(entry('OpenTabParams/evm').bytes);
    const { agreement: a } = decodeOpenTabParams(bytes);
    const sellerKey = fromHex((JSON.parse(readFileSync(path.join(VECTORS, 'ReceiptV1.json'), 'utf8')) as { public_key: string }[])[0]!.public_key, 32);
    const { bureauHistory: _history, ...rest } = w.ctx;
    const ctx = { ...rest, bureau };
    w.patchTx(w.hashes.openTab, (tx) => ({
      ...tx,
      calls: [{ contract: bureau, receiveName: 'tab_bureau.openTab', amount: 0n, parameter: bytes, events: [encodeBureauEvent({ type: 'TabOpened', tabId: 0n, lineId: a.lineId, sellerToken: a.sellerToken })] }],
    }));
    w.chain.setView('lineOf', encodeLineOfParams(a.lineId), fromHex(entry('Option<Line>/Some, EVM session key').bytes), blockHash(30));
    const tab: TabView = { ...w.tabBefore, lineId: a.lineId, sellerToken: a.sellerToken, sellerWallet: a.sellerWallet, sellerKey, limit: a.limit, cycleMs: a.cycleMs, graceMs: a.graceMs, maxLanes: a.maxLanes, agreementHash: agreementHash(a) };
    w.chain.setView('tabOf', encodeTabOfParams(0n), encodeTabOfResult(tab), blockHash(30));
    const r = await verifyTab(ctx, 0n, w.hashes.openTab);
    expect(failed(r)).toEqual([]);
    expect(check(r, TAB_SIG)?.ok).toBe(true);
    // The same agreement on a line that pins an ed25519 key fails the buyer signature alone.
    const line = decodeLineOfResult(fromHex(entry('Option<Line>/Some, EVM session key').bytes))!;
    expect(line.sessionKey).toEqual(EVM_KEY_ID);
    w.chain.setView('lineOf', encodeLineOfParams(a.lineId), encodeLineOfResult({ ...line, sessionKey: ED25519_BUYER.keyId }), blockHash(30));
    expect(failed(await verifyTab(ctx, 0n, w.hashes.openTab))).toEqual([TAB_SIG]);
  });
});

describe('the receipt log of an EVM key', () => {
  it('carries the whole key id with the 33-byte public key', () => {
    const w = makeWorld({ buyer: 'evm' });
    expect(w.receipts.buyerKey).toBe(toHex(EVM_KEY_ID.publicKey));
    expect(w.receipts.buyerKeyId).toBe(toHex(encodeExternalKeyId(EVM_KEY_ID)));
    expect(parseLog(w.receipts)).toEqual(w.receipts);
    // An ed25519 log may name its key id too, or not.
    const ed = makeWorld();
    expect(ed.receipts.buyerKeyId).toBeUndefined();
    expect(parseLog({ ...ed.receipts, buyerKeyId: toHex(encodeExternalKeyId(ED25519_BUYER.keyId)) }).buyerKeyId).toBeDefined();
  });

  it.each([
    ['no key id with a 33-byte key', (log: ReceiptLog) => ({ ...log, buyerKeyId: undefined }), /buyerKeyId an EVM buyer key needs its whole key id/],
    ['a key id of another public key', (log: ReceiptLog) => ({ ...log, buyerKeyId: toHex(encodeExternalKeyId(OTHER_EVM.keyId)) }), /names another public key than buyerKey/],
    ['a key id that does not decode', (log: ReceiptLog) => ({ ...log, buyerKeyId: '00' }), /not a serialized ExternalKeyId/],
    ['a key id that is no buyer session key', (log: ReceiptLog) => ({ ...log, buyerKeyId: toHex(encodeExternalKeyId({ ...EVM_KEY_ID, namespace: 'eip155:084532' })) }), /not a buyer session key \(eip155:084532 \/ secp256k1-compressed\)/],
    ['a 33-byte key that is not compressed secp256k1', (log: ReceiptLog) => ({ ...log, buyerKey: `04${log.buyerKey.slice(2)}` }), /buyerKey 32 bytes \(ed25519\) or 33 bytes/],
  ])('refuses %s', (_name, change, why) => {
    const w = makeWorld({ buyer: 'evm' });
    expect(() => parseLog(change(w.receipts))).toThrow(why);
  });

  it('matches the whole key id to the line’s on chain: another key, or the same key on another chain, fails', async () => {
    const w = makeWorld({ buyer: 'evm' });
    const other = { ...signLogBy(w.receipts, OTHER_EVM), buyerKey: toHex(OTHER_EVM.keyId.publicKey), buyerKeyId: toHex(encodeExternalKeyId(OTHER_EVM.keyId)) };
    expect(failed(await verifyReceipts(parseLog(other), null, GENESIS))).toEqual([]);
    expect(failed(await verifyReceipts(parseLog(other), w.ctx, GENESIS))).toEqual(['buyer key is the line’s pinned session key']);
    const mainnet = { ...w.receipts, buyerKeyId: toHex(encodeExternalKeyId({ ...EVM_KEY_ID, namespace: 'eip155:1' })) };
    expect(failed(await verifyReceipts(parseLog(mainnet), null, GENESIS))).toEqual([]);
    expect(failed(await verifyReceipts(parseLog(mainnet), w.ctx, GENESIS))).toEqual(['buyer key is the line’s pinned session key']);
  });
});
