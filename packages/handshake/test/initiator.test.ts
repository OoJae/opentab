import {
  contractAddress,
  decodeOpenTabParams,
  decodeTabAgreementV1,
  ed25519KeyId,
  encodeOpenTabParams,
  encodeTabAgreementV1,
  fromHex,
  type HandshakeAccept,
  handshakeHash,
  jcsString,
  signAccept,
  type TabAgreementV1,
  TabAgreementV1Codec,
  toHex,
  utf8,
} from '@opentab/codec';
import { describe, expect, it } from 'vitest';
import {
  type CardSignatureStatus,
  HandshakeError,
  type HandshakeErrorCode,
  HandshakeInitiator,
  type HandshakeRequest,
  type HandshakeTransport,
} from '../src/index.js';
import {
  BUREAU,
  BUYER_BADGE,
  BUYER_OWNER,
  BUYER_PUB,
  BUYER_WALLET,
  bytes32,
  CCD,
  GENESIS,
  LINE_ID,
  makeInitiator,
  makeResponder,
  makeTransport,
  makeWorld,
  NOW_MS,
  OTHER_SELLER_KEY,
  OTHER_SELLER_SEED,
  REQUEST,
  registration,
  SeedBuyerSigner,
  SELLER_BADGE,
  SELLER_KEY,
  SELLER_OWNER,
  SELLER_PUB,
  SELLER_SEED,
  SELLER_TOKEN,
  SELLER_URL,
  SELLER_WALLET,
  STRANGER,
  SUBJECT_KEY,
  TERMS_HASH,
  testSeed,
  text,
  type World,
} from './fakes.js';

async function expectCode(p: Promise<unknown>, code: HandshakeErrorCode): Promise<void> {
  await expect(p).rejects.toMatchObject({ name: 'HandshakeError', code });
}

/** A seller that answers honestly, then lets the test rewrite its accept and re-sign it. */
function malicious(
  world: World,
  rewrite: (accept: HandshakeAccept, agreement: TabAgreementV1) => { accept?: Partial<HandshakeAccept>; agreement?: Partial<TabAgreementV1>; acceptSeed?: Uint8Array; agreementSeed?: Uint8Array },
): HandshakeTransport {
  const honest = makeTransport(makeResponder(world));
  return {
    async post(url, body, opts) {
      const res = await honest.post(url, body, opts);
      const env = JSON.parse(text(res.body)) as { accept: HandshakeAccept; sig: string };
      const original = decodeTabAgreementV1(fromHex(env.accept.agreement));
      const change = rewrite(env.accept, original);
      const agreement = { ...original, ...change.agreement };
      const sellerSig = change.agreement === undefined && change.agreementSeed === undefined
        ? env.accept.sellerSig
        : toHex(TabAgreementV1Codec.sign(agreement, change.agreementSeed ?? SELLER_SEED));
      const accept = { ...env.accept, agreement: toHex(encodeTabAgreementV1(agreement)), sellerSig, ...change.accept };
      const sig = toHex(signAccept(accept, change.acceptSeed ?? SELLER_SEED));
      return { ...res, body: utf8(jcsString({ accept, sig })) };
    },
  };
}

function fixed(status: number, body: string, contentType = 'application/json'): HandshakeTransport {
  return { post: async () => ({ status, contentType, body: utf8(body) }) };
}

describe('a successful handshake', () => {
  it('returns a verified agreement signed by both session keys, ready for openTab', async () => {
    const world = makeWorld();
    const transport = makeTransport(makeResponder(world));
    const outcome = await makeInitiator(world, transport).open(REQUEST);

    const { agreement, openTab, hello, accept } = outcome;
    expect(hello.iss).toEqual({ badge: BUYER_BADGE, lineId: '7', sessionKey: toHex(BUYER_PUB) });
    expect(hello.aud).toEqual({ badge: SELLER_BADGE, url: SELLER_URL });
    expect(hello.terms).toEqual({ limit: '10000000', cycleMs: 3_600_000, maxLanes: 4 });
    expect(hello.exp - hello.iat).toBe(30);
    expect(hello.nonce).toMatch(/^[A-Za-z0-9_-]{22}$/);

    expect(agreement).toMatchObject({ genesis: GENESIS, bureau: BUREAU, lineId: LINE_ID, sellerToken: SELLER_TOKEN, sellerWallet: SELLER_WALLET, limit: 10n * CCD });
    expect(outcome.handshakeHash).toEqual(handshakeHash(hello, accept));
    expect(agreement.handshakeHash).toEqual(outcome.handshakeHash);
    expect(TabAgreementV1Codec.verify(agreement, openTab.buyerSig, BUYER_PUB)).toBe(true);
    expect(TabAgreementV1Codec.verify(agreement, openTab.sellerSig, SELLER_PUB)).toBe(true);
    expect(outcome.agreementBytes).toEqual(encodeTabAgreementV1(agreement));
    expect(decodeOpenTabParams(encodeOpenTabParams(openTab))).toEqual(openTab);
    expect(outcome.seller.wallet).toEqual(SELLER_WALLET);
    expect(outcome.line.owner).toEqual(BUYER_OWNER);

    expect(transport.sent).toHaveLength(1);
    expect(transport.sent[0]).toBe(jcsString(JSON.parse(transport.sent[0]!)));
  });

  it('draws a fresh nonce per hello and honours helloTtlSec', async () => {
    const world = makeWorld();
    const transport = makeTransport(makeResponder(world));
    const buyer = makeInitiator(world, transport, { helloTtlSec: 60 });
    const a = await buyer.open(REQUEST);
    const b = await buyer.open(REQUEST);
    expect(a.hello.nonce).not.toBe(b.hello.nonce);
    expect(a.hello.exp - a.hello.iat).toBe(60);
  });

  it('accepts a matching payTo and terms hash', async () => {
    const world = makeWorld();
    const buyer = makeInitiator(world, makeTransport(makeResponder(world)));
    await expect(buyer.open({ ...REQUEST, expectedPayTo: SELLER_WALLET, expectedTermsHash: TERMS_HASH })).resolves.toBeDefined();
  });
});

describe('construction and request validation', () => {
  it('rejects unusable configuration', () => {
    const world = makeWorld();
    const t = makeTransport(makeResponder(world));
    expect(() => makeInitiator(world, t, { helloTtlSec: 61 })).toThrow(RangeError);
    expect(() => makeInitiator(world, t, { helloTtlSec: 0 })).toThrow(RangeError);
    expect(() => makeInitiator(world, t, { maxClockSkewSec: -1 })).toThrow(RangeError);
    expect(() => makeInitiator(world, t, { genesis: new Uint8Array(2) })).toThrow(RangeError);
  });

  it('dials only canonical absolute http(s) URLs', async () => {
    const world = makeWorld();
    const transport = makeTransport(makeResponder(world));
    const buyer = makeInitiator(world, transport);
    for (const url of [
      'https://seller.example',
      'ftp://seller.example/x',
      'https://user:pw@seller.example/.well-known/ccd-tab/handshake',
      'https://seller.example/.well-known/ccd-tab/handshake#frag',
      '/.well-known/ccd-tab/handshake',
      'https://seller.example/a/../.well-known/ccd-tab/handshake',
    ]) {
      await expectCode(buyer.open({ ...REQUEST, url }), 'invalid_url');
    }
    expect(transport.sent).toHaveLength(0);
  });

  it('takes the URL as a promise, reading the chain while it is pending', async () => {
    const world = makeWorld();
    const buyer = makeInitiator(world, makeTransport(makeResponder(world)));
    let resolve = (_: string): void => undefined;
    const url = new Promise<string>((r) => (resolve = r));
    const opened = buyer.open({ ...REQUEST, url });
    await new Promise((r) => setTimeout(r, 0));
    // The chain reads started before the URL was known.
    expect(world.chain.calls).toEqual(expect.arrayContaining(['sellerOf', 'agentOf', 'lineOf']));
    resolve(SELLER_URL);
    const out = await opened;
    expect(out.url).toBe(SELLER_URL);
    expect(out.hello.aud.url).toBe(SELLER_URL);
  });

  it('refuses a promised URL that is not canonical, or that fails, with invalid_url', async () => {
    const world = makeWorld();
    const transport = makeTransport(makeResponder(world));
    const buyer = makeInitiator(world, transport);
    await expectCode(buyer.open({ ...REQUEST, url: Promise.resolve('https://seller.example') }), 'invalid_url');
    await expectCode(buyer.open({ ...REQUEST, url: Promise.reject(new Error('no card')) }), 'invalid_url');
    expect(transport.sent).toHaveLength(0);
  });

  it('rejects a bad seller badge or terms of the wrong type', async () => {
    const world = makeWorld();
    const buyer = makeInitiator(world, makeTransport(makeResponder(world)));
    await expectCode(buyer.open({ ...REQUEST, sellerBadge: 'nope' }), 'invalid_request');
    await expectCode(buyer.open({ ...REQUEST, maxLanes: 1.5 }), 'invalid_request');
    await expectCode(buyer.open({ ...REQUEST, cycleMs: 2n ** 60n }), 'invalid_request');
  });
});

describe('the buyer\'s own price caps', () => {
  it('are required, checked before any read, and carried to the outcome for the tab', async () => {
    const world = makeWorld();
    const transport = makeTransport(makeResponder(world));
    const buyer = makeInitiator(world, transport);
    const { maxPricePerCall: _cap, ...noCap } = REQUEST;
    const { cycleBudget: _budget, ...noBudget } = REQUEST;
    await expectCode(buyer.open(noCap as unknown as HandshakeRequest), 'invalid_request');
    await expectCode(buyer.open(noBudget as unknown as HandshakeRequest), 'invalid_request');
    await expectCode(buyer.open({ ...REQUEST, maxPricePerCall: 0n }), 'invalid_request');
    await expectCode(buyer.open({ ...REQUEST, cycleBudget: 1n << 64n }), 'invalid_request');
    expect(transport.sent).toHaveLength(0);
    expect(world.chain.calls).toHaveLength(0);
    const out = await buyer.open(REQUEST);
    expect(out.caps).toEqual({ maxPricePerCall: CCD / 100n, cycleBudget: 2n * CCD });
  });

  it('refuses a seller that quotes more than the buyer\'s caps, before any read', async () => {
    const world = makeWorld();
    const transport = makeTransport(makeResponder(world));
    const buyer = makeInitiator(world, transport);
    const above = await buyer.open({ ...REQUEST, offeredPricePerCall: CCD / 100n + 1n }).catch((e: unknown) => e);
    expect(above).toMatchObject({ code: 'price_above_cap', message: "the seller quotes up to 10001 microCCD a call, above this buyer's 10000" });
    await expectCode(buyer.open({ ...REQUEST, maxPricePerCall: 5n * CCD, cycleBudget: CCD, offeredPricePerCall: 2n * CCD }), 'price_above_cap');
    expect(transport.sent).toHaveLength(0);
    expect(world.chain.calls).toHaveLength(0);
    await expect(buyer.open({ ...REQUEST, offeredPricePerCall: CCD / 100n })).resolves.toMatchObject({ caps: { maxPricePerCall: CCD / 100n } });
  });
});

describe('the grace period', () => {
  it('refuses a grace below the buyer\'s floor, by default a tenth of the cycle', async () => {
    const world = makeWorld();
    const none = makeTransport(makeResponder(world, { graceMs: () => 0n }));
    const err = await makeInitiator(world, none).open(REQUEST).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'agreement_mismatch', message: "agreement.graceMs 0 is below this buyer's floor of 360000 ms for a 3600000 ms cycle" });
    const short = makeTransport(makeResponder(world, { graceMs: (c) => c / 10n - 1n }));
    await expectCode(makeInitiator(world, short).open(REQUEST), 'agreement_mismatch');
    // The responder's default grace meets the default floor.
    await expect(makeInitiator(world, makeTransport(makeResponder(world))).open(REQUEST)).resolves.toMatchObject({ agreement: { graceMs: 360_000n } });
  });

  it('takes the buyer\'s own floor, clamped to the cycle', async () => {
    const world = makeWorld();
    const none = makeTransport(makeResponder(world, { graceMs: () => 0n }));
    await expect(makeInitiator(world, none, { minGraceMs: () => 0n }).open(REQUEST)).resolves.toMatchObject({ agreement: { graceMs: 0n } });
    const whole = makeTransport(makeResponder(world, { graceMs: (c) => c }));
    await expect(makeInitiator(world, whole, { minGraceMs: (c) => c * 2n }).open(REQUEST)).resolves.toMatchObject({ agreement: { graceMs: 3_600_000n } });
    await expectCode(makeInitiator(world, makeTransport(makeResponder(world)), { minGraceMs: (c) => c / 5n }).open(REQUEST), 'agreement_mismatch');
  });
});

describe('preflight: nothing is sent when the chain says the tab cannot open', () => {
  const cases: [string, (w: World) => void, HandshakeErrorCode][] = [
    ['unregistered seller', (w) => w.chain.sellers.delete(SELLER_TOKEN), 'seller_not_registered'],
    ['seller pinned a non-session key', (w) => w.chain.updateSeller({ sessionKey: ed25519KeyId(SELLER_PUB, 'ccdtab:attestor-v1') }), 'seller_key_invalid'],
    ['revoked seller agent', (w) => w.chain.updateAgent(SELLER_TOKEN, { status: 'Revoked' }), 'seller_agent_not_active'],
    ['missing seller agent', (w) => w.chain.agents.delete(SELLER_TOKEN), 'seller_agent_not_active'],
    ['seller agent changed owner', (w) => w.chain.updateAgent(SELLER_TOKEN, { ownerAccount: STRANGER }), 'seller_owner_changed'],
    ['seller wallet changed', (w) => w.chain.updateAgent(SELLER_TOKEN, { agentWallet: STRANGER }), 'seller_wallet_changed'],
    ['seller wallet unset', (w) => w.chain.updateAgent(SELLER_TOKEN, { agentWallet: null }), 'seller_wallet_changed'],
    ['seller key revoked', (w) => w.chain.setKey(registration(SELLER_OWNER, SELLER_KEY, 'Revoked')), 'seller_key_not_bound'],
    ['seller key displaced', (w) => w.chain.setKey(registration(STRANGER, SELLER_KEY)), 'seller_key_not_bound'],
    ['no line', (w) => w.chain.lines.clear(), 'line_not_found'],
    ['closed line', (w) => w.chain.updateLine({ status: 'Closed' }), 'line_not_active'],
    ['expired line', (w) => w.chain.updateLine({ validUntil: BigInt(NOW_MS) }), 'line_expired'],
    ['line pins another key', (w) => w.chain.updateLine({ sessionKey: OTHER_SELLER_KEY }), 'key_mismatch'],
    ['line of another agent', (w) => w.chain.updateLine({ buyerToken: 999n }), 'badge_line_mismatch'],
    ['self-dealing seller', (w) => {
      w.chain.updateSeller({ wallet: BUYER_WALLET });
      w.chain.updateAgent(SELLER_TOKEN, { agentWallet: BUYER_WALLET });
    }, 'same_owner'],
    ['tier below policy', (w) => w.chain.updateSeller({ policy: { ...w.chain.sellers.get(SELLER_TOKEN)!.policy, minBuyerTier: 2 } }), 'tier_too_low'],
    ['limit above policy', (w) => w.chain.updateSeller({ policy: { ...w.chain.sellers.get(SELLER_TOKEN)!.policy, maxTabLimit: CCD } }), 'limit_out_of_range'],
    ['cycle above the line', (w) => w.chain.updateLine({ maxCycleMs: 60_000n }), 'cycle_out_of_range'],
    ['line full', (w) => w.chain.updateLine({ openTabs: Array.from({ length: 32 }, (_, i) => BigInt(i)) }), 'line_full'],
    ['node down', (w) => w.chain.failing.add('lineOf'), 'chain_unavailable'],
  ];

  for (const [name, setup, code] of cases) {
    it(name, async () => {
      const world = makeWorld();
      setup(world);
      const transport = makeTransport(makeResponder(world));
      await expectCode(makeInitiator(world, transport).open(REQUEST), code);
      expect(transport.sent).toHaveLength(0);
    });
  }

  it('checks payTo against the snapshot wallet', async () => {
    const world = makeWorld();
    const transport = makeTransport(makeResponder(world));
    await expectCode(makeInitiator(world, transport).open({ ...REQUEST, expectedPayTo: STRANGER }), 'pay_to_mismatch');
    expect(transport.sent).toHaveLength(0);
  });

  it('can skip the seller key binding read', async () => {
    const world = makeWorld();
    const transport = makeTransport(makeResponder(world));
    await makeInitiator(world, transport, { checkSellerKeyBinding: false }).open(REQUEST);
    // The responder reads its own key; the buyer read none.
    expect(world.chain.calls.filter((c) => c === 'ownerOfKey')).toHaveLength(2);
  });

  it('checks the URL against the seller\'s registered card when asked', async () => {
    const world = makeWorld();
    const transport = makeTransport(makeResponder(world));
    const missing = makeInitiator(world, transport, { cards: { verifiedCard: async () => null } });
    await expectCode(missing.open(REQUEST), 'card_unavailable');
    const failing = makeInitiator(world, transport, {
      cards: {
        verifiedCard: async () => {
          throw new Error('fetch failed');
        },
      },
    });
    await expectCode(failing.open(REQUEST), 'card_unavailable');
    const card = (json: unknown) => ({ verifiedCard: async (tokenId: bigint) => ({ tokenId, json }) });
    const elsewhere = makeInitiator(world, transport, { cards: card({ url: 'https://other-seller.example/a2a' }) });
    await expectCode(elsewhere.open(REQUEST), 'url_not_in_card');
    expect(transport.sent).toHaveLength(0);
    // The handshake path at the origin of a declared URL is declared (RFC 8615).
    const declares = makeInitiator(world, transport, { cards: card({ supportedInterfaces: [{ url: 'https://seller.example/a2a/v1' }] }) });
    await expect(declares.open(REQUEST)).resolves.toMatchObject({ url: SELLER_URL });
  });

  it("refuses a seller whose card carries a signature that does not stand, and needs none (spec §2.12)", async () => {
    const world = makeWorld();
    const transport = makeTransport(makeResponder(world));
    const json = { supportedInterfaces: [{ url: 'https://seller.example/a2a/v1' }] };
    const withSignature = (signature: CardSignatureStatus) => ({ verifiedCard: async (tokenId: bigint) => ({ tokenId, json, signature }) });
    const invalid = makeInitiator(world, transport, { cards: withSignature({ status: 'invalid', reason: 'signature 0: key_revoked' }) });
    const err = await invalid.open(REQUEST).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HandshakeError);
    expect(err).toMatchObject({ code: 'seller_card_signature_invalid', message: expect.stringContaining('key_revoked') });
    expect(transport.sent).toHaveLength(0);
    for (const status of ['valid', 'unsigned', 'unverifiable'] as const) {
      await expect(makeInitiator(world, transport, { cards: withSignature({ status }) }).open(REQUEST)).resolves.toMatchObject({ url: SELLER_URL });
    }
  });

  it('recomputes the seller\'s badge when asked, and refuses one that does not verify', async () => {
    const world = makeWorld();
    const transport = makeTransport(makeResponder(world));
    const asked: bigint[] = [];
    const verifier = (valid: boolean) => ({
      verifyBadge: async (tokenId: bigint) => {
        asked.push(tokenId);
        return { valid, issues: valid ? [] : ['card SHA-256 differs from on-chain metadata_hash'] };
      },
    });
    const invalid = makeInitiator(world, transport, { badges: verifier(false) });
    await expect(invalid.open(REQUEST)).rejects.toMatchObject({ code: 'seller_badge_invalid', message: expect.stringContaining('metadata_hash') });
    const failing = makeInitiator(world, transport, {
      badges: {
        verifyBadge: async () => {
          throw new Error('node down');
        },
      },
    });
    await expectCode(failing.open(REQUEST), 'chain_unavailable');
    expect(transport.sent).toHaveLength(0);
    await expect(makeInitiator(world, transport, { badges: verifier(true) }).open(REQUEST)).resolves.toMatchObject({ url: SELLER_URL });
    expect(asked).toEqual([SELLER_TOKEN, SELLER_TOKEN]);
  });

  it('reports a seller card host that is down as card_unavailable, whichever of its two fetches fails first', async () => {
    const world = makeWorld();
    const transport = makeTransport(makeResponder(world));
    const down = (ms: number) => new Promise<never>((_, reject) => setTimeout(() => reject(new Error('card fetch failed: HTTP 503')), ms));
    const initiator = makeInitiator(world, transport, {
      cards: { verifiedCard: () => down(20) },
      badges: { verifyBadge: () => down(0) },
    });
    await expectCode(initiator.open(REQUEST), 'card_unavailable');
    expect(transport.sent).toHaveLength(0);
  });

  it("waits for the badge check's own card fetch before it answers card_unavailable, so the next handshake never joins a stale fetch", async () => {
    const world = makeWorld();
    const transport = makeTransport(makeResponder(world));
    let badgeSettled = false;
    const initiator = makeInitiator(world, transport, {
      cards: { verifiedCard: async () => Promise.reject(new Error('card fetch failed: HTTP 503')) },
      badges: {
        verifyBadge: () =>
          new Promise<never>((_, reject) =>
            setTimeout(() => {
              badgeSettled = true;
              reject(new Error('card fetch failed: HTTP 503'));
            }, 30),
          ),
      },
    });
    await expectCode(initiator.open(REQUEST), 'card_unavailable');
    // Before, the refusal came at once, with the badge check's fetch (shared with later calls) still under way.
    expect(badgeSettled).toBe(true);
  });

  it('refuses a signer whose key is not a session key, or that signs with another key', async () => {
    const world = makeWorld();
    const transport = makeTransport(makeResponder(world));
    const wrongNamespace = {
      keyId: async () => ed25519KeyId(BUYER_PUB, 'ccdtab:attestor-v1'),
      publicKey: async () => BUYER_PUB,
      signHello: (h: Parameters<SeedBuyerSigner['signHello']>[0]) => world.buyer.signHello(h),
      signAgreement: (a: TabAgreementV1) => world.buyer.signAgreement(a),
    };
    await expectCode(makeInitiator(world, transport, { signer: wrongNamespace }).open(REQUEST), 'signer_key_invalid');
    const impostor = new SeedBuyerSigner(testSeed('impostor'));
    const lying = {
      keyId: () => world.buyer.keyId(),
      publicKey: () => world.buyer.publicKey(),
      signHello: (h: Parameters<SeedBuyerSigner['signHello']>[0]) => impostor.signHello(h),
      signAgreement: (a: TabAgreementV1) => world.buyer.signAgreement(a),
    };
    await expectCode(makeInitiator(world, transport, { signer: lying }).open(REQUEST), 'signer_key_invalid');
    expect(transport.sent).toHaveLength(0);
  });
});

describe('the seller\'s answer', () => {
  it('surfaces a refusal with the seller\'s code', async () => {
    const world = makeWorld();
    world.chain.setStanding({ kind: 'subject', subjectKey: SUBJECT_KEY }, { openDefaults: 1, flagUntil: BigInt(NOW_MS + 1_000) });
    const err = await makeInitiator(world, makeTransport(makeResponder(world))).open(REQUEST).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'seller_rejected', remote: { status: 403, code: 'owner_defaulted' } });
  });

  it('copes with an unreadable error body', async () => {
    const world = makeWorld();
    const err = await makeInitiator(world, fixed(502, '<html>bad gateway</html>', 'text/html')).open(REQUEST).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'seller_rejected', remote: { status: 502, code: null, message: null } });
  });

  it('maps transport failures', async () => {
    const world = makeWorld();
    const broken: HandshakeTransport = {
      post: async () => {
        throw new Error('ECONNRESET');
      },
    };
    await expectCode(makeInitiator(world, broken).open(REQUEST), 'transport_error');
  });

  it('refuses malformed, non-canonical or misshapen accepts', async () => {
    const world = makeWorld();
    const honest = makeTransport(makeResponder(world));
    const pretty: HandshakeTransport = {
      async post(url, body, opts) {
        const res = await honest.post(url, body, opts);
        return { ...res, body: utf8(JSON.stringify(JSON.parse(text(res.body)), null, 1)) };
      },
    };
    await expectCode(makeInitiator(world, pretty).open(REQUEST), 'invalid_accept');
    await expectCode(makeInitiator(world, fixed(200, '{')).open(REQUEST), 'invalid_accept');
    await expectCode(makeInitiator(world, fixed(200, '{"accept":{},"sig":"00"}')).open(REQUEST), 'invalid_accept');
  });

  it('refuses an accept for another hello', async () => {
    const world = makeWorld();
    const t = malicious(world, () => ({ accept: { helloHash: toHex(bytes32('other hello')) } }));
    await expectCode(makeInitiator(world, t).open(REQUEST), 'hello_hash_mismatch');
  });

  it('refuses an accept not signed by the seller\'s pinned key', async () => {
    const world = makeWorld();
    const t = malicious(world, () => ({ acceptSeed: OTHER_SELLER_SEED }));
    await expectCode(makeInitiator(world, t).open(REQUEST), 'bad_accept_signature');
  });

  it('refuses an accept whose iat is outside the hello window', async () => {
    const world = makeWorld();
    const nowSec = Math.floor(NOW_MS / 1000);
    for (const iat of [nowSec - 3600, nowSec + 3600]) {
      await expectCode(makeInitiator(world, malicious(world, () => ({ accept: { iat } }))).open(REQUEST), 'accept_time_invalid');
    }
  });

  it('refuses an agreement that does not decode', async () => {
    const world = makeWorld();
    const t = malicious(world, (accept) => ({ accept: { agreement: `00${accept.agreement.slice(2)}` } }));
    await expectCode(makeInitiator(world, t).open(REQUEST), 'invalid_agreement');
  });

  it('refuses an agreement not signed by the seller\'s pinned key', async () => {
    const world = makeWorld();
    const t = malicious(world, () => ({ agreementSeed: OTHER_SELLER_SEED }));
    await expectCode(makeInitiator(world, t).open(REQUEST), 'bad_agreement_signature');
  });

  const fieldCases: [string, Partial<TabAgreementV1>][] = [
    ['genesis', { genesis: bytes32('mainnet') }],
    ['bureau', { bureau: contractAddress(9001n, 0n) }],
    ['lineId', { lineId: 8n }],
    ['sellerToken', { sellerToken: 303n }],
    ['sellerWallet', { sellerWallet: STRANGER }],
    ['limit', { limit: 50n * CCD }],
    ['cycleMs', { cycleMs: 7_200_000n }],
    ['graceMs', { graceMs: 3_600_001n }],
    ['maxLanes', { maxLanes: 16 }],
    ['priceScheduleHash', { priceScheduleHash: bytes32('other prices') }],
    ['handshakeHash', { handshakeHash: bytes32('other transcript') }],
    ['expiry', { expiry: BigInt(NOW_MS + 59_999) }],
  ];
  for (const [field, patch] of fieldCases) {
    it(`refuses a re-signed agreement with a different ${field}`, async () => {
      const world = makeWorld();
      const err = await makeInitiator(world, malicious(world, () => ({ agreement: patch }))).open(REQUEST).catch((e: unknown) => e);
      expect(err).toMatchObject({ code: 'agreement_mismatch', message: `agreement.${field} is not what was agreed` });
    });
  }

  it('refuses an agreement with other seller terms than the buyer accepted', async () => {
    const world = makeWorld();
    const buyer = makeInitiator(world, makeTransport(makeResponder(world)));
    await expectCode(buyer.open({ ...REQUEST, expectedTermsHash: bytes32('other terms') }), 'agreement_mismatch');
  });

  it('refuses a buyer signer that fails or signs the agreement with another key', async () => {
    const world = makeWorld();
    const failing = {
      keyId: () => world.buyer.keyId(),
      publicKey: () => world.buyer.publicKey(),
      signHello: (h: Parameters<SeedBuyerSigner['signHello']>[0]) => world.buyer.signHello(h),
      signAgreement: async () => {
        throw new Error('policy refused');
      },
    };
    await expectCode(makeInitiator(world, makeTransport(makeResponder(world)), { signer: failing }).open(REQUEST), 'signer_failed');
    const impostor = new SeedBuyerSigner(testSeed('impostor'));
    const swapped = { ...failing, signAgreement: (a: TabAgreementV1) => impostor.signAgreement(a) };
    await expectCode(makeInitiator(world, makeTransport(makeResponder(world)), { signer: swapped }).open(REQUEST), 'signer_key_invalid');
  });

  it('caps the response size through the transport', async () => {
    const world = makeWorld();
    const buyer = new HandshakeInitiator({
      chain: world.chain,
      signer: world.buyer,
      genesis: GENESIS,
      bureau: BUREAU,
      buyerToken: 101n,
      lineId: LINE_ID,
      transport: makeTransport(makeResponder(world)),
      now: world.clock.now,
      maxResponseBytes: 100,
    });
    await expectCode(buyer.open(REQUEST), 'transport_error');
  });
});
