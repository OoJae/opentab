/**
 * The dry run's signing check, before the bureau accepts EVM keys: a throwaway secp256k1 buyer key
 * (32 random bytes, in memory only, never written or bound) and a throwaway ed25519 seller key on
 * an in-process keyd keyring (@opentab/keyd `createLocalSigners`: keyd's roles, checks and voucher
 * policy, without a daemon) sign each message of the run's EVM tab the way --execute does, and each
 * signature is checked as the contract checks it:
 *
 * - TabAgreementV1, a VoucherV1 and a CloseVoucherV1 by the EVM key: EIP-191 `personal_sign`,
 *   64-byte `r‖s`, low S, under the key id (`verifySession`), and none of them as an ed25519 one;
 * - the agreement, a ReceiptV1, the CloseAckV1 and a ReportV1 over the EVM-signed voucher by the
 *   seller's ed25519 key;
 * - the EVM line's ConsentAttestationV1 by a throwaway CI attestor, and the openLine parameter
 *   pinning the EVM key id;
 * - the key's 65-byte CIS-8 `ethereum-personal-sign` proof for CI_OWNER, whose registerExternalKey
 *   parameter the dry run then asks the node to dry-run (InvokeInstance, read-only).
 *
 * Nothing is sent and no file is read or written. The keys are dropped when the check ends.
 */
import { randomBytes } from 'node:crypto';
import {
  accountAddressFromBase58,
  CloseAckV1Codec,
  closeAckFor,
  CloseVoucherV1Codec,
  cis8EvmCanonicalMessage,
  commitmentId,
  ConsentAttestationV1Codec,
  decodeOpenLineParams,
  decodeOpenTabParams,
  decodeReportDefaultParams,
  ed25519KeyId,
  encodeCis8EvmRegisterParams,
  encodeOpenLineParams,
  encodeOpenTabParams,
  encodeReportDefaultParams,
  encodeSettleTabParams,
  externalKeyIdEqual,
  type ExternalKeyId,
  ReceiptV1Codec,
  ReportV1Codec,
  reportFor,
  requestHash,
  sessionKeyScheme,
  sha256,
  type TabAgreementV1,
  TabAgreementV1Codec,
  TESTNET_CIS8,
  testnetGenesis,
  utf8,
  verifySessionSignature,
  type VoucherV1,
  VoucherV1Codec,
} from '@opentab/codec';
import { createLocalSigners, keyFromSecp256k1Secret } from '@opentab/keyd';
import { ACCOUNTS, BUREAU, PRICE } from '../config.js';
import { EVM_CI, EVM_TAB, evmLineMessages, openTabSignatureProblems, reportSignatureProblems, settleSignatureProblems } from './plan.js';

export interface SigningCheck {
  /** What held, in a few words each. */
  readonly checked: string[];
  /** What did not. */
  readonly problems: string[];
  /** The throwaway key's registerExternalKey parameter for CI_OWNER (for the node's dry run); null when it could not be built. */
  readonly cis8Parameter: Uint8Array | null;
}

/** A fresh secp256k1 secret in 1..n-1 (keyd draws one the same way). */
function throwawaySecret(): Uint8Array {
  for (;;) {
    const candidate = new Uint8Array(randomBytes(32));
    try {
      keyFromSecp256k1Secret('throwaway', 'buyer', candidate).secret.destroy();
      return candidate;
    } catch {
      candidate.fill(0);
    }
  }
}

/** Runs the check (see the module comment). `nowMs` is keyd's clock (default: now). */
export async function localSigningCheck(nowMs: number = Date.now()): Promise<SigningCheck> {
  const checked: string[] = [];
  const problems: string[] = [];
  const expect = (ok: boolean, what: string): void => {
    if (ok) checked.push(what);
    else problems.push(what);
  };
  const genesis = testnetGenesis();
  const secret = throwawaySecret();
  const ciOwner = accountAddressFromBase58(ACCOUNTS.CI_OWNER);
  const s = await createLocalSigners({
    bureau: BUREAU,
    genesis,
    buyerSeed: secret,
    buyerKeyType: 'secp256k1',
    buyerNamespace: EVM_CI.namespace,
    ciOwners: [ciOwner],
    now: () => nowMs,
  });
  let cis8Parameter: Uint8Array | null = null;
  try {
    const keyId: ExternalKeyId = await s.buyer.keyId();
    const sellerPub = await s.seller.publicKey();
    expect(
      sessionKeyScheme(keyId) === 'secp256k1' && keyId.namespace === EVM_CI.namespace && keyId.keyType === EVM_CI.keyType && keyId.publicKey.length === 33,
      `keyd's key id is ${EVM_CI.namespace} / ${EVM_CI.keyType}, 33 bytes`,
    );
    const now = BigInt(nowMs);
    // An ed25519 key id over the same 32 bytes after the prefix: a signature of one scheme must never verify under the other.
    const notEd25519 = (sig: Uint8Array, message: Uint8Array): boolean => !verifySessionSignature(ed25519KeyId(keyId.publicKey.subarray(1)), sig, message);

    // The line: the CI attestor's attestation and the openLine parameter that pins the EVM key.
    const line = evmLineMessages(keyId, now, 1n);
    const attestationSig = await s.ciAttestor.signAttestation(line.attestation);
    expect(ConsentAttestationV1Codec.verify(line.attestation, attestationSig, await s.ciAttestor.publicKey(), { strict: true }), 'the EVM line’s ConsentAttestationV1 by the CI attestor (ed25519)');
    const openLine = decodeOpenLineParams(encodeOpenLineParams({ terms: line.terms, sessionKey: keyId, attestation: line.attestation, attestorKey: await s.ciAttestor.publicKey(), attestationSig }));
    expect(externalKeyIdEqual(openLine.sessionKey, keyId), 'openLine pins the EVM key id');

    // The agreement, signed by both sides.
    const tabId = 1n;
    const agreement: TabAgreementV1 = {
      genesis,
      bureau: BUREAU,
      lineId: 0n,
      sellerToken: 1n,
      sellerWallet: accountAddressFromBase58(ACCOUNTS.CI_SELLER1_WALLET),
      limit: EVM_TAB.limit,
      cycleMs: EVM_TAB.cycleMs,
      graceMs: 360_000n,
      maxLanes: EVM_TAB.maxLanes,
      priceScheduleHash: sha256(utf8('TEST ONLY: dry run of the EVM line')),
      termsHash: sha256(utf8('TEST ONLY: no seller terms')),
      handshakeHash: sha256(utf8('TEST ONLY: no handshake')),
      nonce: 1n,
      expiry: now + 10n * 60_000n,
    };
    const buyerAgreementSig = await s.buyer.signAgreement(agreement);
    const sellerAgreementSig = await s.seller.signAgreement(agreement);
    const openTab = encodeOpenTabParams({ agreement, buyerSig: buyerAgreementSig, sellerSig: sellerAgreementSig });
    const agreementProblems = openTabSignatureProblems(openTab, keyId, sellerPub);
    expect(
      agreementProblems.length === 0 && notEd25519(buyerAgreementSig, TabAgreementV1Codec.encode(agreement)),
      `TabAgreementV1 by the EVM key (EIP-191, ${buyerAgreementSig.length} bytes) and the seller (ed25519)${agreementProblems.length === 0 ? '' : `: ${agreementProblems.join('; ')}`}`,
    );
    expect(TabAgreementV1Codec.verifySession(decodeOpenTabParams(openTab).agreement, buyerAgreementSig, keyId), 'the openTab parameter carries the agreement as signed');

    // One voucher, its receipt, the close at that receipt and the seller's ack.
    s.tabs.set({ tabId, maxLanes: EVM_TAB.maxLanes, openedAt: now - 1_000n, cycleMs: EVM_TAB.cycleMs, sellerKeys: [sellerPub] });
    const voucher: VoucherV1 = {
      genesis,
      bureau: BUREAU,
      tabId,
      lane: 0,
      seq: 1n,
      ackedCumulative: 0n,
      maxPrice: PRICE,
      requestHash: requestHash('GET', '/v1/quote?i=evm-dry-run'),
      prevReceiptHash: new Uint8Array(32),
      issuedAt: now,
    };
    const voucherSig = await s.buyer.signVoucher(voucher, { tabLimit: EVM_TAB.limit });
    expect(
      voucherSig.length === 64 && VoucherV1Codec.verifySession(voucher, voucherSig, keyId) && notEd25519(voucherSig, VoucherV1Codec.encode(voucher)),
      'VoucherV1 by the EVM key (EIP-191, low S)',
    );
    const receipt = {
      genesis,
      bureau: BUREAU,
      tabId,
      lane: 0,
      seq: 1n,
      voucherHash: commitmentId(voucher),
      responseHash: sha256(utf8('TEST ONLY')),
      charged: PRICE,
      chargedCumulative: PRICE,
      issuedAt: now,
    };
    const receiptSig = await s.seller.signReceipt(receipt);
    expect(ReceiptV1Codec.verify(receipt, receiptSig, sellerPub, { strict: true }), 'ReceiptV1 by the seller (ed25519)');
    const close = { genesis, bureau: BUREAU, tabId, cycle: 0, lanes: [{ lane: 0, seq: 1n, chargedCumulative: PRICE, lastReceiptHash: ReceiptV1Codec.hash(receipt) }], total: PRICE, issuedAt: now };
    const closeSig = await s.buyer.signClose(close);
    const ackSig = await s.seller.signCloseAck(closeAckFor(close));
    const settleProblems = settleSignatureProblems(encodeSettleTabParams({ close, buyerSig: closeSig, ackSig }), keyId, sellerPub);
    expect(
      settleProblems.length === 0 && notEd25519(closeSig, CloseVoucherV1Codec.encode(close)) && CloseAckV1Codec.verify(closeAckFor(close), ackSig, sellerPub, { strict: true }),
      `CloseVoucherV1 by the EVM key (EIP-191) and its CloseAckV1 by the seller (ed25519)${settleProblems.length === 0 ? '' : `: ${settleProblems.join('; ')}`}`,
    );

    // The default report: the buyer's EVM-signed voucher under the seller's ReportV1.
    const vouchers = [{ voucher, sig: voucherSig }];
    const report = reportFor({ genesis, bureau: BUREAU, tabId, cycle: 0, vouchers, openedAt: now - 1_000n, cycleMs: EVM_TAB.cycleMs });
    const reportSig = await s.seller.signReport(report);
    const reported = reportSignatureProblems(encodeReportDefaultParams({ tabId, cycle: 0, vouchers, reportSig }), keyId);
    expect(
      reported.problems.length === 0 && ReportV1Codec.verify(report, reportSig, sellerPub, { strict: true }) && decodeReportDefaultParams(encodeReportDefaultParams({ tabId, cycle: 0, vouchers, reportSig })).vouchers.length === 1,
      `reportDefault: the EVM-signed voucher under the seller's ReportV1 (ed25519)${reported.problems.length === 0 ? '' : `: ${reported.problems.join('; ')}`}`,
    );

    // The CIS-8 binding's proof for CI_OWNER.
    const key = keyFromSecp256k1Secret('throwaway', 'buyer', secret, EVM_CI.namespace);
    try {
      const canonical = cis8EvmCanonicalMessage({ account: ciOwner, externalKey: keyId, contract: TESTNET_CIS8, genesis });
      if (key.secret.keyType !== 'secp256k1') throw new Error('the throwaway key is not a secp256k1 key');
      const proof = key.secret.signCis8Proof(canonical);
      cis8Parameter = encodeCis8EvmRegisterParams(keyId, proof);
      expect(proof.length === 65 && verifySessionSignature(keyId, proof.subarray(0, 64), canonical), `CIS-8 ${EVM_CI.proofScheme} proof for CI_OWNER (65 bytes r‖s‖v)`);
    } finally {
      key.secret.destroy();
    }
  } catch (e) {
    problems.push(`signing stopped: ${e instanceof Error ? e.message : String(e)}`);
  } finally {
    secret.fill(0);
    await s.keyring.close();
  }
  return { checked, problems, cis8Parameter };
}
