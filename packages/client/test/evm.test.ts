/**
 * The buyer side on a line whose session key is an EVM key (spec §1.2): keyd holds a secp256k1
 * key bound as `eip155:84532` / `secp256k1-compressed`, and every buyer signature is EIP-191
 * `personal_sign` (64-byte `r‖s`, low S) over the same bytes an ed25519 key signs. These tests
 * run the ed25519 flows of client.test.ts, tab.test.ts and cycles.test.ts with that key:
 *
 * - the handshake names the key by `iss.sessionKeyId`, and openTab carries the agreement signed by it;
 * - paid calls send vouchers on several lanes that the seller verifies under the line's key id;
 * - the close, the status request and the vouchers a seller snapshot sends back verify under it;
 * - a restarted buyer, and one whose keyd was restored from a backup, resync from the snapshot.
 *
 * Seller keys and seller-signed messages (receipts, close acks) stay ed25519.
 */
import { AccountTransactionType, AccountTransactionV1, Parameter } from '@concordium/web-sdk';
import {
  agreementHash,
  bytesEqual,
  closeAckFor,
  CloseAckV1Codec,
  CloseVoucherV1Codec,
  decodeOpenTabParams,
  decodeSettleTabParams,
  decodeVoucherV1,
  ed25519KeyId,
  encodeExternalKeyId,
  type ExternalKeyId,
  fromHex,
  type OpenTabParams,
  PROOF_SCHEME_ETHEREUM_PERSONAL_SIGN,
  PROOF_SCHEME_SOLANA_ED25519,
  secp256k1KeyId,
  secp256k1PublicKey,
  secp256k1SignEip191,
  type SellerView,
  sessionKeyIdHex,
  type SettleTabParams,
  sha256,
  type Standing,
  TabAgreementV1Codec,
  toHex,
  utf8,
  verifyHello,
  VoucherV1Codec,
} from '@opentab/codec';
import { createHandshakeHandler, type HandshakeChain, HandshakeResponder, inProcessTransport } from '@opentab/handshake';
import { type LocalSigners, MemoryStateStore } from '@opentab/keyd';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ClientError, OpenTabClient, SponsoredSender, Tab, type TabDeps } from '../src/index.js';
import {
  BUREAU,
  BUYER_KEY,
  BUYER_PUB,
  BUYER_SEED,
  Clock,
  EVM_BUYER,
  EVM_KEY,
  EVM_PUB,
  FakeChain,
  FakeFacilitator,
  FakeSeller,
  GENESIS,
  LINE_ID,
  lineView,
  NETWORK,
  ORIGIN,
  PRICE,
  SELLER_PUB,
  SELLER_SEED,
  signers,
  TAB_ID,
  T0,
  tabView,
  testSeed,
  testWallet,
} from './helpers.js';

const WALLET = testWallet('buyer wallet');
const CCD = 1_000_000n;
const ZERO: Standing = { k: 0, openLimits: 0n, openDefaults: 0, flagUntil: 0n, defaultsTotal: 0, onTimeCycles: 0 };
const SELLER_OWNER = new Uint8Array(32).fill(1);
const SELLER_WALLET = new Uint8Array(32).fill(2);
const BUYER_OWNER = new Uint8Array(32).fill(3);
const TERMS = utf8('{"terms":"TEST-ONLY seller terms"}');
const TERMS_PATH = '/.well-known/ccd-tab/terms';
/** Another TEST-ONLY EVM key: never the line's. */
const OTHER_EVM_SECRET = testSeed('another evm session key');
const OTHER_EVM_KEY = secp256k1KeyId(secp256k1PublicKey(OTHER_EVM_SECRET));

const failsWith = (c: string) => (e: unknown) => e instanceof ClientError && e.code === c;
const sameKey = (a: ExternalKeyId, b: ExternalKeyId): boolean => bytesEqual(encodeExternalKeyId(a), encodeExternalKeyId(b));

let clock: Clock;
let s: LocalSigners;
let chain: FakeChain;
let facilitator: FakeFacilitator;
let seller: FakeSeller;

/** The settleTab (or openTab) parameters of a submitted or redeemed transaction. */
function updateParams(hex: string): { message: Uint8Array; amount: bigint } {
  const tx = AccountTransactionV1.deserialize(Uint8Array.from(Buffer.from(hex, 'hex')).buffer);
  if (tx.payload.type !== AccountTransactionType.Update) throw new Error('not an update');
  return { message: Uint8Array.from(Parameter.toBuffer(tx.payload.message)), amount: tx.payload.amount.microCcdAmount };
}

const settleParams = (hex: string): SettleTabParams => decodeSettleTabParams(updateParams(hex).message);
const openParams = (hex: string): OpenTabParams => decodeOpenTabParams(updateParams(hex).message);

beforeEach(async () => {
  clock = new Clock();
  chain = new FakeChain();
  // The line pins the EVM key; keyd holds it.
  chain.line = lineView({ sessionKey: EVM_KEY });
  facilitator = new FakeFacilitator();
  // Applies a redeemed close to the chain, like settleTab.
  facilitator.onRedeem = (hex) => {
    const params = settleParams(hex);
    const lanes = chain.tab.lanes.map((l, i) => {
      const st = params.close.lanes.find((x) => x.lane === i);
      return st === undefined ? l : { seq: st.seq, chargedCumulative: st.chargedCumulative };
    });
    chain.tab = { ...chain.tab, lanes, settledTotal: params.close.total, lastSettledCycle: params.close.cycle };
    return updateParams(hex).amount;
  };
  s = await signers(clock, chain.tab, EVM_BUYER);
  seller = new FakeSeller(clock, SELLER_SEED, EVM_KEY);
});

afterEach(async () => {
  await s.keyring.close();
});

describe('keyd holds the EVM key the line pins', () => {
  it('reports the line key id: eip155:84532 / secp256k1-compressed, 33 bytes', async () => {
    const id = await s.buyer.keyId();
    expect(sameKey(id, EVM_KEY)).toBe(true);
    expect(toHex(await s.buyer.publicKey())).toBe(toHex(EVM_PUB));
  });
});

describe('openTab on an EVM line', () => {
  /** The registry and bureau as both sides of the handshake read them: buyer agent 5 on line 3 (EVM key), seller agent 77. */
  const registry: HandshakeChain = {
    lineOf: (id) => chain.lineOf(id),
    sellerOf: async (token) => (token === 77n ? sellerRecord() : null),
    standingOf: async () => ZERO,
    agentOf: async (tokenId) => ({
      tokenId,
      ownerAccount: tokenId === 77n ? SELLER_OWNER : BUYER_OWNER,
      agentUri: null,
      metadataHash: null,
      externalReference: null,
      agentWallet: tokenId === 77n ? SELLER_WALLET : new Uint8Array(32).fill(4),
      status: 'Active',
      registeredAt: 0n,
      revokedAt: null,
      revocationReason: null,
      onChainMetadata: [],
    }),
    ownerOfKey: async (externalKey) => {
      if (sameKey(externalKey, ed25519KeyId(SELLER_PUB))) {
        return { owner: SELLER_OWNER, externalKey, proofScheme: PROOF_SCHEME_SOLANA_ED25519, metadata: [], status: 'Active', lastUpdated: 0n };
      }
      if (sameKey(externalKey, EVM_KEY)) {
        return { owner: BUYER_OWNER, externalKey, proofScheme: PROOF_SCHEME_ETHEREUM_PERSONAL_SIGN, metadata: [], status: 'Active', lastUpdated: 0n };
      }
      return null;
    },
    registryModulesOk: async () => true,
  };

  function sellerRecord(): SellerView {
    return {
      owner: SELLER_OWNER,
      wallet: SELLER_WALLET,
      idp: 0,
      createdAt: 0n,
      sessionKey: ed25519KeyId(SELLER_PUB),
      policy: { maxTabLimit: 100n * CCD, minBuyerTier: 0, minBuyerK: 0, minCycleMs: 60_000n, maxCycleMs: 86_400_000n, maxNewTabsPerDay: 10, priceScheduleHash: new Uint8Array(32), admitBadgeInvalid: false },
      registeredAt: 0n,
      day: BigInt(T0) / 86_400_000n,
      tabsToday: 0,
    };
  }

  /**
   * A client whose seller answers the handshake in process (keyd's seller key), serves its terms
   * and its paid routes (`seller`). `hellos` records each hello envelope the client sends.
   */
  function opener(hellos: unknown[]): OpenTabClient {
    const responder = new HandshakeResponder({
      chain: registry,
      signer: s.seller,
      genesis: GENESIS,
      bureau: BUREAU,
      sellerToken: 77n,
      publicUrls: [`${ORIGIN}/.well-known/ccd-tab/handshake`],
      termsHash: sha256(TERMS),
      now: clock.now,
    });
    const inner = inProcessTransport(createHandshakeHandler(responder));
    const fetchImpl: typeof fetch = (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      return new URL(url).pathname === TERMS_PATH ? Promise.resolve(new Response(TERMS, { status: 200 })) : seller.fetch(input, init);
    };
    return new OpenTabClient({
      genesis: GENESIS,
      bureau: BUREAU,
      buyerToken: 5n,
      lineId: LINE_ID,
      signer: s.buyer,
      wallet: WALLET,
      chain,
      facilitator,
      handshakeChain: registry,
      handshakeTransport: { post: (url, body, opts) => (hellos.push(JSON.parse(body)), inner.post(url, body, opts)) },
      fetch: fetchImpl,
      now: clock.now,
      reconcile: { attempts: 1, delayMs: 1 },
    });
  }

  const request = { url: `${ORIGIN}/v1/a`, sellerToken: 77n, limit: 1_000_000n, cycleMs: 600_000n, maxLanes: 4, maxPricePerCall: PRICE } as const;

  beforeEach(() => {
    // Tab 9 is not the new tab until an openTab lands it.
    chain.tab = tabView({ agreementHash: new Uint8Array(32).fill(0xee) });
    // The node takes the openTab: the tab is on the line with its agreement, and the wallet nonce is used.
    facilitator.onSubmit = (hex) => {
      chain.tab = tabView({ agreementHash: agreementHash(openParams(hex).agreement) });
      chain.nonce = 6n;
    };
  });

  it('names the key by iss.sessionKeyId, opens with the agreement signed by it, pays on lanes and settles', async () => {
    const hellos: unknown[] = [];
    const opened = await opener(hellos).openTab(request);
    expect(opened.tab.tabId).toBe(TAB_ID);

    // The hello: iss.sessionKeyId (the serialized key id), no iss.sessionKey, signed with EIP-191.
    expect(hellos).toHaveLength(1);
    const envelope = hellos[0] as { hello: { iss: Record<string, unknown> }; sig: string };
    expect(envelope.hello.iss['sessionKeyId']).toBe(sessionKeyIdHex(EVM_KEY));
    expect(Object.hasOwn(envelope.hello.iss, 'sessionKey')).toBe(false);
    expect(verifyHello(envelope.hello as never, fromHex(envelope.sig), EVM_KEY)).toBe(true);
    expect(verifyHello(envelope.hello as never, fromHex(envelope.sig), BUYER_PUB)).toBe(false);

    // The openTab parameters: the agreement the handshake agreed, the buyer's 64-byte EIP-191
    // signature under the line's key id and the seller's ed25519 one.
    expect(facilitator.submitted).toHaveLength(1);
    const params = openParams(facilitator.submitted[0]!);
    expect(toHex(agreementHash(params.agreement))).toBe(toHex(agreementHash(opened.handshake.agreement)));
    expect(params.agreement.lineId).toBe(LINE_ID);
    expect(params.buyerSig).toHaveLength(64);
    expect(TabAgreementV1Codec.verifySession(params.agreement, params.buyerSig, EVM_KEY)).toBe(true);
    expect(TabAgreementV1Codec.verifySession(params.agreement, params.buyerSig, OTHER_EVM_KEY)).toBe(false);
    expect(TabAgreementV1Codec.verifySession(params.agreement, params.buyerSig, BUYER_KEY)).toBe(false);
    expect(TabAgreementV1Codec.verify(params.agreement, params.sellerSig, SELLER_PUB)).toBe(true);

    // Paid calls on the opened tab, then its settlement.
    const tab = opened.tab;
    await Promise.all([1, 2, 3, 4].map((i) => tab.fetch(`${ORIGIN}/v1/b?i=${i}`)));
    expect(tab.status()).toMatchObject({ calls: 4, receiptedTotal: 4n * PRICE });
    expectEvmVouchers();
    clock.ms += 1_000;
    const settlement = await tab.settle({ through: 'current' });
    expect(settlement).toMatchObject({ cycle: 0, total: 4n * PRICE, amount: 4n * PRICE, acked: true });
    expect(CloseVoucherV1Codec.verifySession(settlement!.close, settlement!.closeSig, EVM_KEY)).toBe(true);
    expect(settleParams(facilitator.redeemed[0]!.transaction).buyerSig).toEqual(settlement!.closeSig);
  });

  it('refuses to open when the line pins another key than keyd holds, before any hello is sent', async () => {
    chain.line = lineView({ sessionKey: OTHER_EVM_KEY });
    const hellos: unknown[] = [];
    await expect(opener(hellos).openTab(request)).rejects.toMatchObject({ name: 'HandshakeError', code: 'key_mismatch' });
    expect([hellos.length, facilitator.submitted.length]).toEqual([0, 0]);
  });
});

describe('a tab on an EVM line', () => {
  function makeTab(over: Partial<TabDeps> = {}): Tab {
    return new Tab({
      tabId: TAB_ID,
      view: chain.tab,
      genesis: GENESIS,
      bureau: BUREAU,
      network: NETWORK,
      origin: ORIGIN,
      signer: s.buyer,
      wallet: WALLET,
      chain,
      sender: new SponsoredSender({ chain, facilitator, bureau: BUREAU, now: clock.now, reconcile: { attempts: 3 }, sleep: async () => undefined }),
      fetch: seller.fetch,
      now: clock.now,
      maxPricePerCall: PRICE,
      ...over,
    });
  }

  it('pays concurrent calls on several lanes with EIP-191 vouchers the seller verifies under the line key', async () => {
    const tab = makeTab();
    await Promise.all([1, 2, 3, 4, 5, 6].map((i) => tab.fetch(`${ORIGIN}/v1/b?i=${i}`, { method: 'POST', body: `body ${i}` })));
    const st = tab.status();
    expect(st).toMatchObject({ calls: 6, receiptedTotal: 6n * PRICE, outstanding: 6n * PRICE });
    expect(st.lanes.filter((l) => l.seq > 0n).length).toBeGreaterThan(1);
    expectEvmVouchers();
  });

  it('is refused by a seller that verifies vouchers under another key', async () => {
    seller = new FakeSeller(clock, SELLER_SEED, BUYER_KEY);
    const res = await makeTab().fetch(`${ORIGIN}/v1/a`);
    expect(res.status).toBe(402);
    expect(await res.json()).toEqual({ error: 'bad_signature' });
  });

  it('closes every lane with an EIP-191 close, collects the ed25519 ack and redeems the amount due', async () => {
    const tab = makeTab();
    await Promise.all(Array.from({ length: 5 }, (_, i) => tab.fetch(`${ORIGIN}/v1/a?i=${i}`)));
    clock.ms += 1_000;
    const st = (await tab.settle({ through: 'current' }))!;
    expect(st).toMatchObject({ cycle: 0, total: 5n * PRICE, amount: 5n * PRICE, acked: true });
    expect(st.closeSig).toHaveLength(64);
    expect(CloseVoucherV1Codec.verifySession(st.close, st.closeSig, EVM_KEY)).toBe(true);
    expect(CloseVoucherV1Codec.verifySession(st.close, st.closeSig, OTHER_EVM_KEY)).toBe(false);
    expect(CloseAckV1Codec.verify(closeAckFor(st.close), st.ackSig!, SELLER_PUB)).toBe(true);
    const params = settleParams(facilitator.redeemed[0]!.transaction);
    expect(params.buyerSig).toEqual(st.closeSig);
    expect(params.ackSig).toEqual(st.ackSig);
    expect(tab.status()).toMatchObject({ settledTotal: 5n * PRICE, outstanding: 0n });
  });

  it('signs the status request with the line key: the seller answers it, and one pinned to another key answers 401', async () => {
    const tab = makeTab();
    await tab.fetch(`${ORIGIN}/v1/a`);
    await tab.resync();
    expect(seller.statusReads).toBe(1);
    const other = new FakeSeller(clock, SELLER_SEED, OTHER_EVM_KEY);
    await expect(makeTab({ fetch: other.fetch }).resync()).rejects.toSatisfy(failsWith('unauthorized'));
    expect(other.statusReads).toBe(0);
  });

  it('after a restart, resyncs every lane from the seller snapshot (vouchers checked under the EVM key) and goes on', async () => {
    const tab = makeTab();
    await Promise.all([1, 2, 3].map(() => tab.fetch(`${ORIGIN}/v1/a`)));
    const restarted = makeTab();
    expect(restarted.status().receiptedTotal).toBe(0n);
    await restarted.resync();
    expect(restarted.status().receiptedTotal).toBe(3n * PRICE);
    expect(restarted.status().lanes.every((l) => !l.blocked)).toBe(true);
    expect((await restarted.fetch(`${ORIGIN}/v1/a`)).status).toBe(200);
    clock.ms += 1_000;
    expect(await restarted.settle({ through: 'current' })).toMatchObject({ cycle: 0, total: 4n * PRICE, acked: true });
  });

  it('after a keyd restore, resyncs a lane only from a receipt whose voucher the line key signed, then pays and settles', async () => {
    // A one-lane tab, with keyd's backup taken before any call.
    await s.keyring.close();
    chain.tab = tabView({ maxLanes: 1, lanes: [{ seq: 0n, chargedCumulative: 0n }] });
    const store = new MemoryStateStore();
    s = await signers(clock, chain.tab, { ...EVM_BUYER, store });
    const backup = store.snapshot()!;
    const tab = makeTab();
    await tab.fetch(`${ORIGIN}/v1/a`);
    await tab.fetch(`${ORIGIN}/v1/a`);
    await s.keyring.close();
    s = await signers(clock, chain.tab, { ...EVM_BUYER, store: new MemoryStateStore({ snapshot: backup, restored: true }) });
    const restarted = makeTab();

    // Receipt 2 with its voucher signed by another EVM key, or by an ed25519 key, does not move the lane.
    const honest = seller.heads.get(0)!;
    const voucher = honest.voucher!;
    for (const forged of [secp256k1SignEip191(voucher, OTHER_EVM_SECRET), VoucherV1Codec.sign(decodeVoucherV1(voucher), BUYER_SEED)]) {
      seller.heads.set(0, { ...honest, voucherSig: forged });
      await restarted.resync();
      expect(restarted.status().lanes[0]).toMatchObject({ seq: 0n, blocked: true });
    }
    await expect(restarted.fetch(`${ORIGIN}/v1/b`)).rejects.toSatisfy(failsWith('no_usable_lane'));

    // The honest snapshot resyncs keyd and the tab; the lane goes on and settles.
    seller.heads.set(0, honest);
    await restarted.resync();
    expect(restarted.status().lanes[0]).toMatchObject({ seq: 2n, cumulative: 2n * PRICE, blocked: false });
    expect((await restarted.fetch(`${ORIGIN}/v1/b`)).status).toBe(200);
    clock.ms += 1_000;
    const st = (await restarted.settle({ through: 'current' }))!;
    expect(st).toMatchObject({ cycle: 0, total: 3n * PRICE, amount: 3n * PRICE, acked: true });
    expect(CloseVoucherV1Codec.verifySession(st.close, st.closeSig, EVM_KEY)).toBe(true);
  });
});

/** Every voucher the seller holds is a 64-byte EIP-191 signature by the line's EVM key, never an ed25519 one. */
function expectEvmVouchers(): void {
  expect(seller.heads.size).toBeGreaterThan(0);
  for (const head of seller.heads.values()) {
    const v = decodeVoucherV1(head.voucher!);
    expect(head.voucherSig).toHaveLength(64);
    expect(VoucherV1Codec.verifySession(v, head.voucherSig!, EVM_KEY)).toBe(true);
    expect(VoucherV1Codec.verifySession(v, head.voucherSig!, BUYER_KEY)).toBe(false);
  }
}
