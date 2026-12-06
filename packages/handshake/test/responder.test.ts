import {
  agentTokenAddress,
  decodeTabAgreementV1,
  ed25519KeyId,
  ed25519PublicKey,
  fromHex,
  handshakeHash,
  helloHash,
  jcsString,
  TabAgreementV1Codec,
  TESTNET_CIS8004,
  toHex,
  verifyAccept,
} from '@opentab/codec';
import { describe, expect, it } from 'vitest';
import { type CardSignatureStatus, type HandshakeErrorCode, MemoryOwnerBudgetStore, RESPONDER_ERRORS, type ResponderOutcome } from '../src/index.js';
import {
  BUREAU,
  BUYER_BADGE,
  BUYER_KEY,
  BUYER_OWNER,
  BUYER_TOKEN,
  BUYER_WALLET,
  baseHello,
  CCD,
  DAY,
  GENESIS,
  helloBody,
  LINE_ID,
  makeResponder,
  makeWorld,
  NOW_MS,
  OTHER_SELLER_KEY,
  PRICE_SCHEDULE_HASH,
  registration,
  SeedSellerSigner,
  SELLER_KEY,
  SELLER_OWNER,
  SELLER_PUB,
  SELLER_TOKEN,
  SELLER_URL,
  SELLER_WALLET,
  STRANGER,
  SUBJECT_KEY,
  TERMS_HASH,
  testSeed,
  type World,
} from './fakes.js';

function expectCode(outcome: ResponderOutcome, code: HandshakeErrorCode): void {
  if (outcome.ok) throw new Error(`expected ${code}, the hello was accepted`);
  expect(outcome.error.code).toBe(code);
}

async function run(world: World, patch: Parameters<typeof baseHello>[1] = {}, responder = makeResponder(world)) {
  return responder.handleBody(helloBody(baseHello(world, patch)));
}

describe('accepting a hello', () => {
  it('answers with a seller-signed accept carrying a seller-signed agreement bound to the transcript', async () => {
    const world = makeWorld();
    const hello = baseHello(world);
    const out = await makeResponder(world).handleBody(helloBody(hello));
    if (!out.ok) throw out.error;
    const { accept, acceptSig, agreement, body } = out.accepted;

    expect(verifyAccept(accept, acceptSig, SELLER_PUB)).toBe(true);
    expect(accept.helloHash).toBe(toHex(helloHash(hello)));
    expect(accept.iat).toBe(Math.floor(NOW_MS / 1000));
    expect(decodeTabAgreementV1(fromHex(accept.agreement))).toEqual(agreement);
    expect(TabAgreementV1Codec.verify(agreement, fromHex(accept.sellerSig), SELLER_PUB)).toBe(true);
    expect(agreement.handshakeHash).toEqual(handshakeHash(hello, accept));
    expect(out.accepted.handshakeHash).toEqual(agreement.handshakeHash);
    expect(body).toBe(jcsString({ accept, sig: toHex(acceptSig) }));

    expect(agreement).toMatchObject({
      genesis: GENESIS,
      bureau: BUREAU,
      lineId: LINE_ID,
      sellerToken: SELLER_TOKEN,
      sellerWallet: SELLER_WALLET,
      limit: 10n * CCD,
      cycleMs: 3_600_000n,
      graceMs: 360_000n,
      maxLanes: 4,
      priceScheduleHash: PRICE_SCHEDULE_HASH,
      termsHash: TERMS_HASH,
      expiry: BigInt(NOW_MS + 600_000),
    });
  });

  it('draws a fresh agreement nonce for every accept', async () => {
    const world = makeWorld();
    const responder = makeResponder(world);
    const a = await run(world, {}, responder);
    const b = await run(world, {}, responder);
    if (!a.ok || !b.ok) throw new Error('expected both accepted');
    expect(a.accepted.agreement.nonce).not.toBe(b.accepted.agreement.nonce);
  });

  it('uses the configured grace period, clamped to the cycle', async () => {
    const world = makeWorld();
    const custom = await run(world, {}, makeResponder(world, { graceMs: () => 1_000n }));
    const tooLong = await run(world, {}, makeResponder(world, { graceMs: (c) => c * 2n }));
    const negative = await run(world, {}, makeResponder(world, { graceMs: () => -5n }));
    if (!custom.ok || !tooLong.ok || !negative.ok) throw new Error('expected accepted');
    expect(custom.accepted.agreement.graceMs).toBe(1_000n);
    expect(tooLong.accepted.agreement.graceMs).toBe(3_600_000n);
    expect(negative.accepted.agreement.graceMs).toBe(0n);
  });

  it('accepts at any of several public URLs', async () => {
    const world = makeWorld();
    const responder = makeResponder(world, { publicUrls: [SELLER_URL, 'https://alt.seller.example/.well-known/ccd-tab/handshake'] });
    expect((await run(world, { aud: { badge: responder.sellerBadge, url: 'https://alt.seller.example/.well-known/ccd-tab/handshake' } }, responder)).ok).toBe(true);
  });

  it('caches its own registry records for selfCacheTtlMs only', async () => {
    const world = makeWorld();
    const responder = makeResponder(world, { selfCacheTtlMs: 1_000 });
    await run(world, {}, responder);
    await run(world, {}, responder);
    expect(world.chain.calls.filter((c) => c === 'sellerOf')).toHaveLength(1);
    world.clock.ms += 1_001;
    await run(world, {}, responder);
    expect(world.chain.calls.filter((c) => c === 'sellerOf')).toHaveLength(2);
  });
});

describe('construction', () => {
  it('rejects unusable configuration', () => {
    const world = makeWorld();
    expect(() => makeResponder(world, { publicUrls: [] })).toThrow(RangeError);
    expect(() => makeResponder(world, { publicUrls: ['https://seller.example'] })).toThrow(RangeError);
    expect(() => makeResponder(world, { genesis: new Uint8Array(31) })).toThrow(RangeError);
    expect(() => makeResponder(world, { termsHash: new Uint8Array(1) })).toThrow(RangeError);
    expect(() => makeResponder(world, { maxClockSkewSec: 301 })).toThrow(RangeError);
    expect(() => makeResponder(world, { agreementTtlMs: 0 })).toThrow(RangeError);
    expect(() => makeResponder(world, { localPolicy: { minTabLimit: 0n } })).toThrow(RangeError);
    expect(() => makeResponder(world, { localPolicy: { maxNewTabsPerOwnerPerDay: 0 } })).toThrow(RangeError);
    expect(() => makeResponder(world, { localPolicy: { maxNewTabsPerOwnerPerDay: 1.5 } })).toThrow(RangeError);
  });
});

describe('times', () => {
  it('requires 0 < exp - iat <= 60', async () => {
    const world = makeWorld();
    const iat = Math.floor(NOW_MS / 1000);
    expectCode(await run(world, { iat, exp: iat }), 'invalid_window');
    expectCode(await run(world, { iat, exp: iat - 1 }), 'invalid_window');
    expectCode(await run(world, { iat, exp: iat + 61 }), 'invalid_window');
    expect((await run(world, { iat, exp: iat + 60 })).ok).toBe(true);
  });

  it('tolerates the configured skew and no more', async () => {
    const world = makeWorld();
    const now = Math.floor(NOW_MS / 1000);
    expect((await run(world, { iat: now + 10, exp: now + 40 })).ok).toBe(true);
    expectCode(await run(world, { iat: now + 11, exp: now + 41 }), 'iat_in_future');
    expect((await run(world, { iat: now - 40, exp: now - 10 })).ok).toBe(true);
    expectCode(await run(world, { iat: now - 41, exp: now - 11 }), 'expired');
    const strict = makeResponder(world, { maxClockSkewSec: 0 });
    expectCode(await run(world, { iat: now + 1, exp: now + 31 }, strict), 'iat_in_future');
  });
});

describe('chain reads', () => {
  it('fails closed with chain_unavailable when any read fails', async () => {
    for (const method of ['lineOf', 'ownerOfKey', 'agentOf', 'standingOf', 'registryModulesOk', 'sellerOf'] as const) {
      const world = makeWorld();
      world.chain.failing.add(method);
      expectCode(await run(world), 'chain_unavailable');
    }
  });

  it('refuses when a registry no longer runs its pinned module', async () => {
    const world = makeWorld();
    world.chain.modulesOk = false;
    expectCode(await run(world), 'registry_changed');
  });

  it('reads the linked account standing of a T1 line, and only the line key of a T0 line', async () => {
    const world = makeWorld();
    await run(world);
    expect(world.chain.calls.filter((c) => c === 'standingOf')).toHaveLength(2);
    const t0 = makeWorld();
    t0.chain.updateLine({ tier: 0, standingKey: { kind: 'account', account: BUYER_OWNER } });
    expect((await run(t0)).ok).toBe(true);
    expect(t0.chain.calls.filter((c) => c === 'standingOf')).toHaveLength(1);
  });
});

describe('this seller', () => {
  it('must be registered', async () => {
    const world = makeWorld();
    world.chain.sellers.delete(SELLER_TOKEN);
    expectCode(await run(world), 'seller_not_registered');
  });

  it('must sign with the session key it registered', async () => {
    const world = makeWorld();
    const other = makeResponder(world, { signer: new SeedSellerSigner(testSeed('rotated seller key')) });
    expectCode(await run(world, {}, other), 'seller_key_mismatch');
  });

  it('must have a signer whose public key matches its key id', async () => {
    const world = makeWorld();
    const liar = makeResponder(world, {
      signer: { ...world.seller, keyId: async () => SELLER_KEY, publicKey: async () => new Uint8Array(32), signAccept: world.seller.signAccept.bind(world.seller), signAgreement: world.seller.signAgreement.bind(world.seller) },
    });
    expectCode(await run(world, {}, liar), 'seller_key_mismatch');
  });

  it('must be an Active agent with its registered owner and wallet', async () => {
    const revoked = makeWorld();
    revoked.chain.updateAgent(SELLER_TOKEN, { status: 'Revoked' });
    expectCode(await run(revoked), 'seller_not_active');
    const missing = makeWorld();
    missing.chain.agents.delete(SELLER_TOKEN);
    expectCode(await run(missing), 'seller_not_active');
    const sold = makeWorld();
    sold.chain.updateAgent(SELLER_TOKEN, { ownerAccount: STRANGER });
    expectCode(await run(sold), 'seller_owner_changed');
    const rewalleted = makeWorld();
    rewalleted.chain.updateAgent(SELLER_TOKEN, { agentWallet: STRANGER });
    expectCode(await run(rewalleted), 'seller_wallet_changed');
    const noWallet = makeWorld();
    noWallet.chain.updateAgent(SELLER_TOKEN, { agentWallet: null });
    expectCode(await run(noWallet), 'seller_wallet_changed');
  });

  it('must still have its session key bound in CIS-8', async () => {
    const world = makeWorld();
    world.chain.setKey(registration(SELLER_OWNER, SELLER_KEY, 'Revoked'));
    expectCode(await run(world), 'seller_key_not_bound');
  });

  it('turns signer failures into internal_error', async () => {
    const world = makeWorld();
    const broken = makeResponder(world, {
      signer: {
        keyId: () => world.seller.keyId(),
        publicKey: () => world.seller.publicKey(),
        signAgreement: async () => {
          throw new Error('keyd is down');
        },
        signAccept: (a) => world.seller.signAccept(a),
      },
    });
    expectCode(await run(world, {}, broken), 'internal_error');
    const short = makeResponder(world, {
      signer: {
        keyId: () => world.seller.keyId(),
        publicKey: () => world.seller.publicKey(),
        signAgreement: (a) => world.seller.signAgreement(a),
        signAccept: async () => new Uint8Array(63),
      },
    });
    expectCode(await run(world, {}, short), 'internal_error');
  });
});

describe('the line and the presented key', () => {
  it('requires the line to exist', async () => {
    const world = makeWorld();
    expectCode(await run(world, { iss: { badge: BUYER_BADGE, lineId: '8', sessionKey: toHex(BUYER_KEY.publicKey) } }), 'line_not_found');
  });

  it('requires the line to pin exactly the presented key', async () => {
    const world = makeWorld();
    world.chain.updateLine({ sessionKey: OTHER_SELLER_KEY });
    expectCode(await run(world), 'key_mismatch');
    const otherNamespace = makeWorld();
    otherNamespace.chain.updateLine({ sessionKey: ed25519KeyId(BUYER_KEY.publicKey, 'ccdtab:attestor-v1') });
    expectCode(await run(otherNamespace), 'key_mismatch');
  });

  it('requires the badge to be the line\'s buyer agent', async () => {
    const world = makeWorld();
    world.chain.updateLine({ buyerToken: 999n });
    expectCode(await run(world), 'badge_line_mismatch');
  });

  it('refuses a closed or expired line', async () => {
    const closed = makeWorld();
    closed.chain.updateLine({ status: 'Closed' });
    expectCode(await run(closed), 'line_not_active');
    const expired = makeWorld();
    expired.chain.updateLine({ validUntil: BigInt(NOW_MS) });
    expectCode(await run(expired), 'line_expired');
  });

  it('refuses a flagged owner, on the line key or the linked account key, with the explanation link', async () => {
    const world = makeWorld();
    world.chain.setStanding({ kind: 'subject', subjectKey: SUBJECT_KEY }, { openDefaults: 1, flagUntil: BigInt(NOW_MS + DAY) });
    const out = await run(world, {}, makeResponder(world, { explainUrl: (id) => `https://bureau.example/explain/line/${id}` }));
    expectCode(out, 'owner_defaulted');
    if (!out.ok) expect(out.error.explain).toBe('https://bureau.example/explain/line/7');

    const linked = makeWorld();
    linked.chain.setStanding({ kind: 'account', account: BUYER_OWNER }, { openDefaults: 2, flagUntil: BigInt(NOW_MS + 1) });
    expectCode(await run(linked), 'owner_defaulted');
  });

  it('admits an owner whose flag has lapsed or whose defaults are cleared', async () => {
    const lapsed = makeWorld();
    lapsed.chain.setStanding({ kind: 'subject', subjectKey: SUBJECT_KEY }, { openDefaults: 1, flagUntil: BigInt(NOW_MS) });
    expect((await run(lapsed)).ok).toBe(true);
    const cured = makeWorld();
    cured.chain.setStanding({ kind: 'account', account: BUYER_OWNER }, { openDefaults: 0, flagUntil: BigInt(NOW_MS + DAY) });
    expect((await run(cured)).ok).toBe(true);
  });

  it('refuses a revoked, missing or transferred buyer agent', async () => {
    const revoked = makeWorld();
    revoked.chain.updateAgent(BUYER_TOKEN, { status: 'Revoked' });
    expectCode(await run(revoked), 'agent_revoked');
    const missing = makeWorld();
    missing.chain.agents.delete(BUYER_TOKEN);
    expectCode(await run(missing), 'agent_revoked');
    const sold = makeWorld();
    sold.chain.updateAgent(BUYER_TOKEN, { ownerAccount: STRANGER });
    expectCode(await run(sold), 'owner_changed');
  });
});

describe('P1 checks', () => {
  it('per-badge rate limit counts only authenticated hellos', async () => {
    const world = makeWorld();
    const responder = makeResponder(world, { perBadgeLimit: { capacity: 2, refillPerSecond: 0.5 } });
    // Hellos that fail authentication do not use the victim badge's budget.
    for (let i = 0; i < 5; i++) {
      expectCode(await responder.handleBody(helloBody(baseHello(world), testSeed('forger'))), 'bad_signature');
    }
    expect((await run(world, {}, responder)).ok).toBe(true);
    expect((await run(world, {}, responder)).ok).toBe(true);
    const limited = await run(world, {}, responder);
    expectCode(limited, 'rate_limited');
    if (!limited.ok) expect(limited.error.retryAfterSec).toBe(2);
    world.clock.ms += 2_000;
    expect((await run(world, {}, responder)).ok).toBe(true);
  });

  it('per-badge rate limit: every hello its line binds counts, and one over budget starts no P1 read', async () => {
    const world = makeWorld();
    const reads: string[] = [];
    const responder = makeResponder(world, {
      perBadgeLimit: { capacity: 2, refillPerSecond: 0.5 },
      badges: { verifyBadge: async () => (reads.push('badge'), { valid: true, issues: [] }) },
      credentials: { credentialExpiries: async () => (reads.push('credentials'), [BigInt(NOW_MS + 400 * DAY)]) },
    });
    // Refused for its terms, after the line bound: it still used a token.
    expectCode(await run(world, { terms: { limit: '0', cycleMs: 3_600_000, maxLanes: 4 } }, responder), 'limit_out_of_range');
    expect((await run(world, {}, responder)).ok).toBe(true);
    expect(reads.splice(0).sort()).toEqual(['badge', 'badge', 'credentials', 'credentials']);
    expectCode(await run(world, {}, responder), 'rate_limited');
    expect(reads).toEqual([]);
  });

  it('local badge recomputation refuses an invalid badge unless the policy admits it', async () => {
    const world = makeWorld();
    const badges = { verifyBadge: async () => ({ valid: false, issues: ['card SHA-256 differs from on-chain metadata_hash'] }) };
    const out = await run(world, {}, makeResponder(world, { badges }));
    expectCode(out, 'badge_invalid');
    if (!out.ok) expect(out.error.message).toContain('metadata_hash');
    world.chain.updateSeller({ policy: { ...world.chain.sellers.get(SELLER_TOKEN)!.policy, admitBadgeInvalid: true } });
    expect((await run(world, {}, makeResponder(world, { badges }))).ok).toBe(true);
    const valid = makeWorld();
    expect((await run(valid, {}, makeResponder(valid, { badges: { verifyBadge: async () => ({ valid: true, issues: [] }) } }))).ok).toBe(true);
  });

  it('a badge that could not be checked is refused as unavailable, unless the policy admits invalid badges', async () => {
    const world = makeWorld();
    const badges = {
      verifyBadge: async () => {
        throw new Error('card fetch failed: HTTP 503');
      },
    };
    const out = await run(world, {}, makeResponder(world, { badges }));
    expectCode(out, 'chain_unavailable');
    if (!out.ok) expect(out.error.httpStatus).toBe(503);
    // Not a refusal of the badge: a seller that admits invalid badges admits one it could not check.
    world.chain.updateSeller({ policy: { ...world.chain.sellers.get(SELLER_TOKEN)!.policy, admitBadgeInvalid: true } });
    expect((await run(world, {}, makeResponder(world, { badges }))).ok).toBe(true);
  });

  it('reads no buyer card or owner account for a hello whose line does not pin its key and badge', async () => {
    const world = makeWorld();
    const reads: string[] = [];
    const checks = {
      badges: { verifyBadge: async () => (reads.push('badge'), { valid: true, issues: [] }) },
      credentials: { credentialExpiries: async () => (reads.push('credentials'), [BigInt(NOW_MS + 400 * DAY)]) },
    };
    // A key of the forger's own: the signature verifies, but no line pins the key.
    const forger = testSeed('forger');
    const forged = baseHello(world, { iss: { ...baseHello(world).iss, sessionKey: toHex(ed25519PublicKey(forger)) } });
    expectCode(await makeResponder(world, checks).handleBody(helloBody(forged, forger)), 'key_mismatch');
    expectCode(await run(world, { iss: { ...baseHello(world).iss, badge: agentTokenAddress(TESTNET_CIS8004, 999n) } }, makeResponder(world, checks)), 'badge_line_mismatch');
    expectCode(await run(world, { iss: { ...baseHello(world).iss, lineId: '99' } }, makeResponder(world, checks)), 'line_not_found');
    expect(reads).toEqual([]);
    expect((await run(world, {}, makeResponder(world, checks))).ok).toBe(true);
    expect(reads.sort()).toEqual(['badge', 'credentials']);
  });

  it('owner credentials must stay valid through the line', async () => {
    const world = makeWorld();
    const validUntil = world.chain.lines.get(LINE_ID)!.validUntil;
    const seen: Uint8Array[] = [];
    const creds = (expiries: bigint[]) => ({
      credentialExpiries: async (account: Uint8Array) => {
        seen.push(account);
        return expiries;
      },
    });
    expect((await run(world, {}, makeResponder(world, { credentials: creds([validUntil + 1n, validUntil + 99n]) }))).ok).toBe(true);
    expect(seen[0]).toEqual(BUYER_OWNER);
    expectCode(await run(world, {}, makeResponder(world, { credentials: creds([validUntil + 1n, validUntil]) })), 'owner_credential_expired');
    expectCode(await run(world, {}, makeResponder(world, { credentials: creds([]) })), 'owner_credential_expired');
  });

  it('aud.url must be declared in this seller\'s registered card', async () => {
    const world = makeWorld();
    const card = (json: unknown) => ({ verifiedCard: async (tokenId: bigint) => ({ tokenId, json }) });
    const declares = card({ supportedInterfaces: [{ url: 'https://seller.example/a2a', protocolBinding: 'JSONRPC' }] });
    expect((await run(world, {}, makeResponder(world, { cards: declares }))).ok).toBe(true);
    const elsewhere = card({ url: 'https://elsewhere.example/a2a' });
    expectCode(await run(world, {}, makeResponder(world, { cards: elsewhere })), 'url_not_in_card');
    const missing = { verifiedCard: async () => null };
    expectCode(await run(world, {}, makeResponder(world, { cards: missing })), 'card_unavailable');
    const failing = {
      verifiedCard: async () => {
        throw new Error('fetch failed');
      },
    };
    expectCode(await run(world, {}, makeResponder(world, { cards: failing })), 'card_unavailable');
  });

  it("refuses while this seller's own card carries a signature that does not stand (503), and needs none", async () => {
    const world = makeWorld();
    const json = { supportedInterfaces: [{ url: 'https://seller.example/a2a', protocolBinding: 'JSONRPC' }] };
    const withSignature = (signature: CardSignatureStatus) => ({ verifiedCard: async (tokenId: bigint) => ({ tokenId, json, signature }) });
    const r = await run(world, {}, makeResponder(world, { cards: withSignature({ status: 'invalid', reason: 'signature 0: bad_signature' }) }));
    expectCode(r, 'card_signature_invalid');
    expect(RESPONDER_ERRORS.card_signature_invalid).toBe(503);
    expect((await run(world, {}, makeResponder(world, { cards: withSignature({ status: 'valid' }) }))).ok).toBe(true);
    expect((await run(world, {}, makeResponder(world, { cards: withSignature({ status: 'unverifiable' }) }))).ok).toBe(true);
    expect((await run(world, {}, makeResponder(world, { cards: withSignature({ status: 'unsigned' }) }))).ok).toBe(true);
  });
});

describe('same owner and the proposed terms', () => {
  it('refuses a tab that would pay the buyer\'s own accounts', async () => {
    for (const patch of [{ wallet: BUYER_OWNER }, { wallet: BUYER_WALLET }, { owner: BUYER_WALLET }] as const) {
      const world = makeWorld();
      world.chain.updateSeller(patch);
      if ('wallet' in patch) world.chain.updateAgent(SELLER_TOKEN, { agentWallet: patch.wallet });
      if ('owner' in patch) {
        world.chain.updateAgent(SELLER_TOKEN, { ownerAccount: patch.owner });
        world.chain.setKey(registration(patch.owner, SELLER_KEY));
      }
      expectCode(await run(world), 'same_owner');
    }
  });

  it('checks lanes, cycle, tier, k, the daily budget, open tabs and the limit', async () => {
    const terms = (t: Partial<{ limit: string; cycleMs: number; maxLanes: number }>) => ({
      terms: { limit: (10n * CCD).toString(), cycleMs: 3_600_000, maxLanes: 4, ...t },
    });
    const world = makeWorld();
    expectCode(await run(world, terms({ maxLanes: 17 })), 'lanes_out_of_range');
    expectCode(await run(world, terms({ maxLanes: 9 }), makeResponder(world, { maxLanes: 8 })), 'lanes_out_of_range');
    expectCode(await run(world, terms({ cycleMs: 59_999 })), 'cycle_out_of_range');
    expectCode(await run(world, terms({ cycleMs: DAY + 1 })), 'cycle_out_of_range');
    expectCode(await run(world, terms({ limit: '0' })), 'limit_out_of_range');
    expectCode(await run(world, terms({ limit: (50n * CCD + 1n).toString() })), 'limit_out_of_range');
    expect((await run(world, terms({ limit: (50n * CCD).toString(), maxLanes: 16, cycleMs: DAY }))).ok).toBe(true);

    const strict = makeWorld();
    strict.chain.updateSeller({ policy: { ...strict.chain.sellers.get(SELLER_TOKEN)!.policy, minBuyerTier: 2 } });
    expectCode(await run(strict), 'tier_too_low');
    const kWorld = makeWorld();
    kWorld.chain.updateSeller({ policy: { ...kWorld.chain.sellers.get(SELLER_TOKEN)!.policy, minBuyerK: 1 } });
    expectCode(await run(kWorld), 'standing_too_low');
    kWorld.chain.setStanding({ kind: 'subject', subjectKey: SUBJECT_KEY }, { k: 1 });
    expect((await run(kWorld)).ok).toBe(true);

    const busy = makeWorld();
    busy.chain.updateSeller({ day: BigInt(Math.floor(NOW_MS / DAY)), tabsToday: 100 });
    expectCode(await run(busy), 'daily_budget_exhausted');
    busy.chain.updateSeller({ day: BigInt(Math.floor(NOW_MS / DAY) - 1) });
    expect((await run(busy)).ok).toBe(true);

    const full = makeWorld();
    full.chain.updateLine({ openTabs: Array.from({ length: 32 }, (_, i) => BigInt(i)) });
    expectCode(await run(full), 'line_full');
    const headroom = makeWorld();
    headroom.chain.updateLine({ openTotal: 495n * CCD });
    expectCode(await run(headroom), 'limit_out_of_range');
  });

  it('applies a stricter local policy on top of the on-chain one', async () => {
    const world = makeWorld();
    const responder = makeResponder(world, { localPolicy: { maxTabLimit: 5n * CCD, minBuyerTier: 2 } });
    expectCode(await run(world, {}, responder), 'tier_too_low');
    world.chain.updateLine({ tier: 2 });
    expectCode(await run(world, {}, responder), 'limit_out_of_range');
  });
});

describe('local policy: new tabs (a line cannot use up the seller\'s day)', () => {
  const limit = (l: bigint) => ({ terms: { limit: l.toString(), cycleMs: 3_600_000, maxLanes: 4 } });

  /** Moves line 7, its buyer agent and its session key to `owner`. */
  function ownedBy(world: World, owner: Uint8Array): void {
    world.chain.updateLine({ owner, buyerWallet: null });
    world.chain.updateAgent(BUYER_TOKEN, { ownerAccount: owner, agentWallet: null });
    world.chain.setKey(registration(owner, BUYER_KEY));
  }

  it('refuses a tab limit under the minimum', async () => {
    const world = makeWorld();
    const responder = makeResponder(world, { localPolicy: { minTabLimit: CCD } });
    const tiny = await run(world, limit(1n), responder);
    expectCode(tiny, 'limit_out_of_range');
    if (!tiny.ok) expect(tiny.error.message).toBe('limit must be 1000000..50000000 microCCD');
    expectCode(await run(world, limit(CCD - 1n), responder), 'limit_out_of_range');
    expect((await run(world, limit(CCD), responder)).ok).toBe(true);
    // Without a floor, 1 microCCD is still a valid limit.
    expect((await run(world, limit(1n))).ok).toBe(true);
  });

  it('says so when the line leaves less than the minimum', async () => {
    const world = makeWorld();
    world.chain.updateLine({ openTotal: 500n * CCD - 500_000n });
    const out = await run(world, limit(CCD), makeResponder(world, { localPolicy: { minTabLimit: CCD } }));
    expectCode(out, 'limit_out_of_range');
    if (!out.ok) expect(out.error.message).toBe('limit must be at least 1000000 microCCD, and this line leaves at most 500000');
  });

  it('caps new tabs per line owner per UTC day, until 00:00 UTC', async () => {
    const world = makeWorld();
    world.clock.ms = NOW_MS + 18 * 3_600_000; // 18:00 UTC
    const responder = makeResponder(world, { localPolicy: { maxNewTabsPerOwnerPerDay: 2 } });
    expect((await run(world, {}, responder)).ok).toBe(true);
    expect((await run(world, {}, responder)).ok).toBe(true);
    const third = await run(world, {}, responder);
    expectCode(third, 'daily_budget_exhausted');
    if (!third.ok) {
      expect(third.error.retryAfterSec).toBe(6 * 3600);
      expect(third.error.message).toBe('the line owner reached its daily maximum of 2 new tabs with this seller');
    }
    // The same identity (the T1 line's subject key) through another owner account does not.
    ownedBy(world, STRANGER);
    expectCode(await run(world, {}, responder), 'daily_budget_exhausted');
    // Another owner's line of another identity has its own allowance; an alias of the same account does not.
    world.chain.updateLine({ standingKey: { kind: 'subject', subjectKey: new Uint8Array(32).fill(0x5e) } });
    expect((await run(world, {}, responder)).ok).toBe(true);
    world.chain.updateLine({ standingKey: { kind: 'subject', subjectKey: new Uint8Array(32).fill(0x6e) } });
    const alias = Uint8Array.from(BUYER_OWNER);
    alias[31] = (alias[31]! + 1) & 0xff;
    ownedBy(world, alias);
    expectCode(await run(world, {}, responder), 'daily_budget_exhausted');
    // The next UTC day starts afresh.
    world.clock.ms = NOW_MS + DAY;
    expect((await run(world, {}, responder)).ok).toBe(true);
  });

  it("keeps the day's counts in the store it is given, so a restarted responder does not reset them", async () => {
    const world = makeWorld();
    const store = new MemoryOwnerBudgetStore();
    const first = makeResponder(world, { localPolicy: { maxNewTabsPerOwnerPerDay: 1 }, ownerBudgetStore: store });
    expect((await run(world, {}, first)).ok).toBe(true);
    const restarted = makeResponder(world, { localPolicy: { maxNewTabsPerOwnerPerDay: 1 }, ownerBudgetStore: store });
    expectCode(await run(world, {}, restarted), 'daily_budget_exhausted');
  });

  it('counts only accepted hellos, and gives a tab back when signing fails', async () => {
    const world = makeWorld();
    let failNext = false;
    const inner = new SeedSellerSigner(testSeed('seller session key'));
    const signer = {
      keyId: () => inner.keyId(),
      publicKey: () => inner.publicKey(),
      signAccept: (a: Parameters<typeof inner.signAccept>[0]) => inner.signAccept(a),
      signAgreement: async (a: Parameters<typeof inner.signAgreement>[0]) => {
        if (failNext) {
          failNext = false;
          throw new Error('keyd down');
        }
        return inner.signAgreement(a);
      },
    };
    const responder = makeResponder(world, { signer, localPolicy: { maxNewTabsPerOwnerPerDay: 1, minTabLimit: CCD } });
    expectCode(await run(world, limit(1n), responder), 'limit_out_of_range');
    failNext = true;
    expectCode(await run(world, {}, responder), 'internal_error');
    expect((await run(world, {}, responder)).ok).toBe(true);
    expectCode(await run(world, {}, responder), 'daily_budget_exhausted');
  });

  it('the seller\'s own daily budget answers with the time to 00:00 UTC', async () => {
    const world = makeWorld();
    world.clock.ms = NOW_MS + 6 * 3_600_000 + 500;
    world.chain.updateSeller({ day: BigInt(Math.floor(NOW_MS / DAY)), tabsToday: 100 });
    const out = await run(world);
    expectCode(out, 'daily_budget_exhausted');
    if (!out.ok) expect(out.error.retryAfterSec).toBe(18 * 3600);
  });
});

describe('internal failures', () => {
  it('a throwing replay store fails closed', async () => {
    const world = makeWorld();
    const replay = {
      checkAndSet: () => {
        throw new Error('redis down');
      },
    };
    expectCode(await run(world, {}, makeResponder(world, { replay })), 'replay_store_unavailable');
  });

  it('a full replay store refuses new hellos', async () => {
    const world = makeWorld();
    expectCode(await run(world, {}, makeResponder(world, { replay: { checkAndSet: () => 'full' } })), 'replay_cache_full');
  });
});
