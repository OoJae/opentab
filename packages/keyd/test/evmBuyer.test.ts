/**
 * An EVM buyer session key (secp256k1) in keyd's signing paths: the `sessionKeyId` hello, the
 * agreement, vouchers and closes on lanes (the policy state keyed by the 33-byte key), resyncs
 * after a restore, status requests, the refusals (card signing, seller methods) and the audit
 * `keyType`, in process and over the daemon socket.
 */
import path from 'node:path';
import {
  CloseVoucherV1Codec,
  ed25519KeyId,
  encodeExternalKeyId,
  type HandshakeHelloWithKeyId,
  helloSessionKeyId,
  secp256k1KeyId,
  secp256k1PublicKey,
  sessionKeyIdHex,
  sha256,
  TabAgreementV1Codec,
  testnetGenesis,
  toHex,
  VoucherV1Codec,
  verifyHello,
  verifySessionSignature,
} from '@opentab/codec';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { type MemoryAuditLog, verifyAuditText } from '../src/audit/log.js';
import { KeydError } from '../src/errors.js';
import { LocalKeyring, type LocalSigners } from '../src/local.js';
import { MemoryStateStore } from '../src/policy/store.js';
import { StaticTabDirectory } from '../src/policy/tabs.js';
import { KeydClient } from '../src/rpc/client.js';
import { METHOD_PARAMS } from '../src/rpc/protocol.js';
import { KeydServer } from '../src/rpc/server.js';
import { encodeTabAuthHeader, encodeTabStatusRequestV1, parseTabAuthHeader } from '../src/statusRequest.js';
import { helloSchema } from '../src/validate.js';
import {
  agreement,
  BUREAU,
  BUYER_PUB,
  BUYER_SEED,
  Clock,
  closeFor,
  EVM_PUB,
  EVM_SECRET,
  evmSignedVoucher,
  GENESIS,
  hello,
  Lane,
  receiptFor,
  sellerSign,
  signedVoucher,
  signersAt,
  T0,
  tabTerms,
  tempDir,
  testBytes32,
  voucher,
} from './helpers.js';

const POLICY = { tabLimit: 1_000_000n };
const NOW = BigInt(T0);
const EVM_KEY_ID = secp256k1KeyId(EVM_PUB);

async function expectCode(p: Promise<unknown>, code: string): Promise<void> {
  await expect(p).rejects.toSatisfy((e: unknown) => e instanceof KeydError && e.code === code);
}

/** The hello for the EVM key: `iss.sessionKeyId` in place of `iss.sessionKey`. */
function evmHello(over: Partial<HandshakeHelloWithKeyId> = {}): HandshakeHelloWithKeyId {
  const { iss, ...rest } = hello();
  return { ...rest, iss: { badge: iss.badge, lineId: iss.lineId, sessionKeyId: sessionKeyIdHex(EVM_KEY_ID) }, ...over };
}

let clock: Clock;
let store: MemoryStateStore;
let s: LocalSigners;

beforeEach(async () => {
  clock = new Clock();
  store = new MemoryStateStore();
  s = await signersAt(clock, { buyerSeed: EVM_SECRET, buyerKeyType: 'secp256k1', store });
  s.tabs.set(tabTerms(7n));
});

afterEach(async () => {
  await s.keyring.close();
});

describe('an EVM buyer key', () => {
  it('has the eip155 / secp256k1-compressed key id and a 33-byte public key', async () => {
    expect(await s.buyer.keyId()).toEqual(EVM_KEY_ID);
    expect(await s.buyer.publicKey()).toEqual(EVM_PUB);
    expect(s.keyring.core.identity('buyer')).toMatchObject({ keyType: 'secp256k1', publicKey: toHex(EVM_PUB) });
    // The other keys of the keyring stay ed25519.
    expect((await s.seller.keyId()).keyType).toBe('ed25519');
    // A secp256k1 key under another chain id.
    const k = await LocalKeyring.open({ keys: [{ name: 'b', role: 'buyer', seed: EVM_SECRET, keyType: 'secp256k1', namespace: 'eip155:1' }], bureau: BUREAU });
    expect((await k.buyer('b').keyId()).namespace).toBe('eip155:1');
    await k.close();
    await expect(LocalKeyring.open({ keys: [{ name: 's', role: 'seller', seed: EVM_SECRET, keyType: 'secp256k1' }], bureau: BUREAU })).rejects.toSatisfy(
      (e: unknown) => e instanceof KeydError && e.code === 'role_forbidden',
    );
  });

  it('signs the hello that names it by iss.sessionKeyId, in its own scheme', async () => {
    const h = evmHello();
    const sig = await s.buyer.signHello(h);
    expect(sig).toHaveLength(64);
    expect(helloSessionKeyId(h)).toEqual(EVM_KEY_ID);
    expect(verifyHello(h, sig, EVM_KEY_ID)).toBe(true);
    expect(verifyHello(h, sig, ed25519KeyId(BUYER_PUB))).toBe(false);
  });

  it('refuses a hello that does not name it, or names it in the ed25519 form', async () => {
    // iss.sessionKey (the ed25519 form) cannot name a 33-byte key.
    await expectCode(s.buyer.signHello(hello()), 'invalid_message');
    await expectCode(s.buyer.signHello(hello({ iss: { badge: 'b', lineId: '3', sessionKey: toHex(EVM_PUB).slice(2) } })), 'invalid_message');
    // Another EVM key, the same key under another chain id, an ed25519 key id, and junk.
    const other = secp256k1KeyId(secp256k1PublicKey(testBytes32('another evm key')));
    const named = (id: string) => evmHello({ iss: { badge: 'b', lineId: '3', sessionKeyId: id } });
    await expectCode(s.buyer.signHello(named(sessionKeyIdHex(other))), 'invalid_message');
    await expectCode(s.buyer.signHello(named(sessionKeyIdHex(secp256k1KeyId(EVM_PUB, 'eip155:1')))), 'invalid_message');
    await expectCode(s.buyer.signHello(named(sessionKeyIdHex(ed25519KeyId(BUYER_PUB)))), 'invalid_message');
    await expectCode(s.buyer.signHello(named('zz')), 'invalid_message');
    await expectCode(s.buyer.signHello(named(sessionKeyIdHex(EVM_KEY_ID).toUpperCase())), 'invalid_message');
    // Both forms at once, and the hello checks that apply to every key.
    const both = { ...evmHello(), iss: { ...evmHello().iss, sessionKey: toHex(BUYER_PUB) } };
    await expectCode(s.buyer.signHello(both as never), 'invalid_message');
    await expectCode(s.buyer.signHello({ ...evmHello(), extra: 'smuggled' } as never), 'invalid_message');
    const iat = Math.floor(T0 / 1000);
    await expectCode(s.buyer.signHello(evmHello({ exp: iat + 61 })), 'invalid_message');
    await expectCode(s.buyer.signHello(evmHello({ iat: iat - 100, exp: iat - 50 })), 'expired');
    // The ed25519 buyer key of another keyring refuses the sessionKeyId form for itself.
    const ed = await signersAt(new Clock());
    const edId = await ed.buyer.keyId();
    await expectCode(ed.buyer.signHello(evmHello({ iss: { badge: 'b', lineId: '3', sessionKeyId: sessionKeyIdHex(edId) } })), 'invalid_message');
    await ed.keyring.close();
  });

  it('signs the agreement as the buyer, verifiable by the line key id only', async () => {
    const a = agreement();
    const sig = await s.buyer.signAgreement(a);
    expect(TabAgreementV1Codec.verifySession(a, sig, EVM_KEY_ID)).toBe(true);
    expect(TabAgreementV1Codec.verifySession(a, sig, ed25519KeyId(BUYER_PUB))).toBe(false);
  });

  it('signs vouchers and closes on lanes under the voucher policy, with the state keyed by the 33-byte key', async () => {
    const lanes = [new Lane(7n, 0), new Lane(7n, 1)];
    for (let i = 0; i < 3; i++) {
      for (const lane of lanes) {
        const v = lane.next(100n, BigInt(clock.now));
        const sig = await s.buyer.signVoucher(v, POLICY);
        expect(VoucherV1Codec.verifySession(v, sig, EVM_KEY_ID)).toBe(true);
        expect(verifySessionSignature(EVM_KEY_ID, sig, VoucherV1Codec.encode(v))).toBe(true);
        lane.receive(v, 60n);
      }
      clock.advance(1_000);
    }
    // The policy holds for this key as for an ed25519 key.
    const lane0 = lanes[0]!;
    const replay = lane0.lastVoucher!;
    await expectCode(s.buyer.signVoucher(replay, POLICY), 'seq_not_next');
    await expectCode(s.buyer.signVoucher(lane0.next(10_000n, BigInt(clock.now)), { tabLimit: 400n }), 'over_tab_limit');
    // The lane state is keyed by the hex of the 33-byte key.
    const state = JSON.parse(store.snapshot()!) as { tabs: Record<string, { lanes: Record<string, unknown> }> };
    const key = `${toHex(EVM_PUB)}@${BUREAU.index}.${BUREAU.subindex}#7`;
    expect(Object.keys(state.tabs)).toEqual([key]);
    expect(Object.keys(state.tabs[key]!.lanes).sort()).toEqual(['0', '1']);

    clock.advance(1_000);
    const close = closeFor(7n, 0, lanes, BigInt(clock.now));
    const sig = await s.buyer.signClose(close);
    expect(CloseVoucherV1Codec.verifySession(close, sig, EVM_KEY_ID)).toBe(true);
    expect(close.total).toBe(360n);
    // A close above what was receipted is refused.
    await expectCode(s.buyer.signClose({ ...close, total: close.total + 1n }), 'close_total_mismatch');
  });

  it('signs the status request, verifiable under the line key id', async () => {
    const request = { genesis: GENESIS, bureau: BUREAU, tabId: 7n, issuedAt: NOW };
    const sig = await s.buyer.signStatusRequest(request);
    const bytes = encodeTabStatusRequestV1(request);
    expect(verifySessionSignature(EVM_KEY_ID, sig, bytes)).toBe(true);
    const parsed = parseTabAuthHeader(encodeTabAuthHeader(bytes, sig))!;
    expect(verifySessionSignature(EVM_KEY_ID, parsed.sig, parsed.bytes)).toBe(true);
  });

  it('signs no card (key_type_unsupported) and no seller message (role_forbidden)', async () => {
    await expectCode(s.buyer.signCard({ name: 'agent' }), 'key_type_unsupported');
    const core = s.keyring.core;
    await expectCode(core.signReceipt('buyer', receiptFor(voucher(), 10n)), 'role_forbidden');
    await expectCode(core.signAttestation('buyer', {} as never), 'role_forbidden');
  });

  it('audits every decision with keyType secp256k1 and its key id; ed25519 entries are unchanged', async () => {
    const audit = s.keyring.audit as MemoryAuditLog;
    const v = voucher();
    await s.buyer.signVoucher(v, POLICY);
    await expectCode(s.buyer.signVoucher(v, POLICY), 'seq_not_next');
    await expectCode(s.buyer.signCard({ name: 'agent' }), 'key_type_unsupported');
    const a = agreement();
    await s.seller.signAgreement(a);
    const entries = audit.entries();
    const keyId = toHex(sha256(encodeExternalKeyId(EVM_KEY_ID)));
    const signed = entries.find((e) => e.method === 'signVoucher' && e.outcome === 'signed')!;
    expect(signed).toMatchObject({ keyName: 'buyer', keyId, keyType: 'secp256k1', messageHash: toHex(sha256(VoucherV1Codec.encode(v))) });
    expect(entries.find((e) => e.method === 'signVoucher' && e.outcome === 'refused')).toMatchObject({ keyType: 'secp256k1', error: 'seq_not_next' });
    expect(entries.find((e) => e.method === 'signCard')).toMatchObject({ keyType: 'secp256k1', outcome: 'refused', error: 'key_type_unsupported' });
    const seller = entries.find((e) => e.keyName === 'seller')!;
    expect(Object.keys(seller)).not.toContain('keyType');
    expect(Object.keys(entries[0]!)).not.toContain('keyType');
    const text = audit.text();
    expect(text).not.toContain(toHex(EVM_SECRET));
    expect(verifyAuditText(text)).toMatchObject({ ok: true, entries: entries.length });
    // An entry claiming another keyType does not verify.
    const lines = text.trimEnd().split('\n');
    const i = lines.findIndex((l) => l.includes('"keyType"'));
    lines[i] = lines[i]!.replace('"keyType":"secp256k1"', '"keyType":"ed25519"');
    expect(verifyAuditText(`${lines.join('\n')}\n`)).toMatchObject({ ok: false, line: i + 1 });
  });
});

describe('an EVM buyer key after a restore', () => {
  it('resyncs a lane only with the voucher signed by this key, then closes at it', async () => {
    const dir = await tempDir();
    const tabs = new StaticTabDirectory();
    tabs.set(tabTerms(7n));
    const keys = [{ name: 'buyer', role: 'buyer' as const, seed: EVM_SECRET, keyType: 'secp256k1' as const }];
    const k1 = await LocalKeyring.open({ keys, bureau: BUREAU, now: clock.fn, tabs, stateDir: dir });
    const lane = new Lane(7n, 0);
    const sigs: Uint8Array[] = [];
    for (let i = 0; i < 2; i++) {
      const v = lane.next(1_000n, NOW);
      sigs.push(await k1.buyer('buyer').signVoucher(v, POLICY));
      lane.receive(v, 600n);
    }
    // The answered voucher the seller keeps is exactly what keyd signed (deterministic signatures).
    expect(evmSignedVoucher(lane.lastVoucher!).signature).toEqual(sigs[1]);
    await k1.close();

    // The state volume is lost: keyd starts on an empty directory and no longer knows the lane.
    const k2 = await LocalKeyring.open({ keys, bureau: BUREAU, now: clock.fn, tabs, stateDir: await tempDir(), firstStart: false });
    expect(k2.core.status()).toMatchObject({ restored: true });
    const buyer = k2.buyer('buyer');
    await expectCode(buyer.signVoucher(lane.next(100n, NOW), POLICY), 'lane_unsynced');
    const r = lane.lastReceipt!;
    await expectCode(buyer.resyncLane(r, sellerSign(r)), 'receipt_mismatch');
    // The same voucher signed by an ed25519 key, or by another EVM key, is not this buyer's.
    await expectCode(buyer.resyncLane(r, sellerSign(r), signedVoucher(lane.lastVoucher!, BUYER_SEED)), 'receipt_mismatch');
    await expectCode(buyer.resyncLane(r, sellerSign(r), evmSignedVoucher(lane.lastVoucher!, testBytes32('another evm key'))), 'receipt_mismatch');
    await expectCode(buyer.resyncLane(r, sellerSign(r, BUYER_SEED), evmSignedVoucher(lane.lastVoucher!)), 'receipt_bad_signature');
    expect(await buyer.resyncLane(r, sellerSign(r), evmSignedVoucher(lane.lastVoucher!))).toEqual({ tabId: 7n, lane: 0, seq: 2n, chargedCumulative: 1_200n });
    const close = closeFor(7n, 0, [lane], NOW);
    expect(CloseVoucherV1Codec.verifySession(close, await buyer.signClose(close), EVM_KEY_ID)).toBe(true);
    await k2.close();
  });
});

describe('an EVM buyer key over the daemon socket', () => {
  let server: KeydServer;
  let client: KeydClient;

  beforeEach(async () => {
    const socketPath = path.join(await tempDir(), 'run', 'keyd.sock');
    server = await KeydServer.listen({ socketPath, backend: s.keyring.backend() });
    client = new KeydClient({ socketPath });
  });

  afterEach(async () => {
    client.close();
    await server.close();
  });

  it('reports the key and signs the hello, agreement, vouchers, close and status request; each signature is checked', async () => {
    const info = await client.identity('buyer');
    expect(info).toMatchObject({ publicKey: toHex(EVM_PUB), keyType: 'secp256k1', keyId: { namespace: 'eip155:84532', keyType: 'secp256k1-compressed' } });
    const buyer = client.buyer('buyer');
    expect(await buyer.keyId()).toEqual(EVM_KEY_ID);
    expect(await buyer.publicKey()).toEqual(EVM_PUB);
    const h = evmHello();
    expect(verifyHello(h, await buyer.signHello(h), EVM_KEY_ID)).toBe(true);
    const a = agreement();
    expect(TabAgreementV1Codec.verifySession(a, await buyer.signAgreement(a), EVM_KEY_ID)).toBe(true);
    const lane = new Lane(7n, 0);
    const v = lane.next(100n, NOW);
    expect(VoucherV1Codec.verifySession(v, await buyer.signVoucher(v, POLICY), EVM_KEY_ID)).toBe(true);
    lane.receive(v, 40n);
    const r = lane.lastReceipt!;
    expect(await buyer.resyncLane(r, sellerSign(r), evmSignedVoucher(v))).toEqual({ tabId: 7n, lane: 0, seq: 1n, chargedCumulative: 40n });
    const close = closeFor(7n, 0, [lane], NOW + 1n);
    expect(CloseVoucherV1Codec.verifySession(close, await buyer.signClose(close), EVM_KEY_ID)).toBe(true);
    const request = { genesis: testnetGenesis(), bureau: BUREAU, tabId: 7n, issuedAt: NOW };
    expect(verifySessionSignature(EVM_KEY_ID, await buyer.signStatusRequest(request), encodeTabStatusRequestV1(request))).toBe(true);
    await expectCode(buyer.signCard({ name: 'agent' }), 'key_type_unsupported');
    await expectCode(buyer.signHello(hello()), 'invalid_message');
    await expectCode(buyer.signHello({ ...evmHello(), smuggled: 1 } as never), 'invalid_params');
    const status = await client.status();
    expect(status.keys.find((k) => k.name === 'buyer')).toMatchObject({ keyType: 'secp256k1' });
  });

  it('fails closed when the daemon returns a signature that does not verify under the EVM key', async () => {
    const backend = s.keyring.backend();
    const socketPath = path.join(await tempDir(), 'run', 'keyd.sock');
    const lying = await KeydServer.listen({
      socketPath,
      // A valid EIP-191 signature, by another key.
      backend: { ...backend, signVoucher: async (_name, v) => evmSignedVoucher(v, testBytes32('another evm key')).signature },
    });
    const c = new KeydClient({ socketPath });
    try {
      await expectCode(c.buyer('buyer').signVoucher(voucher(), POLICY), 'internal');
    } finally {
      c.close();
      await lying.close();
    }
  });
});

describe('the signHello params', () => {
  it('parse an ed25519 hello exactly as before (same output, same first issue), and the sessionKeyId form strictly', () => {
    const before = z.strictObject({ key: z.string(), hello: helloSchema });
    const after = METHOD_PARAMS.signHello;
    const h = hello();
    const inputs: unknown[] = [
      { key: 'buyer', hello: h },
      { key: 'buyer' },
      { key: 'buyer', hello: null },
      { key: 'buyer', hello: 'x' },
      { key: 'buyer', hello: { ...h, extra: 1 } },
      { key: 'buyer', hello: { ...h, iss: { ...h.iss, sessionKey: 'AB' } } },
      { key: 'buyer', hello: { ...h, iss: { badge: 'b', lineId: '3' } } },
      { key: 'buyer', hello: { ...h, nonce: 'short' } },
      { key: 'buyer', hello: { ...h, terms: { ...h.terms, maxLanes: 17 } } },
      { key: 'buyer', hello: { ...h, iss: { ...h.iss, sessionKeyId: '00' } } },
    ];
    for (const input of inputs) {
      const a = before.safeParse(input);
      const b = after.safeParse(input);
      expect(b.success, JSON.stringify(input)).toBe(a.success);
      if (a.success && b.success) expect(b.data).toEqual(a.data);
      if (!a.success && !b.success) {
        const issue = (r: z.ZodError) => `${r.issues[0]!.path.join('.')}: ${r.issues[0]!.message}`;
        expect(issue(b.error), JSON.stringify(input)).toBe(issue(a.error));
      }
    }
    const e = evmHello();
    expect(after.safeParse({ key: 'buyer', hello: e })).toMatchObject({ success: true, data: { hello: e } });
    for (const bad of [{ ...e, extra: 1 }, { ...e, iss: { ...e.iss, sessionKeyId: 'ABCD' } }, { ...e, iss: { ...e.iss, sessionKeyId: '' } }, { ...e, iss: { ...e.iss, x: 1 } }]) {
      expect(after.safeParse({ key: 'buyer', hello: bad }).success).toBe(false);
    }
  });
});
