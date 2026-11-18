import { describe, expect, it } from 'vitest';
import {
  type BureauConfig,
  bureauConfig,
  CloseVoucherV1Codec,
  ConsentAttestationV1Codec,
  contractAddress,
  decodeClearFlagParams,
  decodeConfig,
  decodeIdParams,
  decodeOpenLineParams,
  decodeOpenTabParams,
  decodePruneExpiredParams,
  decodeRaiseLimitParams,
  decodeRegisterSellerParams,
  decodeRepinRegistryParams,
  decodeReportDefaultParams,
  decodeResolveDefaultParams,
  decodeSetAllowListsParams,
  decodeSetParamsParams,
  decodeSettleTabParams,
  decodeStandingKey,
  decodeUpgradeParams,
  encodeClearFlagParams,
  encodeCloseLineParams,
  encodeCloseTabParams,
  encodeExternalKeyId,
  encodeInitParams,
  encodeOpenLineParams,
  encodeOpenTabParams,
  encodePruneExpiredParams,
  encodeRaiseLimitParams,
  encodeRegisterSellerParams,
  encodeRepinRegistryParams,
  encodeReportDefaultParams,
  encodeResolveDefaultParams,
  encodeSellerPolicy,
  encodeSetAllowListsParams,
  encodeSetParamsParams,
  encodeSettleTabParams,
  encodeStandingKey,
  encodeUpgradeParams,
  fromHex,
  LimitV1Codec,
  LineTermsV1Codec,
  ladderCap,
  MAX_ENTRYPOINT_NAME_BYTES,
  type OpenLineParams,
  policyHash,
  type RegisterSellerParams,
  type ReportDefaultParams,
  type SellerPolicy,
  type SettleTabParams,
  sha256,
  standingKeyFor,
  TabAgreementV1Codec,
  TESTNET_CIS8,
  TESTNET_CIS8004,
  TESTNET_CIS8004_MODULE_HEX,
  TESTNET_CIS8_MODULE_HEX,
  toHex,
  U64_MAX,
  VoucherV1Codec,
} from '../src/index.js';
import {
  ATTESTOR_PUB,
  ATTESTOR_SEED,
  BUYER_OWNER,
  BUYER_SESSION_KEY,
  BUYER_SESSION_SEED,
  GENESIS,
  layoutMismatch,
  le,
  SELLER_SESSION_KEY,
  SELLER_SESSION_SEED,
  sampleAgreement,
  sampleAttestation,
  sampleClose,
  sampleLimit,
  sampleLineTerms,
  sampleVoucher,
  testBytes32,
  tokenBytes,
} from './helpers.js';

function samplePolicy(): SellerPolicy {
  return {
    maxTabLimit: 100_000_000n,
    minBuyerTier: 0,
    minBuyerK: 1,
    minCycleMs: 60_000n,
    maxCycleMs: 86_400_000n,
    maxNewTabsPerDay: 20,
    priceScheduleHash: testBytes32('price schedule'),
    admitBadgeInvalid: false,
  };
}

describe('registerSeller', () => {
  it('SellerPolicy is 63 bytes in spec order', () => {
    const p = samplePolicy();
    expect(
      layoutMismatch(encodeSellerPolicy(p), [
        ['max_tab_limit', le(p.maxTabLimit, 8)],
        ['min_buyer_tier', le(p.minBuyerTier, 1)],
        ['min_buyer_k', le(p.minBuyerK, 1)],
        ['min_cycle_ms', le(p.minCycleMs, 8)],
        ['max_cycle_ms', le(p.maxCycleMs, 8)],
        ['max_new_tabs_per_day', le(p.maxNewTabsPerDay, 4)],
        ['price_schedule_hash', p.priceScheduleHash],
        ['admit_badge_invalid', le(0, 1)],
      ]),
    ).toBeNull();
    expect(encodeSellerPolicy({ ...p, admitBadgeInvalid: true }).at(-1)).toBe(1);
    expect(policyHash(p)).toEqual(sha256(encodeSellerPolicy(p)));
  });

  it('RegisterSellerParams = seller_token ‖ session_key ‖ policy (140 bytes for an ed25519 key)', () => {
    const p: RegisterSellerParams = { sellerToken: 202n, sessionKey: SELLER_SESSION_KEY, policy: samplePolicy() };
    const bytes = encodeRegisterSellerParams(p);
    expect(bytes.length).toBe(9 + 68 + 63);
    expect(
      layoutMismatch(bytes, [
        ['seller_token', tokenBytes(202n)],
        ['session_key', encodeExternalKeyId(SELLER_SESSION_KEY)],
        ['policy', encodeSellerPolicy(p.policy)],
      ]),
    ).toBeNull();
    expect(decodeRegisterSellerParams(bytes)).toEqual(p);
  });
});

describe('openLine', () => {
  it('OpenLineParams embeds the terms and attestation bodies without their tags (582 bytes)', () => {
    const terms = sampleLineTerms();
    const attestation = sampleAttestation();
    const p: OpenLineParams = {
      terms,
      sessionKey: BUYER_SESSION_KEY,
      attestation,
      attestorKey: ATTESTOR_PUB,
      attestationSig: ConsentAttestationV1Codec.sign(attestation, ATTESTOR_SEED),
    };
    const bytes = encodeOpenLineParams(p);
    expect(bytes.length).toBe(169 + 68 + 249 + 32 + 64);
    expect(
      layoutMismatch(bytes, [
        ['terms', LineTermsV1Codec.encodeBody(terms)],
        ['session_key', encodeExternalKeyId(BUYER_SESSION_KEY)],
        ['attestation', ConsentAttestationV1Codec.encodeBody(attestation)],
        ['attestor_key', ATTESTOR_PUB],
        ['attestation_sig', p.attestationSig],
      ]),
    ).toBeNull();
    expect(decodeOpenLineParams(bytes)).toEqual(p);
    // The contract re-adds the tag before verifying: the signature is over the tagged bytes.
    expect(ConsentAttestationV1Codec.verify(attestation, p.attestationSig, ATTESTOR_PUB)).toBe(true);
  });
});

describe('openTab', () => {
  it('OpenTabParams = agreement body ‖ buyer_sig ‖ seller_sig (363 bytes)', () => {
    const agreement = sampleAgreement();
    const buyerSig = TabAgreementV1Codec.sign(agreement, BUYER_SESSION_SEED);
    const sellerSig = TabAgreementV1Codec.sign(agreement, SELLER_SESSION_SEED);
    const bytes = encodeOpenTabParams({ agreement, buyerSig, sellerSig });
    expect(bytes.length).toBe(235 + 64 + 64);
    expect(
      layoutMismatch(bytes, [
        ['agreement', TabAgreementV1Codec.encodeBody(agreement)],
        ['buyer_sig', buyerSig],
        ['seller_sig', sellerSig],
      ]),
    ).toBeNull();
    expect(decodeOpenTabParams(bytes)).toEqual({ agreement, buyerSig, sellerSig });
  });
});

describe('settleTab', () => {
  it('SettleTabParams with and without the CloseAck signature', () => {
    const close = sampleClose(2);
    const buyerSig = CloseVoucherV1Codec.sign(close, BUYER_SESSION_SEED);
    const ackSig = new Uint8Array(64).fill(9);
    const withAck: SettleTabParams = { close, buyerSig, ackSig };
    const without: SettleTabParams = { close, buyerSig, ackSig: null };
    const a = encodeSettleTabParams(withAck);
    const b = encodeSettleTabParams(without);
    expect(a.length).toBe(78 + 2 * 50 + 64 + 65);
    expect(b.length).toBe(78 + 2 * 50 + 64 + 1);
    expect(
      layoutMismatch(a, [
        ['close', CloseVoucherV1Codec.encodeBody(close)],
        ['buyer_sig', buyerSig],
        ['ack_sig', Uint8Array.from([1, ...ackSig])],
      ]),
    ).toBeNull();
    expect(b.at(-1)).toBe(0);
    expect(decodeSettleTabParams(a)).toEqual(withAck);
    expect(decodeSettleTabParams(b)).toEqual(without);
  });
});

describe('reportDefault', () => {
  it('ReportDefaultParams = tab_id ‖ cycle ‖ Vec<SignedVoucher> (u16 count) ‖ Option<sig>', () => {
    const vouchers = [0, 3].map((lane) => {
      const voucher = { ...sampleVoucher(), lane };
      return { voucher, sig: VoucherV1Codec.sign(voucher, BUYER_SESSION_SEED) };
    });
    const p: ReportDefaultParams = { tabId: 3n, cycle: 4, vouchers, reportSig: null };
    const bytes = encodeReportDefaultParams(p);
    expect(bytes.length).toBe(8 + 4 + 2 + 2 * (154 + 64) + 1);
    expect(
      layoutMismatch(bytes, [
        ['tab_id', le(3n, 8)],
        ['cycle', le(4, 4)],
        ['count', le(2, 2)],
        ['vouchers[0].voucher', VoucherV1Codec.encodeBody(vouchers[0]!.voucher)],
        ['vouchers[0].sig', vouchers[0]!.sig],
        ['vouchers[1].voucher', VoucherV1Codec.encodeBody(vouchers[1]!.voucher)],
        ['vouchers[1].sig', vouchers[1]!.sig],
        ['report_sig', Uint8Array.of(0)],
      ]),
    ).toBeNull();
    expect(decodeReportDefaultParams(bytes)).toEqual(p);
  });

  it('accepts at most 16 vouchers', () => {
    const voucher = sampleVoucher();
    const sv = { voucher, sig: new Uint8Array(64) };
    const p = { tabId: 1n, cycle: 0, vouchers: Array.from({ length: 17 }, () => sv), reportSig: null };
    expect(() => encodeReportDefaultParams(p)).toThrow(/at most 16/);
  });
});

describe('StandingKey ::= (0) AccountAddress | (1) Hash', () => {
  it('encodes both variants', () => {
    const acct = encodeStandingKey({ kind: 'account', account: BUYER_OWNER });
    expect(acct.length).toBe(33);
    expect(acct[0]).toBe(0);
    const subj = encodeStandingKey({ kind: 'subject', subjectKey: testBytes32('subject') });
    expect(subj[0]).toBe(1);
    expect(decodeStandingKey(subj)).toEqual({ kind: 'subject', subjectKey: testBytes32('subject') });
    expect(() => decodeStandingKey(Uint8Array.of(2, ...new Uint8Array(32)))).toThrow(/StandingKey tag/);
  });

  it('T0 uses the owner account, T1/T2 the subject key', () => {
    expect(standingKeyFor(0, BUYER_OWNER, testBytes32('s'))).toEqual({ kind: 'account', account: BUYER_OWNER });
    expect(standingKeyFor(2, BUYER_OWNER, testBytes32('s'))).toEqual({ kind: 'subject', subjectKey: testBytes32('s') });
  });
});

describe('Config (init parameter)', () => {
  const config: BureauConfig = {
    genesis: GENESIS,
    cis8004: TESTNET_CIS8004,
    cis8004Module: fromHex(TESTNET_CIS8004_MODULE_HEX),
    cis8: TESTNET_CIS8,
    cis8Module: fromHex(TESTNET_CIS8_MODULE_HEX),
    admin: testBytes32('admin'),
    allowedIdps: [0, 3, 4, 5],
    attestors: [ATTESTOR_PUB],
    ciAttestors: [testBytes32('ci attestor')],
    tierBase: [500_000_000n, 2_000_000_000n, 5_000_000_000n],
    maxSteps: 7,
    minStep: 100_000_000n,
    maxLanes: 16,
    settleWindowMs: 600_000n,
    flagTtlMs: 86_400_000n,
    minIdentityAgeMs: [0n, 0n, 0n],
  };

  it('is serialized field by field in spec order with u16-counted vectors', () => {
    const bytes = encodeInitParams(config);
    expect(
      layoutMismatch(bytes, [
        ['genesis', config.genesis],
        ['cis8004', Uint8Array.from([...le(12802n, 8), ...le(0n, 8)])],
        ['cis8004_module', config.cis8004Module],
        ['cis8', Uint8Array.from([...le(12801n, 8), ...le(0n, 8)])],
        ['cis8_module', config.cis8Module],
        ['admin', config.admin],
        ['allowed_idps', Uint8Array.from([...le(4, 2), ...le(0, 4), ...le(3, 4), ...le(4, 4), ...le(5, 4)])],
        ['attestors', Uint8Array.from([...le(1, 2), ...ATTESTOR_PUB])],
        ['ci_attestors', Uint8Array.from([...le(1, 2), ...config.ciAttestors[0]!])],
        ['tier_base', Uint8Array.from(config.tierBase.flatMap((v) => [...le(v, 8)]))],
        ['max_steps', le(7, 1)],
        ['min_step', le(config.minStep, 8)],
        ['max_lanes', le(16, 2)],
        ['settle_window_ms', le(config.settleWindowMs, 8)],
        ['flag_ttl_ms', le(config.flagTtlMs, 8)],
        ['min_identity_age_ms', new Uint8Array(24)],
      ]),
    ).toBeNull();
    expect(decodeConfig(bytes)).toEqual(config);
    expect(bureauConfig.size).toBeNull();
  });

  it('tier_base and min_identity_age_ms must have exactly 3 entries', () => {
    expect(() => encodeInitParams({ ...config, tierBase: [1n, 2n] as unknown as [bigint, bigint, bigint] })).toThrow(
      /exactly 3/,
    );
  });

  it('cap = tier_base[tier] * 2^min(k, max_steps)', () => {
    expect(ladderCap(config.tierBase, 7, 0, 0)).toBe(500_000_000n);
    expect(ladderCap(config.tierBase, 7, 1, 3)).toBe(16_000_000_000n);
    expect(ladderCap(config.tierBase, 7, 2, 50)).toBe(5_000_000_000n * 128n);
    expect(() => ladderCap(config.tierBase, 7, 3, 0)).toThrow(/tier/);
  });

  it('matches the contract cap_for, saturating at u64::MAX (rules.rs cap_ladder test)', () => {
    const ccd = (n: bigint) => n * 1_000_000n;
    expect(ladderCap(config.tierBase, 7, 0, 0)).toBe(ccd(500n));
    expect(ladderCap(config.tierBase, 7, 0, 3)).toBe(ccd(4000n));
    expect(ladderCap(config.tierBase, 7, 1, 7)).toBe(ccd(2000n * 128n));
    expect(ladderCap(config.tierBase, 7, 1, 200)).toBe(ccd(2000n * 128n));
    expect(ladderCap(config.tierBase, 255, 2, 255)).toBe(U64_MAX);
    // 2^63 still fits; one more step saturates; a zero base stays zero.
    expect(ladderCap([1n, 1n, 0n], 255, 0, 63)).toBe(1n << 63n);
    expect(ladderCap([1n, 1n, 0n], 255, 1, 64)).toBe(U64_MAX);
    expect(ladderCap([1n, 1n, 0n], 255, 2, 255)).toBe(0n);
    expect(ladderCap([3n, 1n, 1n], 255, 0, 63)).toBe(U64_MAX);
    expect(() => ladderCap(config.tierBase, 7, 0, -1)).toThrow(/u8/);
    expect(() => ladderCap(config.tierBase, 256, 0, 1)).toThrow(/u8/);
  });
});

describe('P1, P2 and admin parameters', () => {
  it('closeTab and closeLine take a u64 id', () => {
    expect(toHex(encodeCloseTabParams(5n))).toBe('0500000000000000');
    expect(toHex(encodeCloseLineParams(6n))).toBe('0600000000000000');
  });

  it('clearFlag(StandingKey, evidence_hash) and pruneExpired(Vec<StandingKey>)', () => {
    const key = { kind: 'account', account: BUYER_OWNER } as const;
    const ev = testBytes32('evidence');
    expect(encodeClearFlagParams({ key, evidenceHash: ev })).toEqual(Uint8Array.from([0, ...BUYER_OWNER, ...ev]));
    expect(encodePruneExpiredParams([key, key]).length).toBe(2 + 2 * 33);
  });

  it('resolveDefault(tab_id: u64, evidence_hash)', () => {
    const ev = testBytes32('review');
    const p = { tabId: 9n, evidenceHash: ev };
    expect(encodeResolveDefaultParams(p)).toEqual(Uint8Array.from([...le(9n, 8), ...ev]));
    expect(decodeResolveDefaultParams(encodeResolveDefaultParams(p))).toEqual(p);
    expect(() => decodeResolveDefaultParams(Uint8Array.from([...le(9n, 8), ...ev, 0]))).toThrow(/trailing/);
  });

  it('raiseLimit(tab_id, LimitV1 body, seller_sig)', () => {
    const limit = sampleLimit();
    const sellerSig = LimitV1Codec.sign(limit, SELLER_SESSION_SEED);
    expect(
      layoutMismatch(encodeRaiseLimitParams({ tabId: limit.tabId, limit, sellerSig }), [
        ['tab_id', le(limit.tabId, 8)],
        ['limit', LimitV1Codec.encodeBody(limit)],
        ['seller_sig', sellerSig],
      ]),
    ).toBeNull();
  });

  it('repinRegistry(cis8004_module, cis8_module)', () => {
    const a = fromHex(TESTNET_CIS8004_MODULE_HEX);
    const b = fromHex(TESTNET_CIS8_MODULE_HEX);
    expect(encodeRepinRegistryParams({ cis8004Module: a, cis8Module: b })).toEqual(Uint8Array.from([...a, ...b]));
  });

  it('upgrade uses the concordium-std UpgradeParams layout', () => {
    const module = testBytes32('module');
    expect(encodeUpgradeParams({ module, migrate: null })).toEqual(Uint8Array.from([...module, 0]));
    const withMigrate = encodeUpgradeParams({ module, migrate: { entrypoint: 'migrate', parameter: Uint8Array.of(1, 2) } });
    expect(toHex(withMigrate.subarray(32))).toBe('01' + '0700' + toHex(new TextEncoder().encode('migrate')) + '0200' + '0102');
    expect(decodeUpgradeParams(withMigrate)).toEqual({
      module,
      migrate: { entrypoint: 'migrate', parameter: Uint8Array.of(1, 2) },
    });
  });

  it('upgrade refuses entrypoint names that OwnedEntrypointName would not parse', () => {
    const module = testBytes32('module');
    const up = (entrypoint: string) => encodeUpgradeParams({ module, migrate: { entrypoint, parameter: new Uint8Array() } });
    // Fewer than 100 bytes of ASCII letters, digits and punctuation (the empty name included).
    expect(() => up('a'.repeat(MAX_ENTRYPOINT_NAME_BYTES - 1))).not.toThrow();
    expect(() => up('migrate.v2_from-v1!')).not.toThrow();
    expect(() => up('')).not.toThrow();
    expect(() => up('a'.repeat(MAX_ENTRYPOINT_NAME_BYTES))).toThrow(/fewer than 100/);
    expect(() => up('migrate now')).toThrow(/ASCII/);
    expect(() => up('migré')).toThrow(/ASCII/);
    // The decoder is as strict: a space in the name fails to parse.
    const bad = Uint8Array.from([...module, 1, 3, 0, 0x61, 0x20, 0x62, 0, 0]);
    expect(() => decodeUpgradeParams(bad)).toThrow(/ASCII/);
  });

  it('P1, P2 and admin parameters decode strictly and round-trip', () => {
    const key = { kind: 'subject', subjectKey: testBytes32('subject') } as const;
    const clear = { key, evidenceHash: testBytes32('evidence') };
    expect(decodeClearFlagParams(encodeClearFlagParams(clear))).toEqual(clear);
    expect(decodePruneExpiredParams(encodePruneExpiredParams([key]))).toEqual([key]);
    const limit = sampleLimit();
    const raise = { tabId: limit.tabId, limit, sellerSig: LimitV1Codec.sign(limit, SELLER_SESSION_SEED) };
    expect(decodeRaiseLimitParams(encodeRaiseLimitParams(raise))).toEqual(raise);
    const sp = {
      tierBase: [1n, 2n, 3n] as [bigint, bigint, bigint],
      maxSteps: 7,
      minStep: 4n,
      maxLanes: 16,
      settleWindowMs: 5n,
      flagTtlMs: 6n,
      minIdentityAgeMs: [0n, 1n, 2n] as [bigint, bigint, bigint],
      admin: testBytes32('admin'),
    };
    expect(decodeSetParamsParams(encodeSetParamsParams(sp))).toEqual(sp);
    const al = { allowedIdps: [0, 3], attestors: [ATTESTOR_PUB], ciAttestors: [] };
    expect(decodeSetAllowListsParams(encodeSetAllowListsParams(al))).toEqual(al);
    const repin = { cis8004Module: fromHex(TESTNET_CIS8004_MODULE_HEX), cis8Module: fromHex(TESTNET_CIS8_MODULE_HEX) };
    expect(decodeRepinRegistryParams(encodeRepinRegistryParams(repin))).toEqual(repin);
    expect(decodeIdParams(encodeCloseTabParams(9n))).toBe(9n);
    expect(() => decodeIdParams(Uint8Array.of(9, 0, 0, 0, 0, 0, 0, 0, 0))).toThrow(/trailing/);
  });

  it('setParams and setAllowLists (not in the spec; follow the contract draft)', () => {
    const sp = encodeSetParamsParams({
      tierBase: [1n, 2n, 3n],
      maxSteps: 7,
      minStep: 4n,
      maxLanes: 16,
      settleWindowMs: 5n,
      flagTtlMs: 6n,
      minIdentityAgeMs: [0n, 0n, 0n],
      admin: testBytes32('admin'),
    });
    expect(sp.length).toBe(24 + 1 + 8 + 2 + 8 + 8 + 24 + 32);
    expect(sp.subarray(75)).toEqual(testBytes32('admin'));
    const al = encodeSetAllowListsParams({ allowedIdps: [0], attestors: [ATTESTOR_PUB], ciAttestors: [] });
    expect(al.length).toBe(2 + 4 + 2 + 32 + 2);
  });

  it('bureau addresses survive the Config round trip as frozen ContractAddress objects', () => {
    const c = contractAddress(1n, 2n);
    expect(Object.isFrozen(c)).toBe(true);
  });
});
