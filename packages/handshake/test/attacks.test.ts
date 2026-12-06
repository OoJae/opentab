/**
 * Attacks on the handshake, end to end through the HTTP handler: each case is something an
 * adversary can send, and the assertion is the exact refusal.
 */
import {
  acceptSigningBytes,
  agentTokenAddress,
  contractAddress,
  ed25519PublicKey,
  ed25519KeyId,
  ed25519Sign,
  encodeExternalKeyId,
  fromHex,
  type HandshakeAccept,
  type HandshakeHello,
  jcsString,
  signHello,
  TESTNET_CIS8004,
  toHex,
  utf8,
  verifyAccept,
  verifyHello,
} from '@opentab/codec';
import { describe, expect, it } from 'vitest';
import {
  createHandshakeHandler,
  DEFAULT_MAX_BODY_BYTES,
  type HandshakeHttpResponse,
  type HandshakeResponder,
  type HandshakeTransport,
  MemoryReplayStore,
} from '../src/index.js';
import {
  ATTACKER_SEED,
  baseHello,
  BUYER_KEY,
  BUYER_OWNER,
  BUYER_SEED,
  helloBody,
  makeInitiator,
  makeResponder,
  makeTransport,
  makeWorld,
  OTHER_SELLER_BADGE,
  OTHER_SELLER_SEED,
  OTHER_SELLER_TOKEN,
  OTHER_SELLER_URL,
  REQUEST,
  registration,
  SeedSellerSigner,
  SELLER_BADGE,
  SELLER_OWNER,
  SELLER_SEED,
  SELLER_URL,
  STRANGER,
  testSeed,
  type World,
} from './fakes.js';

async function post(responder: HandshakeResponder, body: Uint8Array | string): Promise<HandshakeHttpResponse> {
  const bytes = typeof body === 'string' ? utf8(body) : body;
  return createHandshakeHandler(responder).handle({
    method: 'POST',
    contentType: 'application/json',
    contentLength: bytes.length,
    body: bytes,
    source: '203.0.113.7',
  });
}

function expectRefusal(res: HandshakeHttpResponse, status: number, code: string): void {
  expect({ status: res.status, error: (JSON.parse(res.body) as { error: string }).error }).toEqual({ status, error: code });
}

function signed(hello: HandshakeHello, seed = BUYER_SEED): string {
  return jcsString({ hello, sig: toHex(signHello(hello, seed)) });
}

describe('relay to a different seller (wrong aud)', () => {
  it('seller B refuses a hello the buyer addressed to seller A', async () => {
    const world = makeWorld();
    // Seller A (malicious) forwards the buyer's hello, unchanged, to seller B.
    const sellerB = makeResponder(world, {
      sellerToken: OTHER_SELLER_TOKEN,
      signer: new SeedSellerSigner(OTHER_SELLER_SEED),
      publicUrls: [OTHER_SELLER_URL],
    });
    const helloForA = baseHello(world);
    expectRefusal(await post(sellerB, helloBody(helloForA)), 403, 'wrong_audience_badge');
  });

  it('a relay that rewrites aud breaks the signature', async () => {
    const world = makeWorld();
    const sellerB = makeResponder(world, {
      sellerToken: OTHER_SELLER_TOKEN,
      signer: new SeedSellerSigner(OTHER_SELLER_SEED),
      publicUrls: [OTHER_SELLER_URL],
    });
    const hello = baseHello(world);
    const sig = toHex(signHello(hello, BUYER_SEED));
    const rewritten = { ...hello, aud: { badge: OTHER_SELLER_BADGE, url: OTHER_SELLER_URL } };
    expectRefusal(await post(sellerB, jcsString({ hello: rewritten, sig })), 401, 'bad_signature');
  });
});

describe('wrong URL', () => {
  it('refuses any aud.url other than the exact public URL', async () => {
    const world = makeWorld();
    const responder = makeResponder(world);
    for (const url of [
      'http://seller.example/.well-known/ccd-tab/handshake',
      'https://seller.example/.well-known/ccd-tab/handshake/',
      'https://seller.example/.well-known/ccd-tab/handshake?x=1',
      'https://SELLER.example/.well-known/ccd-tab/handshake',
      'https://seller.example:443/.well-known/ccd-tab/handshake',
      'https://seller.example.evil.example/.well-known/ccd-tab/handshake',
      'https://seller.example/other',
    ]) {
      expectRefusal(await post(responder, helloBody(baseHello(world, { aud: { badge: SELLER_BADGE, url } }))), 403, 'wrong_audience_url');
    }
  });
});

describe('cloned card served from another URL', () => {
  const CLONE_URL = 'https://clone.example/.well-known/ccd-tab/handshake';

  it('the real seller refuses a hello dialled at the clone and relayed', async () => {
    const world = makeWorld();
    expectRefusal(await post(makeResponder(world), helloBody(baseHello(world, { aud: { badge: SELLER_BADGE, url: CLONE_URL } }))), 403, 'wrong_audience_url');
  });

  it('a buyer that checks the registered card never dials the clone', async () => {
    const world = makeWorld();
    const transport = makeTransport(makeResponder(world));
    // The registered card (fetched from agent_uri, hash-checked) declares only seller.example;
    // the clone's copy at clone.example is never consulted.
    const cards = { verifiedCard: async (tokenId: bigint) => ({ tokenId, json: { url: 'https://seller.example/a2a' } }) };
    const buyer = makeInitiator(world, transport, { cards });
    await expect(buyer.open({ ...REQUEST, url: CLONE_URL })).rejects.toMatchObject({ code: 'url_not_in_card' });
    expect(transport.sent).toHaveLength(0);
    await expect(buyer.open(REQUEST)).resolves.toMatchObject({ url: SELLER_URL });
  });

  it('a clone that also proxies to the real seller cannot change aud', async () => {
    const world = makeWorld();
    const responder = makeResponder(world);
    // The clone receives a hello addressed to itself and forwards it to the real seller.
    const helloToClone = baseHello(world, { aud: { badge: SELLER_BADGE, url: CLONE_URL } });
    expectRefusal(await post(responder, helloBody(helloToClone)), 403, 'wrong_audience_url');
  });
});

describe('expired and future hellos', () => {
  it('refuses an expired hello', async () => {
    const world = makeWorld();
    const hello = baseHello(world);
    world.clock.ms += 41_000;
    expectRefusal(await post(makeResponder(world), helloBody(hello)), 401, 'expired');
  });

  it('refuses an iat in the future', async () => {
    const world = makeWorld();
    const iat = Math.floor(world.clock.ms / 1000) + 3600;
    expectRefusal(await post(makeResponder(world), helloBody(baseHello(world, { iat, exp: iat + 30 }))), 401, 'iat_in_future');
  });

  it('refuses a stretched window', async () => {
    const world = makeWorld();
    const iat = Math.floor(world.clock.ms / 1000);
    expectRefusal(await post(makeResponder(world), helloBody(baseHello(world, { iat, exp: iat + 3600 }))), 400, 'invalid_window');
  });
});

describe('replayed nonce', () => {
  it('accepts a hello once', async () => {
    const world = makeWorld();
    const responder = makeResponder(world);
    const body = helloBody(baseHello(world));
    expect((await post(responder, body)).status).toBe(200);
    expectRefusal(await post(responder, body), 409, 'replayed_nonce');
  });

  it('refuses the same nonce in a fresh, validly signed hello from the same key', async () => {
    const world = makeWorld();
    const responder = makeResponder(world);
    const first = baseHello(world);
    expect((await post(responder, helloBody(first))).status).toBe(200);
    world.clock.ms += 1000;
    const again = { ...baseHello(world), nonce: first.nonce };
    expectRefusal(await post(responder, helloBody(again)), 409, 'replayed_nonce');
  });

  it('refuses concurrent copies of one hello', async () => {
    const world = makeWorld();
    const responder = makeResponder(world);
    const body = helloBody(baseHello(world));
    const results = await Promise.all([post(responder, body), post(responder, body), post(responder, body)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409, 409]);
  });

  it('a forger cannot burn a victim\'s nonce', async () => {
    const world = makeWorld();
    const responder = makeResponder(world);
    const hello = baseHello(world);
    expectRefusal(await post(responder, signed(hello, ATTACKER_SEED)), 401, 'bad_signature');
    expect((await post(responder, helloBody(hello))).status).toBe(200);
  });
});

describe('nonce store flood', () => {
  /** A hello signed by a fresh key no line pins, for the victim's line. */
  function throwaway(world: World, i: number): string {
    const seed = testSeed(`throwaway key ${i}`);
    const hello = baseHello(world);
    return signed({ ...hello, iss: { ...hello.iss, sessionKey: toHex(ed25519PublicKey(seed)) } }, seed);
  }

  it('a hello from a key no line pins takes no place in the nonce store', async () => {
    const world = makeWorld();
    const replay = new MemoryReplayStore({ maxEntries: 2, now: world.clock.now });
    const responder = makeResponder(world, { replay });
    // Each is validly self-signed; before the nonce was taken after the line read, the first two
    // filled the store and every later hello, honest ones too, was refused 503 replay_cache_full.
    for (let i = 0; i < 5; i++) expectRefusal(await post(responder, throwaway(world, i)), 403, 'key_mismatch');
    const otherBadge = baseHello(world, { iss: { ...baseHello(world).iss, badge: agentTokenAddress(TESTNET_CIS8004, 999n) } });
    expectRefusal(await post(responder, helloBody(otherBadge)), 403, 'badge_line_mismatch');
    expect(replay.size).toBe(0);
    expect((await post(responder, helloBody(baseHello(world)))).status).toBe(200);
    expect(replay.size).toBe(1);
  });

  it('a hello over its badge budget takes no place in the nonce store', async () => {
    const world = makeWorld();
    const replay = new MemoryReplayStore({ now: world.clock.now });
    const responder = makeResponder(world, { replay, perBadgeLimit: { capacity: 1, refillPerSecond: 0.001 } });
    expect((await post(responder, helloBody(baseHello(world)))).status).toBe(200);
    expectRefusal(await post(responder, helloBody(baseHello(world))), 429, 'rate_limited');
    expect(replay.size).toBe(1);
  });

  it("a replayed hello gives its badge's token back, so replays cannot use up an honest badge's budget", async () => {
    const world = makeWorld();
    const responder = makeResponder(world, { perBadgeLimit: { capacity: 2, refillPerSecond: 0.001 } });
    const captured = helloBody(baseHello(world));
    expect((await post(responder, captured)).status).toBe(200);
    // Replays of a captured hello within its life: each is refused, none spends the badge's budget.
    for (let i = 0; i < 5; i++) expectRefusal(await post(responder, captured), 409, 'replayed_nonce');
    // The badge still has the token the replays took and gave back: its next fresh hello is accepted.
    expect((await post(responder, helloBody(baseHello(world)))).status).toBe(200);
    expectRefusal(await post(responder, helloBody(baseHello(world))), 429, 'rate_limited');
  });

  it('a replay starts no badge or credential read', async () => {
    const world = makeWorld();
    let badgeReads = 0;
    let credentialReads = 0;
    const responder = makeResponder(world, {
      badges: { verifyBadge: async () => (badgeReads++, { valid: true, issues: [] }) },
      credentials: { credentialExpiries: async () => (credentialReads++, [BigInt(world.clock.ms) + 365n * 86_400_000n]) },
    });
    const body = helloBody(baseHello(world));
    expect((await post(responder, body)).status).toBe(200);
    expectRefusal(await post(responder, body), 409, 'replayed_nonce');
    expect({ badgeReads, credentialReads }).toEqual({ badgeReads: 1, credentialReads: 1 });
  });
});

describe('displaced and revoked keys', () => {
  it('refuses a session key now bound to another account', async () => {
    const world = makeWorld();
    world.chain.setKey(registration(STRANGER, BUYER_KEY));
    expectRefusal(await post(makeResponder(world), helloBody(baseHello(world))), 403, 'key_revoked_or_displaced');
  });

  it('refuses a revoked session key', async () => {
    const world = makeWorld();
    world.chain.setKey(registration(BUYER_OWNER, BUYER_KEY, 'Revoked'));
    expectRefusal(await post(makeResponder(world), helloBody(baseHello(world))), 403, 'key_revoked_or_displaced');
  });

  it('refuses an unbound session key', async () => {
    const world = makeWorld();
    world.chain.keys.delete(toHex(encodeExternalKeyId(BUYER_KEY)));
    expectRefusal(await post(makeResponder(world), helloBody(baseHello(world))), 403, 'key_revoked_or_displaced');
  });

  it('refuses a registration that holds a different form of the key', async () => {
    const world = makeWorld();
    // CIS-8 looks keys up by a canonical form, so the stored key can differ from the query.
    const stored = registration(BUYER_OWNER, { ...BUYER_KEY, keyType: 'ed25519-other' });
    world.chain.keys.set(toHex(encodeExternalKeyId(BUYER_KEY)), stored);
    expectRefusal(await post(makeResponder(world), helloBody(baseHello(world))), 403, 'key_revoked_or_displaced');
  });

  it('refuses an attacker key presented for the victim\'s line', async () => {
    const world = makeWorld();
    const attackerHello = baseHello(world);
    const forged = {
      ...attackerHello,
      iss: { ...attackerHello.iss, sessionKey: toHex(ed25519PublicKey(ATTACKER_SEED)) },
    };
    expectRefusal(await post(makeResponder(world), signed(forged, ATTACKER_SEED)), 403, 'key_mismatch');
  });
});

describe('tampered body', () => {
  it('refuses any change to a signed hello', async () => {
    const world = makeWorld();
    const responder = makeResponder(world);
    const tampers: ((h: HandshakeHello) => HandshakeHello)[] = [
      (h) => ({ ...h, terms: { ...h.terms, limit: '49000000' } }),
      (h) => ({ ...h, terms: { ...h.terms, maxLanes: 16 } }),
      (h) => ({ ...h, terms: { ...h.terms, cycleMs: 7_200_000 } }),
      (h) => ({ ...h, nonce: `${h.nonce}x` }),
      (h) => ({ ...h, exp: h.exp - 1 }),
      (h) => ({ ...h, iat: h.iat - 1 }),
    ];
    for (const tamper of tampers) {
      const hello = baseHello(world);
      const sig = toHex(signHello(hello, BUYER_SEED));
      expectRefusal(await post(responder, jcsString({ hello: tamper(hello), sig })), 401, 'bad_signature');
    }
  });

  it('refuses a flipped signature bit', async () => {
    const world = makeWorld();
    const hello = baseHello(world);
    const sig = signHello(hello, BUYER_SEED);
    sig[10] = sig[10]! ^ 1;
    expectRefusal(await post(makeResponder(world), jcsString({ hello, sig: toHex(sig) })), 401, 'bad_signature');
  });
});

describe('wrong signature', () => {
  it('refuses signatures by other keys, over other domains, or for other hellos', async () => {
    const world = makeWorld();
    const responder = makeResponder(world);
    const hello = baseHello(world);
    const cases = [
      toHex(signHello(hello, SELLER_SEED)),
      toHex(signHello(hello, ATTACKER_SEED)),
      '00'.repeat(64),
      toHex(ed25519Sign(acceptSigningBytes(hello as never), BUYER_SEED)),
      toHex(ed25519Sign(utf8(jcsString(hello)), BUYER_SEED)),
      toHex(signHello(baseHello(world), BUYER_SEED)),
    ];
    for (const sig of cases) expectRefusal(await post(responder, jcsString({ hello, sig })), 401, 'bad_signature');
  });
});

describe('oversized body', () => {
  it('refuses a declared length over the cap without reading the body', async () => {
    const world = makeWorld();
    const handler = createHandshakeHandler(makeResponder(world));
    const body = new ReadableStream<Uint8Array>({
      pull() {
        throw new Error('the body must not be read');
      },
    });
    const res = await handler.handle({ method: 'POST', contentType: 'application/json', contentLength: DEFAULT_MAX_BODY_BYTES + 1, body, source: 's' });
    expectRefusal(res, 413, 'body_too_large');
  });

  it('stops reading a streamed body at the cap', async () => {
    const world = makeWorld();
    const handler = createHandshakeHandler(makeResponder(world), { maxBodyBytes: 1024 });
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        controller.enqueue(new Uint8Array(512).fill(0x20));
      },
    });
    const res = await handler.handle({ method: 'POST', contentType: 'application/json', contentLength: null, body, source: 's' });
    expectRefusal(res, 413, 'body_too_large');
    expect(pulled).toBeLessThanOrEqual(4);
  });

  it('refuses a padded hello over the cap', async () => {
    const world = makeWorld();
    const hello = baseHello(world, { nonce: 'n'.repeat(128) });
    const padded = `${signed(hello)}${' '.repeat(DEFAULT_MAX_BODY_BYTES)}`;
    expectRefusal(await post(makeResponder(world), padded), 413, 'body_too_large');
  });
});

describe('malformed JSON', () => {
  it('refuses bodies that are not UTF-8 JSON', async () => {
    const world = makeWorld();
    const responder = makeResponder(world);
    for (const body of ['', '{', '{"hello":', 'null,', '﻿{}', "{'hello':1}", 'NaN']) {
      expectRefusal(await post(responder, body), 400, 'malformed_json');
    }
    expectRefusal(await post(responder, Uint8Array.of(0x7b, 0xff, 0x7d)), 400, 'malformed_json');
  });

  it('refuses well-formed JSON of the wrong shape', async () => {
    const world = makeWorld();
    const responder = makeResponder(world);
    const hello = baseHello(world);
    const sig = toHex(signHello(hello, BUYER_SEED));
    const bodies: unknown[] = [
      null,
      [],
      'hello',
      { hello },
      { hello, sig, extra: 1 },
      { hello: { ...hello, extra: true }, sig },
      { hello: { ...hello, iss: { ...hello.iss, lineId: '007' } }, sig },
      { hello: { ...hello, iss: { ...hello.iss, lineId: '18446744073709551616' } }, sig },
      { hello: { ...hello, iss: { ...hello.iss, sessionKey: hello.iss.sessionKey.toUpperCase() } }, sig },
      { hello: { ...hello, iss: { ...hello.iss, badge: 'not-a-badge' } }, sig },
      { hello: { ...hello, terms: { ...hello.terms, limit: 10 } }, sig },
      { hello: { ...hello, terms: { ...hello.terms, maxLanes: 0 } }, sig },
      { hello: { ...hello, terms: { ...hello.terms, cycleMs: 1.5 } }, sig },
      { hello: { ...hello, iat: -1 }, sig },
      { hello: { ...hello, nonce: 'short' }, sig },
      { hello: { ...hello, nonce: 'has spaces in it!!' }, sig },
      { hello, sig: sig.slice(2) },
    ];
    for (const body of bodies) expectRefusal(await post(responder, jcsString(body)), 400, 'invalid_hello');
  });

  it('refuses a buyer badge from another registry', async () => {
    const world = makeWorld();
    const foreign = agentTokenAddress(contractAddress(12803n, 0n), 101n);
    const hello = baseHello(world, { iss: { ...baseHello(world).iss, badge: foreign } });
    expectRefusal(await post(makeResponder(world), helloBody(hello)), 400, 'invalid_hello');
  });
});

describe('non-JCS-canonical input', () => {
  function variants(world: World): string[] {
    const hello = baseHello(world);
    const canonical = signed(hello);
    const parsed = JSON.parse(canonical) as { hello: HandshakeHello; sig: string };
    return [
      JSON.stringify(parsed, null, 2),
      `${canonical}\n`,
      ` ${canonical}`,
      JSON.stringify({ sig: parsed.sig, hello: parsed.hello }),
      canonical.replace('"exp":', '"exp":0,"exp":'),
      canonical.replace(`"iat":${hello.iat}`, `"iat":${hello.iat}.0`),
      canonical.replace(`"iat":${hello.iat}`, `"iat":${hello.iat / 1e9}e9`),
      canonical.replace('"nonce"', '"\\u006eonce"'),
      canonical.replace('/', '\\/'),
    ];
  }

  it('refuses every non-canonical serialization of a valid hello', async () => {
    const world = makeWorld();
    const responder = makeResponder(world);
    for (const body of variants(world)) expectRefusal(await post(responder, body), 400, 'non_canonical_json');
  });

  it('a duplicate key cannot smuggle a second value past the signature', async () => {
    const world = makeWorld();
    const hello = baseHello(world);
    const canonical = signed(hello);
    // A parser that kept the first value would see limit 10 CCD; JSON.parse keeps the last.
    const smuggled = canonical.replace('"limit":"10000000"', '"limit":"10000000","limit":"50000000"');
    expectRefusal(await post(makeResponder(world), smuggled), 400, 'non_canonical_json');
  });
});

describe('small-order session keys', () => {
  // The identity point: under ZIP-215, R = identity and S = 0 "verify" for every message.
  const IDENTITY = Uint8Array.from([1, ...new Array<number>(31).fill(0)]);
  const FORGERY = toHex(Uint8Array.from([...IDENTITY, ...new Array<number>(32).fill(0)]));
  // The contract's rules (ed25519-zebra); the codec verifies strictly unless told otherwise.
  const ZIP215 = { strict: false } as const;

  it('the responder refuses a universal forgery that ZIP-215 would accept', async () => {
    const world = makeWorld();
    const weakKey = ed25519KeyId(IDENTITY);
    world.chain.updateLine({ sessionKey: weakKey });
    world.chain.setKey(registration(BUYER_OWNER, weakKey));
    const hello = baseHello(world, { iss: { ...baseHello(world).iss, sessionKey: toHex(IDENTITY) } });
    expect(verifyHello(hello, fromHex(FORGERY), IDENTITY, ZIP215)).toBe(true);
    expectRefusal(await post(makeResponder(world), jcsString({ hello, sig: FORGERY })), 401, 'bad_signature');
  });

  it('the initiator refuses a seller whose pinned key is small-order', async () => {
    const sellerWorld = makeWorld();
    const buyerWorld = makeWorld();
    const weakKey = ed25519KeyId(IDENTITY);
    buyerWorld.chain.updateSeller({ sessionKey: weakKey });
    buyerWorld.chain.setKey(registration(SELLER_OWNER, weakKey));
    const honest = makeTransport(makeResponder(sellerWorld));
    const forging: HandshakeTransport = {
      async post(url, body, opts) {
        const res = await honest.post(url, body, opts);
        const env = JSON.parse(new TextDecoder().decode(res.body)) as { accept: HandshakeAccept; sig: string };
        const accept = { ...env.accept, sellerSig: FORGERY };
        expect(verifyAccept(accept, fromHex(FORGERY), IDENTITY, ZIP215)).toBe(true);
        return { ...res, body: utf8(jcsString({ accept, sig: FORGERY })) };
      },
    };
    await expect(makeInitiator(buyerWorld, forging).open(REQUEST)).rejects.toMatchObject({ code: 'bad_accept_signature' });
  });
});
