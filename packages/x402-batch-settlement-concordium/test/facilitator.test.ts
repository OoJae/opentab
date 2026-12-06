/**
 * The facilitator scheme inside @x402/core's `x402Facilitator`: `/supported`, the stateless voucher
 * checks of `verify`, and redemption (`settle` of a `{ type: "redeem" }` payload through `/redeem`).
 */
import { ClientError, signSponsoredUpdate } from '@opentab/client';
import {
  type CloseVoucherV1,
  CloseVoucherV1Codec,
  encodeSettleTabParams,
  encodeVoucherV1,
  requestHash,
  secp256k1KeyId,
  secp256k1PublicKey,
  secp256k1SignEip191,
  toHex,
  type VoucherV1,
  VoucherV1Codec,
  zeroHash,
} from '@opentab/codec';
import { batchSettlementRequirement } from '@opentab/seller';
import type { PaymentPayload, PaymentRequirements } from '@x402/core/types';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { amountDue, BatchSettlementConcordiumFacilitatorScheme, localFacilitatorClient, redeemRequirements, x402Redeemer } from '../src/index.js';
import {
  BUREAU,
  BUYER_SEED,
  BUYER_WALLET,
  GENESIS,
  LINE_ID,
  makeWorld,
  NETWORK,
  PRICE,
  SELLER_TOKEN,
  SELLER_WALLET,
  SPONSOR,
  TAB_ID,
  TERMS_URL,
  type World,
} from './world.js';

let w: World;

beforeEach(async () => {
  w = await makeWorld();
});

afterEach(async () => {
  await w.close();
});

const requirement = (over: Partial<PaymentRequirements> = {}): PaymentRequirements => ({
  ...batchSettlementRequirement({ network: NETWORK, bureau: BUREAU, sellerToken: SELLER_TOKEN, payTo: SELLER_WALLET.address, termsUrl: TERMS_URL, maxPricePerCall: PRICE }),
  ...over,
});

/** A TEST-ONLY voucher signed with the buyer seed. */
/** How the buyer signs the voucher bytes: its ed25519 session seed by default. */
type Sign = (message: Uint8Array) => Uint8Array;

function voucherPayload(over: Partial<VoucherV1> = {}, req: PaymentRequirements = requirement(), sign?: Sign): PaymentPayload {
  const v: VoucherV1 = {
    genesis: GENESIS,
    bureau: BUREAU,
    tabId: TAB_ID,
    lane: 0,
    seq: 1n,
    ackedCumulative: 0n,
    maxPrice: PRICE,
    requestHash: requestHash('GET', '/v1/quote'),
    prevReceiptHash: zeroHash(),
    issuedAt: BigInt(w.clock.now()),
    ...over,
  };
  const sig = sign === undefined ? VoucherV1Codec.sign(v, BUYER_SEED) : sign(encodeVoucherV1(v));
  return { x402Version: 2, accepted: req, payload: { tabId: v.tabId.toString(), lane: v.lane, voucher: toHex(encodeVoucherV1(v)), sig: toHex(sig) } };
}

describe('supported', () => {
  it('advertises the binding, the bureau and the sponsor', () => {
    expect(w.facilitator.getSupported()).toEqual({
      kinds: [{ x402Version: 2, scheme: 'batch-settlement', network: NETWORK, extra: { binding: 'ccd-tab/v1', bureau: { index: '4242', subindex: '0' } } }],
      extensions: [],
      signers: { 'ccd:*': [SPONSOR.address] },
    });
  });
});

describe('verify (vouchers, no seller receipts)', () => {
  it('accepts a voucher signed by the pinned session key, within limits', async () => {
    const res = await w.facilitator.verify(voucherPayload(), requirement());
    expect(res).toMatchObject({ isValid: true, payer: BUYER_WALLET.address, extra: { tabId: '9', lane: 0, seq: '1' } });
  });

  it('refuses what the bureau and the pinned key refute', async () => {
    const cases: [PaymentPayload, PaymentRequirements, string][] = [];
    const tampered = voucherPayload();
    const p = tampered.payload as Record<string, string>;
    const bytes = Buffer.from(p['voucher'] as string, 'hex');
    bytes[92] = (bytes[92] as number) ^ 0xff;
    cases.push([{ ...tampered, payload: { ...p, voucher: bytes.toString('hex') } }, requirement(), 'bad_signature']);
    const other = requirement({ extra: { ...requirement().extra, sellerToken: '78' } });
    cases.push([voucherPayload({}, other), other, 'wrong_seller']);
    cases.push([voucherPayload({ maxPrice: PRICE - 1n }), requirement(), 'max_price_too_low']);
    cases.push([voucherPayload({ lane: 9 }), requirement(), 'lane_out_of_range']);
    cases.push([voucherPayload({ issuedAt: BigInt(w.clock.now() - 300_000) }), requirement(), 'voucher_stale']);
    cases.push([voucherPayload({ tabId: 99n }), requirement(), 'unknown_tab']);
    for (const [payload, req, reason] of cases) {
      expect(await w.facilitator.verify(payload, req), reason).toMatchObject({ isValid: false, invalidReason: reason });
    }
  });

  it('verifies in the scheme of the line’s pinned key: EIP-191 on an EVM line, and no signature of the other scheme', async () => {
    const secret = new Uint8Array(32).fill(7);
    const evmSign: Sign = (m) => secp256k1SignEip191(m, secret);
    const line = w.bureau.lines.get(LINE_ID)!;
    w.bureau.lines.set(LINE_ID, { ...line, sessionKey: secp256k1KeyId(secp256k1PublicKey(secret), 'eip155:84532') });
    expect(await w.facilitator.verify(voucherPayload({}, requirement(), evmSign), requirement())).toMatchObject({ isValid: true, payer: BUYER_WALLET.address });
    expect(await w.facilitator.verify(voucherPayload(), requirement())).toMatchObject({ isValid: false, invalidReason: 'bad_signature' });
    // An EVM signature on the ed25519 line (past the spend gate's 30 s line cache).
    w.bureau.lines.set(LINE_ID, line);
    w.clock.ms += 31_000;
    expect(await w.facilitator.verify(voucherPayload({}, requirement(), evmSign), requirement())).toMatchObject({ isValid: false, invalidReason: 'bad_signature' });
    // A pinned key that is no buyer session key (an uncompressed EVM key).
    w.bureau.lines.set(LINE_ID, { ...line, sessionKey: { namespace: 'eip155:84532', keyType: 'secp256k1-uncompressed', publicKey: new Uint8Array(65).fill(4) } });
    w.clock.ms += 31_000;
    expect(await w.facilitator.verify(voucherPayload({}, requirement(), evmSign), requirement())).toMatchObject({ isValid: false, invalidReason: 'key_not_bound' });
  });

  it('accepts issued_at up to 120 s old and 15 s ahead of its clock, as the seller does', async () => {
    // Late enough that two minutes back is still after the tab opened.
    w.clock.ms += 600_000;
    const now = w.clock.now();
    for (const [issuedAt, ok] of [
      [now - 120_000, true],
      [now - 120_001, false],
      [now + 15_000, true],
      [now + 15_001, false],
      [now + 120_000, false],
    ] as const) {
      const res = await w.facilitator.verify(voucherPayload({ issuedAt: BigInt(issuedAt) }), requirement());
      expect(res, String(issuedAt - now)).toMatchObject(ok ? { isValid: true } : { isValid: false, invalidReason: 'voucher_stale' });
    }
  });

  it("refuses a voucher dated at or after the tab's close request", async () => {
    const now = w.clock.now();
    // check_spend is asked last; these refusals come from the views alone.
    w.bureau.tabs.set(TAB_ID, { ...w.bureau.tabs.get(TAB_ID)!, closeRequestedAt: BigInt(now + 5_000) });
    expect(await w.facilitator.verify(voucherPayload({ issuedAt: BigInt(now + 5_000) }), requirement())).toMatchObject({ isValid: false, invalidReason: 'tab_not_active' });
    expect((await w.facilitator.verify(voucherPayload({ issuedAt: BigInt(now + 4_999) }), requirement())).invalidMessage ?? '').not.toMatch(/close request/);
  });

  it("refuses a voucher dated at or after the line's valid_until", async () => {
    const now = w.clock.now();
    w.bureau.lines.set(LINE_ID, { ...w.bureau.lines.get(LINE_ID)!, validUntil: BigInt(now + 3_000) });
    expect(await w.facilitator.verify(voucherPayload({ issuedAt: BigInt(now + 3_000) }), requirement())).toMatchObject({ isValid: false, invalidReason: 'line_expired' });
    expect(await w.facilitator.verify(voucherPayload({ issuedAt: BigInt(now + 2_999) }), requirement())).toMatchObject({ isValid: true });
  });

  it('refuses a tab check_spend refuses', async () => {
    w.bureau.tabs.set(TAB_ID, { ...w.bureau.tabs.get(TAB_ID)!, status: 'Defaulted' });
    expect(await w.facilitator.verify(voucherPayload(), requirement())).toMatchObject({ isValid: false, invalidReason: 'tab_not_active' });
  });

  it('refuses another scheme or network', async () => {
    const exact = requirement({ scheme: 'exact' });
    // x402Facilitator routes by scheme and network: nothing else is registered here.
    await expect(w.facilitator.verify({ ...voucherPayload(), accepted: exact }, exact)).rejects.toThrow(/No facilitator registered for scheme: exact/);
    const scheme = w.facilitatorScheme;
    expect(await scheme.verify(voucherPayload(), exact)).toMatchObject({ isValid: false, invalidReason: 'unsupported_scheme' });
    const mainnet = requirement({ network: 'ccd:9dd9ca4d19e9393877d2c44b70f89acb' });
    expect(await scheme.verify({ ...voucherPayload(), accepted: mainnet }, mainnet)).toMatchObject({ isValid: false, invalidReason: 'wrong_network' });
    expect(await scheme.verify({ ...voucherPayload(), accepted: exact }, requirement())).toMatchObject({ isValid: false, invalidReason: 'accepted_mismatch' });
  });

  it('never settles a voucher: value moves at redemption', async () => {
    const res = await w.facilitator.settle(voucherPayload(), requirement());
    expect(res).toMatchObject({ success: false, errorReason: 'invalid_payload_type', transaction: '' });
    expect(w.redeem.calls).toHaveLength(0);
  });
});

describe('redemption', () => {
  /** A TEST-ONLY buyer close of lane 0 at `total`, as a sponsored settleTab from the buyer wallet. */
  async function redemption(total: bigint, attach: bigint = total, sponsor: string = SPONSOR.address): Promise<string> {
    const close: CloseVoucherV1 = {
      genesis: GENESIS,
      bureau: BUREAU,
      tabId: TAB_ID,
      cycle: 0,
      lanes: [{ lane: 0, seq: 2n, chargedCumulative: total, lastReceiptHash: zeroHash() }],
      total,
      issuedAt: BigInt(w.clock.now()),
    };
    return signSponsoredUpdate({
      sender: BUYER_WALLET.signer,
      sponsor,
      bureau: BUREAU,
      entrypoint: 'settleTab',
      parameter: encodeSettleTabParams({ close, buyerSig: CloseVoucherV1Codec.sign(close, BUYER_SEED), ackSig: null }),
      amount: attach,
      executionEnergy: 3_600n,
      nonce: 7n,
      expiry: BigInt(Math.floor(w.clock.now() / 1000) + 300),
    });
  }

  const redeemPayload = (transaction: string, req: PaymentRequirements): PaymentPayload => ({
    x402Version: 2,
    accepted: req,
    payload: { type: 'redeem', tabId: TAB_ID.toString(), transaction },
  });

  it('verifies and forwards one sponsored settleTab; the CCD reaches the seller wallet in that transaction', async () => {
    const tx = await redemption(2n * PRICE);
    const req = redeemRequirements({ network: NETWORK, bureau: BUREAU, payTo: SELLER_WALLET.address, amount: 2n * PRICE });
    expect(await w.facilitator.verify(redeemPayload(tx, req), req)).toMatchObject({ isValid: true, payer: BUYER_WALLET.address, extra: { amount: '2000' } });
    const res = await w.facilitator.settle(redeemPayload(tx, req), req);
    expect(res).toMatchObject({ success: true, network: NETWORK, payer: BUYER_WALLET.address, amount: '2000', extra: { tabId: '9' } });
    expect(res.transaction).toMatch(/^[0-9a-f]{64}$/);
    expect(w.redeem.calls).toEqual([{ tabId: TAB_ID, transaction: tx }]);
    expect(w.bureau.received.get(SELLER_WALLET.address)).toBe(2n * PRICE);
    expect(w.bureau.balance).toBe(0n);
  });

  it('refuses before /redeem what the contract would refuse', async () => {
    const tx = await redemption(2n * PRICE);
    const ok = redeemRequirements({ network: NETWORK, bureau: BUREAU, payTo: SELLER_WALLET.address, amount: 2n * PRICE });
    const cases: [PaymentPayload, PaymentRequirements, string][] = [
      [redeemPayload(tx, { ...ok, amount: '1999' }), { ...ok, amount: '1999' }, 'amount_mismatch'],
      [redeemPayload(tx, { ...ok, payTo: BUYER_WALLET.address }), { ...ok, payTo: BUYER_WALLET.address }, 'payto_not_seller_wallet'],
      [redeemPayload(await redemption(2n * PRICE, PRICE), { ...ok, amount: '1000' }), { ...ok, amount: '1000' }, 'amount_mismatch'],
      [redeemPayload('00ff', ok), ok, 'invalid_transaction'],
      [{ ...redeemPayload(tx, ok), payload: { type: 'redeem', tabId: '10', transaction: tx } }, ok, 'tab_id_mismatch'],
      // Another account named as sponsor: this facilitator would pay a fee it did not agree to.
      [redeemPayload(await redemption(2n * PRICE, 2n * PRICE, BUYER_WALLET.address), ok), ok, 'not_sponsored'],
    ];
    for (const [payload, req, reason] of cases) {
      expect(await w.facilitator.settle(payload, req), reason).toMatchObject({ success: false, errorReason: reason });
    }
    expect(w.redeem.calls).toHaveLength(0);
  });

  it('fails closed without sponsor accounts: no sponsor is its own', async () => {
    const bare = new BatchSettlementConcordiumFacilitatorScheme({ genesis: GENESIS, bureau: BUREAU, views: w.bureau, redeem: w.redeem, now: w.clock.now });
    const req = redeemRequirements({ network: NETWORK, bureau: BUREAU, payTo: SELLER_WALLET.address, amount: 2n * PRICE });
    const payload = redeemPayload(await redemption(2n * PRICE), req);
    expect(await bare.verify(payload, req)).toMatchObject({ isValid: false, invalidReason: 'not_sponsored' });
    expect(await bare.settle(payload, req)).toMatchObject({ success: false, errorReason: 'not_sponsored' });
    expect(w.redeem.calls).toHaveLength(0);
  });

  it('refuses a redemption it cannot check against the tab: no bureau views (MIS-1)', async () => {
    const blind = new BatchSettlementConcordiumFacilitatorScheme({ genesis: GENESIS, bureau: BUREAU, redeem: w.redeem, now: w.clock.now, signers: [SPONSOR.address] });
    const req = redeemRequirements({ network: NETWORK, bureau: BUREAU, payTo: SELLER_WALLET.address, amount: 2n * PRICE });
    const payload = redeemPayload(await redemption(2n * PRICE), req);
    expect(await blind.verify(payload, req)).toMatchObject({ isValid: false, invalidReason: 'views_unavailable' });
    expect(await blind.settle(payload, req)).toMatchObject({ success: false, errorReason: 'views_unavailable' });
    expect(w.redeem.calls).toHaveLength(0);
  });

  it('amountDue refuses a close whose total is below what is already settled', () => {
    // Unreachable on a consistent chain view (settled_total is the sum of the recorded lanes); pinned anyway.
    const close: CloseVoucherV1 = { genesis: GENESIS, bureau: BUREAU, tabId: TAB_ID, cycle: 0, lanes: [], total: 1000n, issuedAt: 0n };
    expect(amountDue({ lanes: [{ seq: 2n, chargedCumulative: 1000n }], maxLanes: 1, settledTotal: 1000n }, close)).toBe(0n);
    expect(amountDue({ lanes: [{ seq: 2n, chargedCumulative: 1000n }], maxLanes: 1, settledTotal: 1500n }, close)).toBeNull();
  });

  it('a redemption still waiting for finalization is settlement_pending with its transaction hash', async () => {
    const tx = await redemption(2n * PRICE);
    const req = redeemRequirements({ network: NETWORK, bureau: BUREAU, payTo: SELLER_WALLET.address, amount: 2n * PRICE });
    w.redeem.failNext = new ClientError('finalization_timeout', 'not finalized yet', { status: 504, details: { txHash: 'a'.repeat(64) } });
    expect(await w.facilitator.settle(redeemPayload(tx, req), req)).toMatchObject({ success: false, errorReason: 'settlement_pending', transaction: 'a'.repeat(64) });
    // @opentab/client's SponsoredSender resends on finalization_timeout; x402Redeemer maps it back.
    const redeemer = x402Redeemer({ facilitator: localFacilitatorClient(w.facilitator), network: NETWORK, bureau: BUREAU, chain: w.bureau.clientChain() });
    w.redeem.failNext = new ClientError('finalization_timeout', 'not finalized yet', { status: 504, details: { txHash: 'a'.repeat(64) } });
    await expect(redeemer.redeem(TAB_ID, tx)).rejects.toSatisfy((e: unknown) => e instanceof ClientError && e.code === 'finalization_timeout');
    expect(await redeemer.redeem(TAB_ID, tx)).toMatchObject({ amount: 2n * PRICE });
    expect(w.bureau.received.get(SELLER_WALLET.address)).toBe(2n * PRICE);
  });
});
