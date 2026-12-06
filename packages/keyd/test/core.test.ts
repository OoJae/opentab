import {
  acceptSigningBytes,
  ATTESTOR_KEY_NAMESPACE,
  CloseAckV1Codec,
  closeAckFor,
  CloseVoucherV1Codec,
  ConsentAttestationV1Codec,
  contractAddress,
  ed25519KeyId,
  encodeExternalKeyId,
  encodeTabAgreementV1,
  type HandshakeAccept,
  helloHash,
  helloSigningBytes,
  ReceiptV1Codec,
  ReportV1Codec,
  reportFor,
  SESSION_KEY_NAMESPACE,
  sha256,
  TabAgreementV1Codec,
  toHex,
  VoucherV1Codec,
  verifyAccept,
  verifyHello,
  zeroHash,
} from '@opentab/codec';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type AuditRecord, type AuditSink, MAX_AUDIT_BYTES, MemoryAuditLog, verifyAuditText } from '../src/audit/log.js';
import { KeydCore } from '../src/core.js';
import { KeydError } from '../src/errors.js';
import { keyFromSeed } from '../src/keys/key.js';
import type { LocalSigners } from '../src/local.js';
import { MAX_STATE_BYTES, MemoryStateStore } from '../src/policy/store.js';
import { StaticTabDirectory } from '../src/policy/tabs.js';
import { SIGNING_METHODS } from '../src/roles.js';
import { MAX_ATTESTATION_TTL_MS } from '../src/validate.js';
import {
  agreement,
  ATTESTOR_PUB,
  ATTESTOR_SEED,
  attestation,
  BUREAU,
  BUYER_PUB,
  BUYER_SEED,
  CI_OWNER,
  CI_PUB,
  CI_SEED,
  Clock,
  closeFor,
  GENESIS,
  hello,
  Lane,
  OTHER_BUREAU,
  receiptFor,
  SELLER_PUB,
  SELLER_SEED,
  sellerSign,
  signersAt,
  T0,
  tabTerms,
  testBytes32,
  voucher,
} from './helpers.js';

const POLICY = { tabLimit: 1_000_000n };
const NOW = BigInt(T0);

async function expectCode(p: Promise<unknown>, code: string): Promise<void> {
  await expect(p).rejects.toSatisfy((e: unknown) => e instanceof KeydError && e.code === code);
}

let clock: Clock;
let s: LocalSigners;

beforeEach(async () => {
  clock = new Clock();
  s = await signersAt(clock);
  s.tabs.set(tabTerms(7n));
});

afterEach(async () => {
  await s.keyring.close();
});

function accept(over: Partial<HandshakeAccept> = {}): HandshakeAccept {
  const a = agreement();
  return {
    helloHash: toHex(helloHash(hello())),
    agreement: toHex(encodeTabAgreementV1(a)),
    sellerSig: toHex(TabAgreementV1Codec.sign(a, SELLER_SEED)),
    iat: Math.floor(T0 / 1000),
    ...over,
  };
}

describe('every signature verifies with the codec', () => {
  it('identities carry the CIS-8 ExternalKeyId of the role', async () => {
    expect(await s.buyer.publicKey()).toEqual(BUYER_PUB);
    expect(await s.buyer.keyId()).toEqual(ed25519KeyId(BUYER_PUB, SESSION_KEY_NAMESPACE));
    expect(await s.seller.keyId()).toEqual(ed25519KeyId(SELLER_PUB, SESSION_KEY_NAMESPACE));
    expect(await s.attestor.keyId()).toEqual(ed25519KeyId(ATTESTOR_PUB, ATTESTOR_KEY_NAMESPACE));
    expect(await s.ciAttestor.keyId()).toEqual(ed25519KeyId(CI_PUB, ATTESTOR_KEY_NAMESPACE));
  });

  it('buyer: hello, agreement, voucher, close', async () => {
    const h = hello();
    expect(verifyHello(h, await s.buyer.signHello(h), BUYER_PUB)).toBe(true);
    const a = agreement();
    expect(TabAgreementV1Codec.verify(a, await s.buyer.signAgreement(a), BUYER_PUB)).toBe(true);
    const lane = new Lane(7n, 0);
    const v = lane.next(100n, NOW);
    expect(VoucherV1Codec.verify(v, await s.buyer.signVoucher(v, POLICY), BUYER_PUB)).toBe(true);
    lane.receive(v, 40n);
    const c = closeFor(7n, 0, [lane], NOW);
    expect(CloseVoucherV1Codec.verify(c, await s.buyer.signClose(c), BUYER_PUB)).toBe(true);
  });

  it('seller: accept, agreement, receipt, close ack, report', async () => {
    const acc = accept();
    expect(verifyAccept(acc, await s.seller.signAccept(acc), SELLER_PUB)).toBe(true);
    const a = agreement();
    expect(TabAgreementV1Codec.verify(a, await s.seller.signAgreement(a), SELLER_PUB)).toBe(true);
    const r = receiptFor(voucher(), 40n);
    expect(ReceiptV1Codec.verify(r, await s.seller.signReceipt(r), SELLER_PUB)).toBe(true);
    const lane = new Lane(7n, 0);
    lane.receive(lane.next(100n, NOW), 40n);
    const ack = closeAckFor(closeFor(7n, 0, [lane], NOW));
    expect(CloseAckV1Codec.verify(ack, await s.seller.signCloseAck(ack), SELLER_PUB)).toBe(true);
    const report = reportFor({ genesis: GENESIS, bureau: BUREAU, tabId: 7n, cycle: 0, vouchers: [], openedAt: NOW, cycleMs: 60_000n });
    expect(ReportV1Codec.verify(report, await s.seller.signReport(report), SELLER_PUB)).toBe(true);
  });

  it('attestors: production for normal owners, CI only for CI owners', async () => {
    const a = attestation();
    expect(ConsentAttestationV1Codec.verify(a, await s.attestor.signAttestation(a), ATTESTOR_PUB)).toBe(true);
    const ci = attestation({ owner: CI_OWNER });
    expect(ConsentAttestationV1Codec.verify(ci, await s.ciAttestor.signAttestation(ci), CI_PUB)).toBe(true);
    await expectCode(s.ciAttestor.signAttestation(a), 'ci_key_misuse');
    await expectCode(s.attestor.signAttestation(ci), 'ci_key_misuse');
  });
});

describe('role checks', () => {
  const allowed: Record<string, string[]> = {
    signHello: ['buyer'],
    signAccept: ['seller'],
    signAgreement: ['buyer', 'seller'],
    signVoucher: ['buyer'],
    signClose: ['buyer'],
    signReceipt: ['seller'],
    signCloseAck: ['seller'],
    signReport: ['seller'],
    signAttestation: ['attestor', 'ci-attestor'],
    signStatusRequest: ['buyer'],
    signDrpRequest: ['seller'],
    signLimit: ['seller'],
    signCard: ['buyer', 'seller', 'attestor'],
    signAAuthRequest: ['buyer'],
    resyncLane: ['buyer'],
  };

  function call(method: string, key: string): Promise<unknown> {
    const core = s.keyring.core;
    const lane = new Lane(7n, 0);
    lane.receive(lane.next(100n, NOW), 1n);
    const r = receiptFor(voucher(), 1n);
    switch (method) {
      case 'signHello':
        return core.signHello(key, hello());
      case 'signAccept':
        return core.signAccept(key, accept());
      case 'signAgreement':
        return core.signAgreement(key, agreement());
      case 'signVoucher':
        return core.signVoucher(key, voucher(), POLICY);
      case 'signClose':
        return core.signClose(key, closeFor(7n, 0, [lane], NOW));
      case 'signReceipt':
        return core.signReceipt(key, r);
      case 'signCloseAck':
        return core.signCloseAck(key, closeAckFor(closeFor(7n, 0, [lane], NOW)));
      case 'signReport':
        return core.signReport(key, reportFor({ genesis: GENESIS, bureau: BUREAU, tabId: 7n, cycle: 0, vouchers: [], openedAt: NOW, cycleMs: 1n }));
      case 'signAttestation':
        return core.signAttestation(key, attestation());
      case 'resyncLane':
        return core.resyncLane(key, r, sellerSign(r));
      case 'signStatusRequest':
        return core.signStatusRequest(key, { genesis: GENESIS, bureau: BUREAU, tabId: 7n, issuedAt: NOW });
      case 'signDrpRequest':
        return core.signDrpRequest(key, {
          genesis: GENESIS,
          bureau: BUREAU,
          sellerToken: 55n,
          bodyHash: testBytes32('drp body'),
          nonce: testBytes32('drp nonce').subarray(0, 16),
          issuedAt: NOW,
        });
      case 'signLimit':
        return core.signLimit(key, { genesis: GENESIS, bureau: BUREAU, tabId: 7n, newLimit: 2_000_000n, nonce: 1n, expiry: NOW + 300_000n });
      case 'signCard':
        return core.signCard(key, { name: 'n' });
      case 'signAAuthRequest':
        return core.signAAuthRequest(key, {
          method: 'GET',
          authority: 'seller.example.com',
          path: '/',
          query: null,
          contentType: null,
          contentDigest: null,
          token: null,
          created: Math.floor(T0 / 1000),
        });
      default:
        throw new Error(method);
    }
  }

  for (const method of SIGNING_METHODS) {
    for (const key of ['buyer', 'seller', 'attestor', 'ci-attestor']) {
      if (allowed[method]!.includes(key)) continue;
      it(`${key} may not call ${method}`, async () => {
        await expectCode(call(method, key), 'role_forbidden');
      });
    }
  }

  it('unknown keys are refused', async () => {
    await expectCode(s.keyring.core.signVoucher('nobody', voucher(), POLICY), 'unknown_key');
    expect(() => s.keyring.core.identity('nobody')).toThrow(KeydError);
  });
});

describe('message checks', () => {
  it('refuses messages for another network or bureau', async () => {
    const otherGenesis = testBytes32('mainnet');
    await expectCode(s.buyer.signVoucher(voucher({ genesis: otherGenesis }), POLICY), 'wrong_network');
    await expectCode(s.buyer.signVoucher(voucher({ bureau: OTHER_BUREAU }), POLICY), 'wrong_bureau');
    await expectCode(s.buyer.signAgreement(agreement({ bureau: OTHER_BUREAU })), 'wrong_bureau');
    await expectCode(s.seller.signReceipt({ ...receiptFor(voucher(), 1n), genesis: otherGenesis }), 'wrong_network');
    await expectCode(s.seller.signCloseAck({ ...closeAckFor(closeFor(7n, 0, [], NOW)), bureau: OTHER_BUREAU }), 'wrong_bureau');
    await expectCode(
      s.seller.signReport({ ...reportFor({ genesis: GENESIS, bureau: BUREAU, tabId: 7n, cycle: 0, vouchers: [], openedAt: NOW, cycleMs: 1n }), genesis: otherGenesis }),
      'wrong_network',
    );
    await expectCode(s.attestor.signAttestation(attestation({ bureau: contractAddress(1n) })), 'wrong_bureau');
    await expectCode(s.buyer.signClose({ ...closeFor(7n, 0, [], NOW), genesis: otherGenesis }), 'wrong_network');
  });

  it('refuses values the codec cannot encode', async () => {
    await expectCode(s.buyer.signVoucher(voucher({ lane: 70_000 }), POLICY), 'invalid_message');
    await expectCode(s.buyer.signVoucher(voucher({ requestHash: new Uint8Array(31) }), POLICY), 'invalid_message');
    await expectCode(s.seller.signReceipt({ ...receiptFor(voucher(), 1n), charged: -1n }), 'invalid_message');
  });

  it('hello: own key, at most 60 s, current, strictly shaped', async () => {
    const iat = Math.floor(T0 / 1000);
    await expectCode(s.buyer.signHello(hello({ iss: { badge: 'b', lineId: '3', sessionKey: toHex(SELLER_PUB) } })), 'invalid_message');
    await expectCode(s.buyer.signHello(hello({ exp: iat + 61 })), 'invalid_message');
    await expectCode(s.buyer.signHello(hello({ exp: iat })), 'invalid_message');
    await expectCode(s.buyer.signHello(hello({ iat: iat - 600, exp: iat - 550 })), 'clock_skew');
    await expectCode(s.buyer.signHello(hello({ iat: iat - 100, exp: iat - 50 })), 'expired');
    await expectCode(s.buyer.signHello(hello({ aud: { badge: 'b', url: 'not a url' } })), 'invalid_message');
    await expectCode(s.buyer.signHello(hello({ aud: { badge: 'b', url: 'file:///etc/passwd' } })), 'invalid_message');
    await expectCode(s.buyer.signHello(hello({ nonce: 'short' })), 'invalid_message');
    await expectCode(s.buyer.signHello({ ...hello(), extra: 'smuggled' } as never), 'invalid_message');
    await expectCode(s.buyer.signHello(hello({ terms: { limit: '-1', cycleMs: 1, maxLanes: 1 } })), 'invalid_message');
    await expectCode(s.buyer.signHello(hello({ terms: { limit: '1', cycleMs: 1, maxLanes: 17 } })), 'invalid_message');
  });

  it('accept: embeds an agreement this seller key signed, valid, current', async () => {
    const other = agreement({ nonce: 10n });
    await expectCode(s.seller.signAccept(accept({ sellerSig: toHex(TabAgreementV1Codec.sign(agreement(), BUYER_SEED)) })), 'invalid_message');
    await expectCode(
      s.seller.signAccept(accept({ agreement: toHex(encodeTabAgreementV1(other)) })),
      'invalid_message',
    );
    const foreign = agreement({ bureau: OTHER_BUREAU });
    await expectCode(
      s.seller.signAccept(accept({ agreement: toHex(encodeTabAgreementV1(foreign)), sellerSig: toHex(TabAgreementV1Codec.sign(foreign, SELLER_SEED)) })),
      'wrong_bureau',
    );
    await expectCode(s.seller.signAccept(accept({ agreement: 'abcd' })), 'invalid_message');
    await expectCode(s.seller.signAccept(accept({ iat: Math.floor(T0 / 1000) - 1_000 })), 'clock_skew');
    await expectCode(s.seller.signAccept({ ...accept(), x: 1 } as never), 'invalid_message');
    const acc = accept();
    expect(verifyAccept(acc, await s.seller.signAccept(acc), SELLER_PUB)).toBe(true);
    expect(acceptSigningBytes(acc)).not.toEqual(helloSigningBytes(hello()));
  });

  it('agreement: 1..16 lanes, positive limit, sane cycle, unexpired, within the operator cap', async () => {
    await expectCode(s.buyer.signAgreement(agreement({ maxLanes: 0 })), 'invalid_message');
    await expectCode(s.buyer.signAgreement(agreement({ maxLanes: 17 })), 'invalid_message');
    await expectCode(s.buyer.signAgreement(agreement({ limit: 0n })), 'invalid_message');
    await expectCode(s.buyer.signAgreement(agreement({ graceMs: 3_600_001n })), 'invalid_message');
    await expectCode(s.buyer.signAgreement(agreement({ cycleMs: 0n })), 'invalid_message');
    await expectCode(s.buyer.signAgreement(agreement({ expiry: NOW })), 'expired');
    const capped = await signersAt(clock, { maxTabLimit: 1_000n });
    await expectCode(capped.buyer.signAgreement(agreement({ limit: 1_001n })), 'over_limit_cap');
    await capped.keyring.close();
  });

  it('receipt: charged within cumulative, seq >= 1, current', async () => {
    const r = receiptFor(voucher(), 5n);
    await expectCode(s.seller.signReceipt({ ...r, charged: 6n, chargedCumulative: 5n }), 'invalid_message');
    await expectCode(s.seller.signReceipt({ ...r, seq: 0n }), 'invalid_message');
    await expectCode(s.seller.signReceipt({ ...r, issuedAt: NOW + 1_000_000n }), 'clock_skew');
  });

  it('attestation: tier, subject key and validity', async () => {
    await expectCode(s.attestor.signAttestation(attestation({ tier: 3 })), 'invalid_message');
    await expectCode(s.attestor.signAttestation(attestation({ tier: 0 })), 'invalid_message');
    await expectCode(s.attestor.signAttestation(attestation({ tier: 2, subjectKey: zeroHash() })), 'invalid_message');
    await expectCode(s.attestor.signAttestation(attestation({ validUntil: NOW })), 'expired');
    const t0 = attestation({ tier: 0, subjectKey: zeroHash() });
    expect(ConsentAttestationV1Codec.verify(t0, await s.attestor.signAttestation(t0), ATTESTOR_PUB)).toBe(true);
  });

  it('attestation: valid for at most KEYD_MAX_ATTESTATION_TTL_MS (default 7 days), naming its proofs', async () => {
    const week = BigInt(MAX_ATTESTATION_TTL_MS);
    expect(MAX_ATTESTATION_TTL_MS).toBe(7 * 24 * 3_600_000);
    // The default cap: 7 days, plus the clock skew.
    const longest = attestation({ validUntil: NOW + week + 120_000n });
    expect(ConsentAttestationV1Codec.verify(longest, await s.attestor.signAttestation(longest), ATTESTOR_PUB)).toBe(true);
    await expectCode(s.attestor.signAttestation(attestation({ validUntil: NOW + week + 120_001n })), 'invalid_message');
    await expectCode(s.attestor.signAttestation(attestation({ validUntil: 2n ** 63n })), 'invalid_message');
    // A tighter operator cap.
    const hour = await signersAt(clock, { maxAttestationTtlMs: 3_600_000 });
    await expectCode(hour.attestor.signAttestation(attestation({ validUntil: NOW + 3_600_000n + 120_001n })), 'invalid_message');
    const a = attestation({ validUntil: NOW + 3_600_000n });
    expect(ConsentAttestationV1Codec.verify(a, await hour.attestor.signAttestation(a), ATTESTOR_PUB)).toBe(true);
    await hour.keyring.close();
    await expect(signersAt(clock, { maxAttestationTtlMs: MAX_ATTESTATION_TTL_MS + 1 })).rejects.toSatisfy(
      (e: unknown) => e instanceof KeydError && e.code === 'invalid_params',
    );
    // Zero proof references are refused: the production attestor names the request and audit anchors.
    await expectCode(s.attestor.signAttestation(attestation({ statementsHash: zeroHash() })), 'invalid_message');
    await expectCode(s.attestor.signAttestation(attestation({ vraTx: zeroHash() })), 'invalid_message');
    await expectCode(s.attestor.signAttestation(attestation({ vaaTx: zeroHash() })), 'invalid_message');
    // A CI line has no ID proof to anchor, so the CI attestor may leave vra_tx and vaa_tx zero (never statements_hash).
    const ci = attestation({ owner: CI_OWNER, vraTx: zeroHash(), vaaTx: zeroHash() });
    expect(ConsentAttestationV1Codec.verify(ci, await s.ciAttestor.signAttestation(ci), CI_PUB)).toBe(true);
    await expectCode(s.ciAttestor.signAttestation({ ...ci, statementsHash: zeroHash() }), 'invalid_message');
  });

  it('applies the operator per-call price cap to vouchers', async () => {
    const capped = await signersAt(clock, { maxPricePerCall: 50n });
    capped.tabs.set(tabTerms(7n));
    await expectCode(capped.buyer.signVoucher(voucher({ maxPrice: 51n }), POLICY), 'over_price_cap');
    await capped.keyring.close();
  });
});

describe('audit', () => {
  it('records every signature and refusal with key id and message hash, never key material', async () => {
    const audit = s.keyring.audit as MemoryAuditLog;
    const v = voucher();
    await s.buyer.signVoucher(v, POLICY);
    await expectCode(s.buyer.signVoucher(v, POLICY), 'seq_not_next');
    const entries = audit.entries();
    expect(entries[0]).toMatchObject({ method: 'start', outcome: 'started' });
    const signed = entries.find((e) => e.method === 'signVoucher' && e.outcome === 'signed')!;
    expect(signed.keyName).toBe('buyer');
    expect(signed.keyId).toBe(toHex(sha256(encodeExternalKeyId(await s.buyer.keyId()))));
    expect(signed.messageHash).toBe(toHex(sha256(VoucherV1Codec.encode(v))));
    const refused = entries.find((e) => e.outcome === 'refused')!;
    expect(refused).toMatchObject({ method: 'signVoucher', error: 'seq_not_next', keyName: 'buyer' });
    const text = audit.text();
    for (const seed of [BUYER_SEED, SELLER_SEED, ATTESTOR_SEED, CI_SEED]) expect(text).not.toContain(toHex(seed));
    expect(verifyAuditText(text)).toMatchObject({ ok: true, entries: entries.length });
  });

  it('stops signing when the audit log cannot be written', async () => {
    let fail = false;
    const inner = new MemoryAuditLog();
    const flaky: AuditSink = {
      append: async (r: AuditRecord) => {
        if (fail) throw new Error('disk full');
        return inner.append(r);
      },
      head: () => inner.head(),
      close: async () => undefined,
    };
    const tabs = new StaticTabDirectory();
    tabs.set(tabTerms(7n));
    const core = await KeydCore.open({
      keys: [keyFromSeed('buyer', 'buyer', BUYER_SEED)],
      bureau: BUREAU,
      tabs,
      store: new MemoryStateStore(),
      audit: flaky,
      now: clock.fn,
    });
    fail = true;
    await expectCode(core.signVoucher('buyer', voucher(), POLICY), 'audit_failed');
    fail = false;
    await expectCode(core.signVoucher('buyer', voucher({ lane: 1 }), POLICY), 'persist_failed');
    expect(core.status().failure).toMatch(/audit log/);
    await core.close();
  });

  it('tells onFailure once when a persist or an audit append fails', async () => {
    let failCommit = false;
    class FailingStore extends MemoryStateStore {
      override async commit(state: Parameters<MemoryStateStore['commit']>[0]): Promise<void> {
        if (failCommit) throw new Error('EIO');
        await super.commit(state);
      }
    }
    const tabs = new StaticTabDirectory();
    tabs.set(tabTerms(7n));
    const told: string[] = [];
    const core = await KeydCore.open({
      keys: [keyFromSeed('buyer', 'buyer', BUYER_SEED)],
      bureau: BUREAU,
      tabs,
      store: new FailingStore(),
      audit: new MemoryAuditLog(),
      now: clock.fn,
      onFailure: (reason) => told.push(reason),
    });
    failCommit = true;
    await expectCode(core.signVoucher('buyer', voucher(), POLICY), 'persist_failed');
    await expectCode(core.signVoucher('buyer', voucher({ lane: 1 }), POLICY), 'persist_failed');
    expect(told).toEqual([expect.stringMatching(/persisting the policy state failed \(EIO\)/)]);
    expect(core.status().failure).toBe(told[0]);
    await core.close();

    // The audit log stops taking appends: the signature is withheld and onFailure is told, once.
    let failAppend = false;
    const inner = new MemoryAuditLog();
    const audit: AuditSink = {
      append: async (r) => {
        if (failAppend) throw new Error('ENOSPC');
        return inner.append(r);
      },
      head: () => inner.head(),
      close: async () => undefined,
    };
    const auditTold: string[] = [];
    const core2 = await KeydCore.open({
      keys: [keyFromSeed('buyer', 'buyer', BUYER_SEED)],
      bureau: BUREAU,
      tabs,
      store: new MemoryStateStore(),
      audit,
      now: clock.fn,
      onFailure: (reason) => auditTold.push(reason),
    });
    failAppend = true;
    await expectCode(core2.signVoucher('buyer', voucher(), POLICY), 'audit_failed');
    await expectCode(core2.signVoucher('buyer', voucher({ lane: 1 }), POLICY), 'audit_failed');
    failAppend = false;
    await expectCode(core2.signVoucher('buyer', voucher({ lane: 2 }), POLICY), 'persist_failed');
    await expectCode(core2.signHello('buyer', hello()), 'persist_failed');
    expect(auditTold).toEqual([expect.stringMatching(/appending to the audit log failed \(ENOSPC\)/)]);
    expect(core2.status().failure).toBe(auditTold[0]);
    await core2.close();
  });

  it('reports state and audit sizes, and warns from half of the caps keyd reads at startup', async () => {
    const st = s.keyring.core.status();
    expect(st.storage).toMatchObject({ stateMaxBytes: MAX_STATE_BYTES, auditMaxBytes: MAX_AUDIT_BYTES, tabs: 0 });
    expect(st.storage!.stateBytes).toBeGreaterThan(0);
    expect(st.storage!.auditBytes).toBeGreaterThan(0);
    expect(st.warnings).toEqual([]);
    const big = (bytes: number): AuditSink => {
      const inner = new MemoryAuditLog();
      return { append: (r) => inner.append(r), head: () => inner.head(), close: async () => undefined, bytes: () => bytes };
    };
    const open = (audit: AuditSink, store = new MemoryStateStore()) =>
      KeydCore.open({ keys: [keyFromSeed('buyer', 'buyer', BUYER_SEED)], bureau: BUREAU, tabs: new StaticTabDirectory(), store, audit, now: clock.fn });
    const under = await open(big(MAX_AUDIT_BYTES / 2 - 1));
    expect(under.status().warnings).toEqual([]);
    const over = await open(big(MAX_AUDIT_BYTES / 2));
    expect(over.status().warnings).toEqual([expect.stringMatching(/audit log is 256\.0 MiB, over half of the 512\.0 MiB/)]);
    class BigState extends MemoryStateStore {
      override bytes(): number {
        return MAX_STATE_BYTES * 0.75;
      }
    }
    const state = await open(big(0), new BigState());
    expect(state.status().warnings).toEqual([expect.stringMatching(/policy state is 12\.0 MiB \(0 tabs\), over half of the 16\.0 MiB/)]);
    for (const c of [under, over, state]) await c.close();
  });

  it('drops tabs that are Closed on chain from its state, and keeps every other tab', async () => {
    const store = new MemoryStateStore();
    const tabs = new StaticTabDirectory();
    for (const id of [7n, 8n, 9n]) tabs.set(tabTerms(id));
    const core = await KeydCore.open({ keys: [keyFromSeed('buyer', 'buyer', BUYER_SEED)], bureau: BUREAU, tabs, store, audit: new MemoryAuditLog(), now: clock.fn });
    for (const id of [7n, 8n, 9n]) await core.signVoucher('buyer', voucher({ tabId: id }), POLICY);
    expect(core.status().storage!.tabs).toBe(3);
    const before = core.status().storage!.stateBytes!;
    tabs.set(tabTerms(7n, { closed: true }));
    tabs.set(tabTerms(9n, { closed: false }));
    expect(await core.pruneClosed()).toEqual({ checked: 3, pruned: 1, failed: 0 });
    const state = JSON.parse(store.snapshot()!) as { tabs: Record<string, unknown> };
    expect(Object.keys(state.tabs).map((k) => k.split('#')[1]).sort()).toEqual(['8', '9']);
    expect(core.status().storage!.tabs).toBe(2);
    expect(core.status().storage!.stateBytes).toBeLessThan(before);
    // A tab that cannot be read is kept.
    const down: StaticTabDirectory = Object.assign(Object.create(tabs) as StaticTabDirectory, {
      tabTerms: async () => {
        throw new Error('UNAVAILABLE');
      },
    });
    const core2 = await KeydCore.open({ keys: [keyFromSeed('buyer', 'buyer', BUYER_SEED)], bureau: BUREAU, tabs: down, store, audit: new MemoryAuditLog(), now: clock.fn });
    expect(await core2.pruneClosed()).toEqual({ checked: 2, pruned: 0, failed: 2 });
    await core.close();
    await core2.close();
    await expect(core2.pruneClosed()).rejects.toSatisfy((e: unknown) => e instanceof KeydError && e.code === 'unavailable');
  });

  it('a closed keyring refuses to sign', async () => {
    const k = await signersAt(clock);
    await k.keyring.close();
    await expectCode(k.buyer.signHello(hello()), 'unavailable');
  });

  it('status reports keys, restore state and the audit head', async () => {
    const st = s.keyring.core.status();
    expect(st.keys.map((k) => k.role).sort()).toEqual(['attestor', 'buyer', 'ci-attestor', 'seller']);
    expect(st.restored).toBe(false);
    expect(st.failure).toBeNull();
    expect(st.audit.seq).toBe(1);
    expect(JSON.stringify(st)).not.toContain(toHex(BUYER_SEED));
  });
});
