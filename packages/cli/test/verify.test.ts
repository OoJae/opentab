import {
  accountAddressFromBase58,
  attestationHash,
  type ConsentAttestationV1,
  decodeOpenLineParams,
  decodeOpenTabParams,
  decodeSettleTabParams,
  ed25519PublicKey,
  ed25519Sign,
  encodeBureauEvent,
  encodeCis8004Event,
  encodeConsentAttestationV1,
  encodeInitParams,
  encodeLineOfParams,
  encodeLineOfResult,
  encodeOpenLineParams,
  encodeOpenTabParams,
  encodeSettleTabParams,
  encodeTabAgreementV1,
  encodeTabOfParams,
  encodeTabOfResult,
  fromHex,
  lineCommitment,
  termsHash,
  TESTNET_CIS8,
  TESTNET_CIS8004,
  type ContractAddress,
  utf8,
} from '@opentab/codec';
import { describe, expect, it } from 'vitest';
import { type EvidenceBundle, parseEvidenceBundle } from '../src/bundle.js';
import { renderReport, type Report } from '../src/report.js';
import { verifyDemo } from '../src/verify/demo.js';
import { ANCHOR_FACTS, IDENTITY_BINDING, verifyLine } from '../src/verify/line.js';
import { verifyReceipts } from '../src/verify/receipts.js';
import { verifySettlement } from '../src/verify/settlement.js';
import { verifyTab } from '../src/verify/tab.js';
import { inferKind, verifyTx } from '../src/verify/tx.js';
import type { ContractCall } from '../src/verify/chain.js';
import { account, ATTESTOR_SEED, BUYER_SEED, BUYER_WALLET, blockHash, cborAnchor, CI_ATTESTOR_SEED, GENESIS, makeWorld, SELLER_OWNER, SELLER_SEED, SELLER_WALLET, seed, txHash } from './world.js';

function failed(r: Report): string[] {
  return [...r.checks.filter((c) => !c.ok).map((c) => c.name), ...r.children.flatMap(failed)];
}

describe('verify settlement', () => {
  it('passes a real settlement and reports what it moved', async () => {
    const w = makeWorld();
    const r = await verifySettlement(w.ctx, w.hashes.settle);
    expect(failed(r)).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.facts).toMatchObject({ tab: '7', cycle: '0', 'on time': 'true', acked: 'true', 'seller wallet (snapshot)': SELLER_WALLET, sender: BUYER_WALLET, 'close total': '8.000000 CCD' });
  });

  it.each([
    ['an amount other than what is due', (w: ReturnType<typeof makeWorld>) => w.patchTx(w.hashes.settle, (tx) => ({ ...tx, calls: tx.calls.map((c) => ({ ...c, amount: c.amount - 1n })) })), 'attached amount = total − settled total before'],
    ['a transfer to another wallet', (w: ReturnType<typeof makeWorld>) => w.patchTx(w.hashes.settle, (tx) => ({ ...tx, transfers: [{ ...tx.transfers[0]!, to: account('thief') }] })), 'exactly the amount went to the snapshot seller wallet'],
    ['two transfers', (w: ReturnType<typeof makeWorld>) => w.patchTx(w.hashes.settle, (tx) => ({ ...tx, transfers: [...tx.transfers, tx.transfers[0]!] })), 'exactly the amount went to the snapshot seller wallet'],
    ['CCD left in the bureau', (w: ReturnType<typeof makeWorld>) => w.chain.balances.set(`13064:${blockHash(40)}`, 1n), 'bureau holds 0 CCD after the block'],
    ['no TabSettled event', (w: ReturnType<typeof makeWorld>) => w.patchTx(w.hashes.settle, (tx) => ({ ...tx, calls: tx.calls.map((c) => ({ ...c, events: [] })) })), 'logged TabSettled for the tab and cycle'],
    ['an unacked TabSettled although the ack verifies', (w: ReturnType<typeof makeWorld>) => w.patchTx(w.hashes.settle, (tx) => ({ ...tx, calls: tx.calls.map((c) => ({ ...c, events: [Uint8Array.of(4, 7, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0)] })) })), 'TabSettled.acked matches the seller’s CloseAck signature'],
    ['a settled total that does not move', (w: ReturnType<typeof makeWorld>) => w.chain.setView('tabOf', encodeTabOfParams(7n), encodeTabOfResult(w.tabBefore), blockHash(40)), 'settled total after = close total'],
  ])('fails %s', async (_name, tamper, check) => {
    const w = makeWorld();
    tamper(w);
    const r = await verifySettlement(w.ctx, w.hashes.settle);
    expect(r.ok).toBe(false);
    expect(failed(r)).toContain(check);
  });

  it('reports who sent it without failing another sender: the contract accepts a settleTab from any account', async () => {
    const w = makeWorld();
    expect((await verifySettlement(w.ctx, w.hashes.settle)).facts['sent by']).toBe('the buyer wallet');
    w.patchTx(w.hashes.settle, (tx) => ({ ...tx, sender: account('stranger') }));
    const r = await verifySettlement(w.ctx, w.hashes.settle);
    expect(failed(r)).toEqual([]);
    expect(r.facts['sent by']).toBe('another account (the contract accepts a settleTab from any sender)');
    expect(r.facts.sender).toBe(account('stranger'));
  });

  it('fails a close not signed by the line key', async () => {
    const w = makeWorld();
    w.patchTx(w.hashes.settle, (tx) => {
      const c = tx.calls[0]!;
      const p = decodeSettleTabParams(c.parameter);
      return { ...tx, calls: [{ ...c, parameter: encodeSettleTabParams({ ...p, buyerSig: p.ackSig ?? new Uint8Array(64) }) }] };
    });
    expect(failed(await verifySettlement(w.ctx, w.hashes.settle))).toContain('close signed by the line’s pinned session key');
  });

  it('stops at a transaction that is missing, pending, rejected or another call', async () => {
    const w = makeWorld();
    expect(failed(await verifySettlement(w.ctx, txHash('nothing')))).toEqual(['settleTab is finalized']);
    w.chain.txs.set(txHash('pending'), { status: 'committed' });
    expect(failed(await verifySettlement(w.ctx, txHash('pending')))).toEqual(['settleTab is finalized']);
    w.patchTx(w.hashes.settle, (tx) => ({ ...tx, ok: false, rejectReason: 'RejectedReceive', rejectCode: -7325 }));
    expect(failed(await verifySettlement(w.ctx, w.hashes.settle))).toEqual(['settleTab succeeded']);
    expect(failed(await verifySettlement(w.ctx, w.hashes.openTab))).toEqual(['calls tab_bureau.settleTab on this bureau']);
    expect(failed(await verifySettlement(w.ctx, 'not-a-hash'))).toEqual(['settleTab hash is well formed']);
  });

  it('fails an undecodable parameter without throwing', async () => {
    const w = makeWorld();
    w.patchTx(w.hashes.settle, (tx) => ({ ...tx, calls: tx.calls.map((c) => ({ ...c, parameter: Uint8Array.of(1, 2, 3) })) }));
    expect(failed(await verifySettlement(w.ctx, w.hashes.settle))).toEqual(['settleTab parameter decodes']);
  });
});

describe('verify line', () => {
  it('passes the line, its attestation and its anchors', async () => {
    const w = makeWorld();
    const r = await verifyLine(w.ctx, w.lineId, w.hashes.openLine);
    expect(failed(r)).toEqual([]);
    expect(r.facts).toMatchObject({ attestor: 'production attestor', tier: 'T0', 'line limit': '400.000000 CCD' });
  });

  it('fails an attestor that is not allow-listed and flags a CI attestor', async () => {
    const w = makeWorld();
    w.chain.setView('config', new Uint8Array(), encodeInitParams({ ...w.config, attestors: [ed25519PublicKey(seed('other'))], ciAttestors: [] }));
    expect(failed(await verifyLine(w.ctx, w.lineId, w.hashes.openLine))).toContain('attestor is allow-listed in the bureau config');
    const w2 = makeWorld();
    w2.chain.setView('config', new Uint8Array(), encodeInitParams({ ...w2.config, attestors: [], ciAttestors: [w2.config.attestors[0]!] }));
    const r = await verifyLine(w2.ctx, w2.lineId, w2.hashes.openLine);
    expect(r.facts.attestor).toMatch(/CI attestor/);
    expect(failed(r)).toEqual(['stored CI flag matches the attestor']);
    expect(ed25519PublicKey(CI_ATTESTOR_SEED)).toHaveLength(32);
  });

  it.each([
    ['an anchor from another account', (w: ReturnType<typeof makeWorld>) => w.patchTx(w.hashes.vra, (tx) => ({ ...tx, sender: account('someone') })), 'CCDVRA sent by the verifier’s anchor account'],
    ['an anchor of the wrong type', (w: ReturnType<typeof makeWorld>) => w.patchTx(w.hashes.vaa, (tx) => ({ ...tx, registeredData: cborAnchor('CCDVRA', new Uint8Array(32)) })), 'CCDVAA payload decodes'],
    ['an anchor after the line', (w: ReturnType<typeof makeWorld>) => w.patchTx(w.hashes.vra, (tx) => ({ ...tx, blockHeight: 99n })), 'CCDVRA finalized before the line'],
    ['an anchor that is not RegisterData', (w: ReturnType<typeof makeWorld>) => w.patchTx(w.hashes.vaa, (tx) => ({ ...tx, type: 'transfer', registeredData: null })), 'CCDVAA is a RegisterData'],
    ['a missing anchor', (w: ReturnType<typeof makeWorld>) => w.chain.txs.delete(w.hashes.vra), 'CCDVRA is finalized'],
    ['a LineOpened commitment that does not bind the terms', (w: ReturnType<typeof makeWorld>) => w.patchTx(w.hashes.openLine, (tx) => ({ ...tx, calls: tx.calls.map((c) => ({ ...c, events: [Uint8Array.of(2, 3, 0, 0, 0, 0, 0, 0, 0, ...new Uint8Array(32))] })) })), 'commitment = H(terms_hash ‖ H(attestation))'],
    ['another sender than the owner', (w: ReturnType<typeof makeWorld>) => w.patchTx(w.hashes.openLine, (tx) => ({ ...tx, sender: account('x') })), 'sent by the owner the terms name'],
  ])('fails %s', async (_name, tamper, check) => {
    const w = makeWorld();
    tamper(w);
    expect(failed(await verifyLine(w.ctx, w.lineId, w.hashes.openLine))).toContain(check);
  });

  it('fails a line id the transaction did not open', async () => {
    const w = makeWorld();
    expect(failed(await verifyLine(w.ctx, 4n, w.hashes.openLine))).toEqual(expect.arrayContaining(['logged LineOpened for this line']));
  });

  /** Re-signs the world's line with no anchors (zero vra_tx and vaa_tx), by the CI or the production attestor. */
  function withoutAnchors(w: ReturnType<typeof makeWorld>, attestorSeed: Uint8Array, ci: boolean): void {
    const attestation: ConsentAttestationV1 = { ...w.attestation, vraTx: new Uint8Array(32), vaaTx: new Uint8Array(32) };
    const parameter = encodeOpenLineParams({
      terms: w.terms,
      sessionKey: w.line.sessionKey,
      attestation,
      attestorKey: ed25519PublicKey(attestorSeed),
      attestationSig: ed25519Sign(encodeConsentAttestationV1(attestation), attestorSeed),
    });
    const event = encodeBureauEvent({ type: 'LineOpened', lineId: w.lineId, commitment: lineCommitment(termsHash(w.terms), attestationHash(attestation)) });
    w.patchTx(w.hashes.openLine, (tx) => ({ ...tx, calls: tx.calls.map((c) => ({ ...c, parameter, events: [event] })) }));
    w.chain.setView('lineOf', encodeLineOfParams(w.lineId), encodeLineOfResult({ ...w.line, ci }));
  }

  it('passes a CI line that anchors no identity proof, and says so', async () => {
    const w = makeWorld();
    withoutAnchors(w, CI_ATTESTOR_SEED, true);
    const r = await verifyLine(w.ctx, w.lineId, w.hashes.openLine);
    expect(failed(r)).toEqual([]);
    expect(r.facts.attestor).toMatch(/CI attestor/);
    expect(r.facts['identity proof']).toMatch(/none anchored.*CI line/);
  });

  it('still requires the anchors of a line attested by the production attestor', async () => {
    const w = makeWorld();
    withoutAnchors(w, ATTESTOR_SEED, false);
    expect(failed(await verifyLine(w.ctx, w.lineId, w.hashes.openLine))).toEqual(expect.arrayContaining(['CCDVRA is finalized', 'CCDVAA is finalized']));
  });

  it('requires the anchors of a CI line that names them', async () => {
    const w = makeWorld();
    w.chain.setView('config', new Uint8Array(), encodeInitParams({ ...w.config, attestors: [], ciAttestors: [w.config.attestors[0]!] }));
    w.chain.setView('lineOf', encodeLineOfParams(w.lineId), encodeLineOfResult({ ...w.line, ci: true }));
    w.chain.txs.delete(w.hashes.vaa);
    expect(failed(await verifyLine(w.ctx, w.lineId, w.hashes.openLine))).toEqual(['CCDVAA is finalized']);
  });
});

describe('verify tab', () => {
  it('passes the tab and its settlement', async () => {
    const w = makeWorld();
    const r = await verifyTab(w.ctx, w.tabId, w.hashes.openTab, [w.hashes.settle]);
    expect(failed(r)).toEqual([]);
    expect(r.children).toHaveLength(1);
    expect(r.facts['seller wallet (snapshot)']).toBe(SELLER_WALLET);
  });

  it('verifies its settlements at once, reporting them in the order given', async () => {
    const w = makeWorld();
    let inFlight = 0;
    let most = 0;
    const real = w.chain.transaction.bind(w.chain);
    w.chain.transaction = async (hash: string) => {
      inFlight++;
      most = Math.max(most, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      return real(hash);
    };
    const list = [w.hashes.settle, w.hashes.openLine, w.hashes.settle];
    const r = await verifyTab(w.ctx, w.tabId, w.hashes.openTab, list);
    expect(most).toBeGreaterThan(1);
    expect(r.children.map((c) => c.subject)).toEqual(list.map((h) => `settlement ${h}`));
    expect(failed(r)).toContain(`settlement ${w.hashes.openLine.slice(0, 12)}… is for this tab`);
    expect(r.children[0]!.ok && r.children[2]!.ok).toBe(true);
  });

  it('fails a seller signature by another key and a settlement of another tab', async () => {
    const w = makeWorld();
    w.chain.setView('tabOf', encodeTabOfParams(7n), encodeTabOfResult({ ...w.tabBefore, sellerKey: ed25519PublicKey(seed('rotated')) }), blockHash(30));
    const r = await verifyTab(w.ctx, w.tabId, w.hashes.openTab, [w.hashes.openLine]);
    expect(failed(r)).toEqual(expect.arrayContaining(['seller signed with the key the tab snapshotted', `settlement ${w.hashes.openLine.slice(0, 12)}… is for this tab`]));
    expect(ed25519PublicKey(SELLER_SEED)).not.toEqual(ed25519PublicKey(seed('rotated')));
  });

  it('fails an agreement the stored tab does not match', async () => {
    const w = makeWorld();
    w.chain.setView('tabOf', encodeTabOfParams(7n), encodeTabOfResult({ ...w.tabBefore, limit: 1n }), blockHash(30));
    expect(failed(await verifyTab(w.ctx, w.tabId, w.hashes.openTab))).toEqual(['stored tab matches the agreement']);
  });
});

describe('verify tx', () => {
  it('infers the kind of each transaction and checks it', async () => {
    const w = makeWorld();
    const kinds: Record<string, string> = {};
    for (const [name, hash] of Object.entries(w.hashes)) {
      const r = await verifyTx(w.ctx, hash);
      kinds[name] = r.facts.kind ?? '';
      expect(failed(r), name).toEqual([]);
    }
    expect(kinds).toEqual({
      vra: 'anchorVRA',
      vaa: 'anchorVAA',
      openLine: 'openLine',
      openTab: 'openTab',
      settle: 'settleTab',
      register: 'registerAgent',
      setWallet: 'setAgentWallet',
      bindKey: 'registerExternalKey',
      report: 'reportDefault',
      exact: 'exactPayment',
    });
  });

  it('decodes events and reports the registry facts', async () => {
    const w = makeWorld();
    const r = await verifyTx(w.ctx, w.hashes.register);
    expect(r.facts.token).toBe('77');
    expect(r.facts['event 1']).toMatch(/^CIS-8004 \{"type":"Registered","tokenId":"77"/);
    const report = await verifyTx(w.ctx, w.hashes.report);
    expect(report.facts['proven by the buyer’s own vouchers']).toBe('11.000000 CCD');
    expect(report.facts['tab status before']).toBe('Active');
    expect(report.facts['tab status after']).toBe('Defaulted');
    expect(report.facts['reported by']).toBe('the seller owner');
  });

  it('fails a wallet set to the owner, a mismatched kind, and expectations not met', async () => {
    const w = makeWorld();
    w.patchTx(w.hashes.setWallet, (tx) => ({ ...tx, sender: SELLER_WALLET }));
    expect(failed(await verifyTx(w.ctx, w.hashes.setWallet))).toEqual(['agent wallet differs from the owner (sender)']);
    expect(failed(await verifyTx(w.ctx, w.hashes.register, { kind: 'openTab' }))).toEqual(['calls tab_bureau.openTab on this bureau']);
    expect(failed(await verifyTx(w.ctx, w.hashes.exact, { kind: 'exactPayment', expect: { amountMicroCcd: '1', sender: account('x') } }))).toEqual([
      'sent by the expected account',
      'moved the expected amount',
    ]);
    expect(failed(await verifyTx(w.ctx, w.hashes.openTab, { kind: 'openTab', expect: { tabId: '8', lineId: '3' } }))).toEqual(['names the expected tab']);
  });

  it('compares an expected amount with the bureau call itself, not with the first call of the trace', async () => {
    // A node lists a transaction's calls in trace order, the outermost last: the live openTab
    // 6730e815… (e2e/runs/2026-11-20-golden-path-003024Z) reads CIS-8004.agentOf twice and
    // CIS-8.ownerOfKey twice before its tab_bureau.openTab. Give the settlement the same shape.
    const read = (receiveName: string, contract: ContractAddress): ContractCall => ({ contract, receiveName, amount: 0n, parameter: new Uint8Array(), events: [] });
    const w = makeWorld();
    w.patchTx(w.hashes.settle, (tx) => ({
      ...tx,
      calls: [read('CIS-8004.agentOf', TESTNET_CIS8004), read('CIS-8004.agentOf', TESTNET_CIS8004), read('CIS-8.ownerOfKey', TESTNET_CIS8), read('CIS-8.ownerOfKey', TESTNET_CIS8), ...tx.calls],
    }));
    const total = w.close.total.toString();
    expect(failed(await verifyTx(w.ctx, w.hashes.settle, { kind: 'settleTab', expect: { amountMicroCcd: total } }))).toEqual([]);
    expect(failed(await verifyTx(w.ctx, w.hashes.settle, { kind: 'settleTab', expect: { amountMicroCcd: '0' } }))).toEqual(['moved the expected amount']);

    // A call carrying the expected amount to another contract does not stand in for the bureau's.
    const w2 = makeWorld();
    w2.patchTx(w2.hashes.settle, (tx) => ({ ...tx, calls: [{ ...read('CIS-8004.agentOf', TESTNET_CIS8004), amount: 1n }, ...tx.calls] }));
    expect(failed(await verifyTx(w2.ctx, w2.hashes.settle, { kind: 'settleTab', expect: { amountMicroCcd: '1' } }))).toEqual(['moved the expected amount']);

    // An expected amount on a kind whose call is missing fails instead of reading another call.
    expect(failed(await verifyTx(w.ctx, w.hashes.register, { kind: 'openTab', expect: { amountMicroCcd: '0' } }))).toEqual([
      'calls tab_bureau.openTab on this bureau',
      'moved the expected amount',
    ]);
  });

  it('fails a default report with a forged voucher or another evidence hash', async () => {
    const w = makeWorld();
    w.patchTx(w.hashes.report, (tx) => ({ ...tx, calls: tx.calls.map((c) => ({ ...c, events: [Uint8Array.of(6, 7, 0, 0, 0, 0, 0, 0, 0, ...new Uint8Array(32))] })) }));
    expect(failed(await verifyTx(w.ctx, w.hashes.report))).toEqual(['DefaultReported.evidence_hash = H(the reported vouchers)']);
    const w2 = makeWorld();
    w2.patchTx(w2.hashes.report, (tx) => {
      const p = tx.calls[0]!.parameter.slice();
      p[p.length - 2] = p[p.length - 2]! ^ 0xff; // inside the last voucher's signature
      return { ...tx, calls: [{ ...tx.calls[0]!, parameter: p }] };
    });
    const r = await verifyTx(w2.ctx, w2.hashes.report);
    // The evidence hash covers the signatures too, so it no longer matches either.
    expect(failed(r)).toEqual(['DefaultReported.evidence_hash = H(the reported vouchers)', 'voucher 2 (lane 1, seq 4) signed by the line’s session key']);
  });

  it('infers other for unknown transactions', () => {
    const w = makeWorld();
    const found = w.chain.txs.get(w.hashes.exact);
    if (found?.status !== 'finalized') throw new Error('x');
    expect(inferKind({ ...found.tx, type: 'configureDelegation', accountTransfer: null })).toBe('other');
    expect(inferKind({ ...found.tx, type: 'registerData', registeredData: Uint8Array.of(1) })).toBe('other');
    expect(inferKind({ ...found.tx, type: 'deployModule' })).toBe('deployModule');
  });
});

describe('verify receipts', () => {
  it('passes every voucher and receipt, offline and against the chain', async () => {
    const w = makeWorld();
    const offline = await verifyReceipts(w.receipts, null, GENESIS);
    expect(failed(offline)).toEqual([]);
    expect(offline.facts).toMatchObject({ lanes: '2', 'receipted total': '8.000000 CCD' });
    expect(failed(await verifyReceipts(w.receipts, w.ctx, GENESIS))).toEqual([]);
  });

  it('says offline that its keys come from the log and were not matched to the chain', async () => {
    // Offline, a log signed by any pair of keys the author chose passes every rule: the report must
    // not read as if the line's and the tab's keys had signed it.
    const w = makeWorld();
    const offline = await verifyReceipts(w.receipts, null, GENESIS);
    expect(offline.ok).toBe(true);
    expect(offline.facts['keys']).toBe('taken from the log, not matched to the line and tab on chain (offline)');
    const online = await verifyReceipts(w.receipts, w.ctx, GENESIS);
    expect(online.facts['keys']).toBe('checked against the line and tab on chain (see the key checks)');
  });

  function mutate(w: ReturnType<typeof makeWorld>, i: number, patch: Partial<(typeof w.receipts.calls)[number]>) {
    return { ...w.receipts, calls: w.receipts.calls.map((c, j) => (j === i ? { ...c, ...patch } : c)) };
  }

  it.each([
    ['a voucher signature by another key', (w: ReturnType<typeof makeWorld>) => mutate(w, 0, { voucherSig: w.receipts.calls[1]!.voucherSig }), /voucher signature does not verify/],
    ['a receipt signature by another key', (w: ReturnType<typeof makeWorld>) => mutate(w, 2, { receiptSig: w.receipts.calls[0]!.receiptSig }), /receipt signature does not verify/],
    ['a receipt for another voucher', (w: ReturnType<typeof makeWorld>) => mutate(w, 0, { receipt: w.receipts.calls[1]!.receipt, receiptSig: w.receipts.calls[1]!.receiptSig }), /does not answer this voucher/],
    ['a missing call (seq gap)', (w: ReturnType<typeof makeWorld>) => ({ ...w.receipts, calls: w.receipts.calls.filter((_, j) => j !== 2) }), /seq 3, expected 2/],
    ['a request that does not match', (w: ReturnType<typeof makeWorld>) => mutate(w, 0, { request: { method: 'GET', pathAndQuery: '/v1/agents', bodyHex: '' } }), /request_hash does not match/],
    ['a response that does not match', (w: ReturnType<typeof makeWorld>) => mutate(w, 0, { responseSha256: '00'.repeat(32) }), /response_hash does not match/],
    ['bytes that do not decode', (w: ReturnType<typeof makeWorld>) => mutate(w, 0, { voucher: '00' }), /does not decode/],
  ])('fails %s', async (_name, make, detail) => {
    const w = makeWorld();
    const r = await verifyReceipts(make(w), null, GENESIS);
    expect(r.ok).toBe(false);
    expect(r.checks.filter((c) => !c.ok).map((c) => c.detail).join('\n')).toMatch(detail);
  });

  it('fails keys that are not the line’s or the tab’s, and settled lanes the receipts do not cover', async () => {
    const w = makeWorld();
    const swapped = { ...w.receipts, sellerKey: w.receipts.buyerKey };
    expect(failed(await verifyReceipts(swapped, w.ctx, GENESIS))).toEqual(expect.arrayContaining(['seller key is the tab’s seller key']));
    const short = { ...w.receipts, calls: w.receipts.calls.slice(0, 2) };
    expect(failed(await verifyReceipts(short, w.ctx, GENESIS))).toContain('every settled lane is covered by the receipts');
    expect(failed(await verifyReceipts({ ...w.receipts, genesis: '00'.repeat(32) }, null, GENESIS))).toContain('log names this network');
  });

  it('lists at most 20 problems', async () => {
    const w = makeWorld();
    const many = { ...w.receipts, calls: Array.from({ length: 30 }, () => ({ ...w.receipts.calls[0]!, voucherSig: '00'.repeat(64) })) };
    const r = await verifyReceipts(many, null, GENESIS);
    expect(r.checks.filter((c) => c.name === 'call')).toHaveLength(20);
    expect(r.checks.some((c) => c.name === 'more problems')).toBe(true);
  });
});

describe('verify demo', () => {
  it('re-checks a whole evidence bundle', async () => {
    const w = makeWorld();
    const r = await verifyDemo(w.ctx, w.bundle());
    expect(failed(r)).toEqual([]);
    expect(r.facts.passed).toBe('13 of 13');
    expect(r.checks.map((c) => c.name)).toContain('checked in under 60 s');
  });

  it('fails the bundle when one item fails, and survives a throwing check', async () => {
    const w = makeWorld();
    w.chain.balances.set(`13064:${blockHash(40)}`, 5n);
    const real = w.chain.transaction.bind(w.chain);
    w.chain.transaction = async (hash: string) => {
      if (hash === w.hashes.openLine) throw new Error('UNAVAILABLE: node went away');
      return real(hash);
    };
    const r = await verifyDemo(w.ctx, w.bundle());
    expect(r.ok).toBe(false);
    expect(r.children.some((c) => !c.ok && c.checks.some((x) => x.name === 'verifiable' && x.detail.includes('node went away')))).toBe(true);
    expect(r.children.some((c) => !c.ok && c.subject.startsWith('tx ') && failed(c).some((n) => n.includes('bureau holds 0 CCD')))).toBe(true);
  });

  it('marks what it could not check within the time limit', async () => {
    const w = makeWorld();
    let t = 0;
    const r = await verifyDemo(w.ctx, w.bundle(), { now: () => (t += 10_000), deadlineMs: 60_000, concurrency: 1 });
    expect(r.ok).toBe(false);
    expect(r.children.some((c) => c.checks.some((x) => x.detail.includes('over the 60 s limit')))).toBe(true);
    expect(failed(r)).toContain('checked in under 60 s');
  });

  it('counts the time limit from the command start (genesis check and bundle download included)', async () => {
    const w = makeWorld();
    const t = 1_000_000;
    const inTime = await verifyDemo(w.ctx, w.bundle(), { now: () => t, startedAt: t - 59_000, deadlineMs: 60_000 });
    expect(failed(inTime)).toEqual([]);
    const late = await verifyDemo(w.ctx, w.bundle(), { now: () => t, startedAt: t - 61_000, deadlineMs: 60_000 });
    expect(late.children.every((c) => c.checks.some((x) => x.detail.includes('over the 60 s limit')))).toBe(true);
    expect(failed(late)).toContain('checked in under 60 s');
    // At the limit is not under it: the node reads share that deadline and end there.
    const atLimit = await verifyDemo(w.ctx, w.bundle(), { now: () => t, startedAt: t - 60_000, deadlineMs: 60_000 });
    expect(failed(atLimit)).toEqual(['checked in under 60 s']);
  });

  it('reports how many node reads were retried, when the chain counts them', async () => {
    const w = makeWorld();
    expect((await verifyDemo(w.ctx, w.bundle())).facts['node reads retried']).toBeUndefined();
    const counting = Object.assign(Object.create(w.chain) as typeof w.chain, { retries: () => 3 });
    const r = await verifyDemo({ ...w.ctx, chain: counting }, w.bundle());
    expect(failed(r)).toEqual([]);
    expect(r.facts['node reads retried']).toBe('3');
  });

  it('reads each transaction once per run, starts the tabs first and reports in bundle order', async () => {
    const w = makeWorld();
    const asked: string[] = [];
    const real = w.chain.transaction.bind(w.chain);
    w.chain.transaction = async (hash: string) => {
      asked.push(hash);
      return real(hash);
    };
    const bundle = w.bundle();
    const r = await verifyDemo(w.ctx, bundle, { concurrency: 1 });
    expect(failed(r)).toEqual([]);
    expect(asked.length).toBe(new Set(asked).size);
    // With one worker the tab (the item with settlements) runs first: its openTab is the first read.
    expect(asked[0]).toBe(bundle.tabs[0]!.openTx);
    // Subjects may carry a note after the item, e.g. "(STAGED default)".
    expect(r.children.map((c) => c.subject.replace(/ \(.*\)$/, ''))).toEqual([
      ...bundle.transactions.map((t) => `tx ${t.hash}`),
      ...bundle.lines.map((l) => `line ${l.lineId}`),
      ...bundle.tabs.map((t) => `tab ${t.tabId}`),
      ...bundle.receipts.map((x) => `receipts of tab ${x.tabId}`),
    ]);
  });

  it('fails a bundle for another bureau or with nothing in it', async () => {
    const w = makeWorld();
    const r = await verifyDemo(w.ctx, { ...w.bundle(), bureau: '<1,0>', transactions: [], lines: [], tabs: [], receipts: [] });
    expect(failed(r)).toEqual(['bundle names this bureau', 'bundle has something to check']);
  });

  it('checks every item of a partial record, then refuses it as a whole, saying where its run stopped', async () => {
    const w = makeWorld();
    const bundle = w.bundle();
    const partial = { ...bundle, run: { ...bundle.run, partial: { stoppedIn: 'raise-limit', reason: 'raiseLimit dry run rejected' } } };
    // The schema takes it, so the transactions that went out stay checkable.
    expect(parseEvidenceBundle(utf8(JSON.stringify(partial))).run.partial).toEqual({ stoppedIn: 'raise-limit', reason: 'raiseLimit dry run rejected' });
    const r = await verifyDemo(w.ctx, partial);
    expect(r.ok).toBe(false);
    expect(failed(r)).toEqual(['run finished (not a partial record)']);
    expect(r.checks.find((c) => c.name === 'run finished (not a partial record)')?.detail).toBe('partial record: the run stopped in raise-limit: raiseLimit dry run rejected');
    expect(r.children.every((c) => c.ok)).toBe(true);
    expect(renderReport(r)).toContain('partial record: the run stopped in raise-limit');
  });
});

describe('verify line: signatures and domain binding (tampered)', () => {
  type Params = ReturnType<typeof decodeOpenLineParams>;
  /** Re-encodes the world's openLine parameter (its event is left as it was). */
  const tamper = (patch: (p: Params) => Params) => (w: ReturnType<typeof makeWorld>) =>
    w.patchTx(w.hashes.openLine, (tx) => ({ ...tx, calls: tx.calls.map((c) => ({ ...c, parameter: encodeOpenLineParams(patch(decodeOpenLineParams(c.parameter))) })) }));
  const attested = (p: Params, a: ConsentAttestationV1): Params => ({ ...p, attestation: a, attestationSig: ed25519Sign(encodeConsentAttestationV1(a), ATTESTOR_SEED) });
  const OTHER_BUREAU: ContractAddress = { index: 9n, subindex: 0n };

  it.each([
    ['terms for another bureau', tamper((p) => ({ ...p, terms: { ...p.terms, bureau: OTHER_BUREAU } })), 'terms name this network and bureau'],
    ['terms for another network', tamper((p) => ({ ...p, terms: { ...p.terms, genesis: new Uint8Array(32).fill(7) } })), 'terms name this network and bureau'],
    ['terms that pin another session key', tamper((p) => ({ ...p, sessionKey: { ...p.sessionKey, publicKey: ed25519PublicKey(seed('other session')) } })), 'terms pin this session key'],
    ['an attestation signed by another key than the attestor it names', tamper((p) => ({ ...p, attestationSig: ed25519Sign(encodeConsentAttestationV1(p.attestation), seed('other attestor')) })), 'attestation signature verifies'],
    ['an attestation for another owner', tamper((p) => attested(p, { ...p.attestation, owner: new Uint8Array(32).fill(5) })), 'attestation is for this owner, network, bureau and terms'],
    ['an attestation for other terms', tamper((p) => attested(p, { ...p.attestation, termsHash: new Uint8Array(32).fill(6) })), 'attestation is for this owner, network, bureau and terms'],
    ['an attestation for another bureau', tamper((p) => attested(p, { ...p.attestation, bureau: OTHER_BUREAU })), 'attestation is for this owner, network, bureau and terms'],
    ['an attestation for another network', tamper((p) => attested(p, { ...p.attestation, genesis: new Uint8Array(32).fill(7) })), 'attestation is for this owner, network, bureau and terms'],
  ])('fails %s', async (_name, change, check) => {
    const w = makeWorld();
    change(w);
    const r = await verifyLine(w.ctx, w.lineId, w.hashes.openLine);
    expect(r.ok).toBe(false);
    expect(failed(r)).toContain(check);
  });
});

describe('verify tab: signatures and domain binding (tampered)', () => {
  type Params = ReturnType<typeof decodeOpenTabParams>;
  type Agreement = Params['agreement'];
  const tamper = (patch: (p: Params) => Params) => (w: ReturnType<typeof makeWorld>) =>
    w.patchTx(w.hashes.openTab, (tx) => ({ ...tx, calls: tx.calls.map((c) => ({ ...c, parameter: encodeOpenTabParams(patch(decodeOpenTabParams(c.parameter))) })) }));
  /** The agreement changed and signed again by both sides, as a forger holding both keys would. */
  const resigned = (a: Agreement): Params => {
    const bytes = encodeTabAgreementV1(a);
    return { agreement: a, buyerSig: ed25519Sign(bytes, BUYER_SEED), sellerSig: ed25519Sign(bytes, SELLER_SEED) };
  };

  it.each([
    ['a buyer signature by another key', tamper((p) => ({ ...p, buyerSig: ed25519Sign(encodeTabAgreementV1(p.agreement), seed('other buyer')) })), 'buyer signed with the line’s pinned session key'],
    ['a buyer signature over another agreement', tamper((p) => ({ ...p, buyerSig: ed25519Sign(encodeTabAgreementV1({ ...p.agreement, limit: 1n }), BUYER_SEED) })), 'buyer signed with the line’s pinned session key'],
    ['a seller signature by another key', tamper((p) => ({ ...p, sellerSig: ed25519Sign(encodeTabAgreementV1(p.agreement), seed('other seller')) })), 'seller signed with the key the tab snapshotted'],
    ['an agreement for another bureau', tamper((p) => resigned({ ...p.agreement, bureau: { index: 9n, subindex: 0n } })), 'agreement names this network and bureau'],
    ['an agreement for another network', tamper((p) => resigned({ ...p.agreement, genesis: new Uint8Array(32).fill(7) })), 'agreement names this network and bureau'],
    ['an agreement the tab’s agreement_hash does not match', tamper((p) => resigned({ ...p.agreement, nonce: p.agreement.nonce + 1n })), 'agreement hash = the tab’s agreement_hash'],
  ])('fails %s', async (_name, change, check) => {
    const w = makeWorld();
    change(w);
    const r = await verifyTab(w.ctx, w.tabId, w.hashes.openTab);
    expect(r.ok).toBe(false);
    expect(failed(r)).toContain(check);
  });
});

describe('verify line and demo: identity-proof anchors', () => {
  it('names the line’s anchors and says that their binding to the line is attested, not re-derived', async () => {
    const w = makeWorld();
    const r = await verifyLine(w.ctx, w.lineId, w.hashes.openLine);
    expect(r.ok).toBe(true);
    expect(r.facts[ANCHOR_FACTS[0]]).toBe(w.hashes.vra);
    expect(r.facts[ANCHOR_FACTS[1]]).toBe(w.hashes.vaa);
    expect(r.facts['identity proof binding']).toBe(IDENTITY_BINDING);
    expect(IDENTITY_BINDING).toMatch(/^attested, not re-derived: /);
  });

  /** A second line (4) whose attestation names the same CCDVRA and CCDVAA as line 3. */
  function reusedAnchors(w: ReturnType<typeof makeWorld>): EvidenceBundle {
    const found = w.chain.txs.get(w.hashes.openLine);
    if (found?.status !== 'finalized') throw new Error('no openLine');
    const event = encodeBureauEvent({ type: 'LineOpened', lineId: 4n, commitment: lineCommitment(termsHash(w.terms), attestationHash(w.attestation)) });
    w.chain.setTx({ ...found.tx, hash: txHash('openLine 4'), calls: found.tx.calls.map((c) => ({ ...c, events: [event] })) });
    w.chain.setView('lineOf', encodeLineOfParams(4n), encodeLineOfResult(w.line));
    const bundle = w.bundle();
    return { ...bundle, lines: [...bundle.lines, { lineId: '4', openTx: txHash('openLine 4') }] };
  }

  it('fails a bundle whose two lines name the same anchors, though each line passes alone', async () => {
    const w = makeWorld();
    const bundle = reusedAnchors(w);
    expect((await verifyLine(w.ctx, 4n, txHash('openLine 4'))).ok).toBe(true);
    const r = await verifyDemo(w.ctx, bundle);
    expect(failed(r)).toEqual(['each line names identity-proof anchors of its own']);
    expect(r.checks.find((c) => !c.ok)?.detail).toBe(`line 4 and line 3 both name CCDVRA ${w.hashes.vra.slice(0, 12)}…; line 4 and line 3 both name CCDVAA ${w.hashes.vaa.slice(0, 12)}…`);
  });

  it('finds anchors shared with the line of an openLine transaction in the bundle, and counts a line checked twice once', async () => {
    const w = makeWorld();
    const reused = reusedAnchors(w);
    // Line 4 only as an openLine transaction; line 3 as its openLine transaction and a lines entry.
    const bundle: EvidenceBundle = {
      ...reused,
      transactions: [...reused.transactions, { hash: txHash('openLine 4'), kind: 'openLine', expect: { lineId: '4' } }],
      lines: reused.lines.filter((l) => l.lineId !== '4'),
    };
    const r = await verifyDemo(w.ctx, bundle);
    expect(failed(r)).toEqual(['each line names identity-proof anchors of its own']);
    expect(r.checks.find((c) => !c.ok)?.detail).toBe(`line 4 and line 3 both name CCDVRA ${w.hashes.vra.slice(0, 12)}…; line 4 and line 3 both name CCDVAA ${w.hashes.vaa.slice(0, 12)}…`);
  });

  it('passes lines with anchors of their own, and leaves a bundle of one line unchecked for reuse', async () => {
    const w = makeWorld();
    const one = await verifyDemo(w.ctx, w.bundle());
    expect(one.checks.map((c) => c.name)).not.toContain('each line names identity-proof anchors of its own');
    const bundle = reusedAnchors(w);
    // Line 4 with anchors of its own.
    const vra = txHash('vra 4');
    const vaa = txHash('vaa 4');
    for (const [hash, from] of [
      [vra, w.hashes.vra],
      [vaa, w.hashes.vaa],
    ] as const) {
      const anchor = w.chain.txs.get(from);
      if (anchor?.status === 'finalized') w.chain.setTx({ ...anchor.tx, hash });
    }
    const attestation: ConsentAttestationV1 = { ...w.attestation, vraTx: fromHex(vra, 32), vaaTx: fromHex(vaa, 32) };
    const parameter = encodeOpenLineParams({ terms: w.terms, sessionKey: w.line.sessionKey, attestation, attestorKey: ed25519PublicKey(ATTESTOR_SEED), attestationSig: ed25519Sign(encodeConsentAttestationV1(attestation), ATTESTOR_SEED) });
    const event = encodeBureauEvent({ type: 'LineOpened', lineId: 4n, commitment: lineCommitment(termsHash(w.terms), attestationHash(attestation)) });
    w.patchTx(txHash('openLine 4'), (tx) => ({ ...tx, calls: tx.calls.map((c) => ({ ...c, parameter, events: [event] })) }));
    const r = await verifyDemo(w.ctx, bundle);
    expect(failed(r)).toEqual([]);
    expect(r.checks.find((c) => c.name === 'each line names identity-proof anchors of its own')?.detail).toBe('2 lines');
  });
});

describe('verify tx: an agent wallet that is an alias of its owner', () => {
  it('fails a setAgentWallet to an alias of the sender, as verify agents does', async () => {
    const w = makeWorld();
    const alias = accountAddressFromBase58(SELLER_OWNER).slice();
    alias[31] = alias[31]! ^ 0x01;
    w.patchTx(w.hashes.setWallet, (tx) => ({ ...tx, calls: tx.calls.map((c) => ({ ...c, events: [encodeCis8004Event({ type: 'AgentWalletSet', tokenId: 77n, newWallet: alias, updatedAt: 2n })] })) }));
    const r = await verifyTx(w.ctx, w.hashes.setWallet);
    expect(failed(r)).toEqual(['agent wallet differs from the owner (sender)']);
    expect(r.checks.find((c) => !c.ok)?.detail).toBe('it is an alias of the owner');
  });
});

describe('verify tx and demo: what the record claims', () => {
  it('shows a label and the run’s notes as claims, and says that the other kind runs no check', async () => {
    const w = makeWorld();
    const tx = await verifyTx(w.ctx, w.hashes.exact, { kind: 'exactPayment', label: '1,273 Active agents' });
    expect(tx.subject).toBe(`tx ${w.hashes.exact} (claimed: 1,273 Active agents)`);
    const other = await verifyTx(w.ctx, w.hashes.vra, { kind: 'other', label: 'report anchor' });
    expect(other.ok).toBe(true);
    expect(other.facts['kind checks']).toBe('none: an "other" transaction is only checked to be finalized and successful, so what its label says is a claim');
    const demo = await verifyDemo(w.ctx, w.bundle());
    expect(demo.subject).toBe('evidence bundle run-1 (claimed: golden path)');
    expect(demo.facts['generated (claimed)']).toBe('2026-11-19T12:00:00.000Z');
    expect(renderReport(demo)).toContain(`tx ${w.hashes.report} (claimed: STAGED default)`);
  });
});
