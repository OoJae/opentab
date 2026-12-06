/**
 * EVM buyer session keys in the handshake (spec §1.2, §2.0, §5): the hello names the key by
 * `iss.sessionKeyId`, the buyer signs with EIP-191 secp256k1, and the line's pinned key id decides
 * the scheme. An ed25519 hello is unchanged.
 */
import {
  ed25519KeyId,
  ed25519Sign,
  helloSigningBytes,
  jcsString,
  secp256k1KeyId,
  secp256k1PublicKey,
  SECP256K1_N,
  secp256k1SignEip191,
  sessionKeyIdHex,
  signHello,
  TabAgreementV1Codec,
  toHex,
  utf8,
  verifyAccept,
  verifyHello,
} from '@opentab/codec';
import { describe, expect, it } from 'vitest';
import {
  buyerKeyBoundTo,
  buyerSessionKey,
  type HandshakeErrorCode,
  keyBoundTo,
  lineSpendDecision,
  type ResponderOutcome,
  sessionPublicKey,
} from '../src/index.js';
import {
  BUYER_BADGE,
  BUYER_KEY,
  BUYER_OWNER,
  BUYER_PUB,
  BUYER_SEED,
  EVM_KEY,
  EVM_PUB,
  EVM_SECRET,
  EvmBuyerSigner,
  evmHello,
  evmHelloBody,
  baseHello,
  helloBody,
  LINE_ID,
  makeEvmWorld,
  makeInitiator,
  makeResponder,
  makeTransport,
  makeWorld,
  NOW_MS,
  OTHER_EVM_SECRET,
  REQUEST,
  registration,
  SELLER_BADGE,
  SELLER_PUB,
  SELLER_URL,
  STRANGER,
} from './fakes.js';

function expectCode(outcome: ResponderOutcome, code: HandshakeErrorCode): void {
  if (outcome.ok) throw new Error(`expected ${code}, the hello was accepted`);
  expect(outcome.error.code).toBe(code);
}

async function expectRejects(p: Promise<unknown>, code: HandshakeErrorCode): Promise<void> {
  await expect(p).rejects.toMatchObject({ name: 'HandshakeError', code });
}

/** `sig` with S replaced by n - S: the same signature, high S, which the verifier refuses. */
function highS(sig: Uint8Array): Uint8Array {
  const s = BigInt(`0x${toHex(sig.subarray(32))}`);
  const out = Uint8Array.from(sig);
  out.set(Buffer.from((SECP256K1_N - s).toString(16).padStart(64, '0'), 'hex'), 32);
  return out;
}

describe('buyer session key checks', () => {
  it('buyerSessionKey accepts both buyer key forms; the seller checks stay ed25519-only', () => {
    expect(buyerSessionKey(BUYER_KEY)).toBe('ed25519');
    expect(buyerSessionKey(EVM_KEY)).toBe('secp256k1');
    expect(buyerSessionKey(ed25519KeyId(BUYER_PUB, 'ccdtab:attestor-v1'))).toBeNull();
    expect(buyerSessionKey({ ...EVM_KEY, namespace: 'solana:x' })).toBeNull();
    expect(buyerSessionKey({ ...EVM_KEY, publicKey: EVM_PUB.subarray(0, 32) })).toBeNull();
    expect(sessionPublicKey(EVM_KEY)).toBeNull();
    const reg = registration(BUYER_OWNER, EVM_KEY);
    expect(buyerKeyBoundTo(reg, BUYER_OWNER, EVM_KEY)).toBe(true);
    expect(buyerKeyBoundTo(reg, STRANGER, EVM_KEY)).toBe(false);
    expect(buyerKeyBoundTo(registration(BUYER_OWNER, EVM_KEY, 'Revoked'), BUYER_OWNER, EVM_KEY)).toBe(false);
    expect(keyBoundTo(reg, BUYER_OWNER, EVM_KEY)).toBe(false);
    expect(buyerKeyBoundTo(registration(BUYER_OWNER, BUYER_KEY), BUYER_OWNER, BUYER_KEY)).toBe(true);
  });

  it('the line-level check_spend reads an EVM line key as the contract does', () => {
    const world = makeEvmWorld();
    const line = world.chain.lines.get(LINE_ID)!;
    const base = {
      line,
      nowMs: BigInt(NOW_MS),
      lineStanding: { k: 0, openLimits: 0n, openDefaults: 0, flagUntil: 0n, defaultsTotal: 0, onTimeCycles: 0 },
      linkedStanding: null,
      registryOk: true,
      buyerAgent: world.chain.agents.get(101n)!,
      sellerAgent: world.chain.agents.get(202n)!,
    };
    expect(lineSpendDecision({ ...base, buyerKey: registration(BUYER_OWNER, EVM_KEY) })).toEqual({ go: true });
    expect(lineSpendDecision({ ...base, buyerKey: registration(STRANGER, EVM_KEY) })).toEqual({ go: false, reason: 'KeyRevokedOrDisplaced' });
    expect(lineSpendDecision({ ...base, buyerKey: null })).toEqual({ go: false, reason: 'KeyRevokedOrDisplaced' });
  });
});

describe('the responder and an EVM key', () => {
  it('accepts a hello naming the line key by iss.sessionKeyId, signed with EIP-191', async () => {
    const world = makeEvmWorld();
    const hello = evmHello(world);
    const out = await makeResponder(world).handleBody(evmHelloBody(hello));
    if (!out.ok) throw out.error;
    expect(out.accepted.hello).toEqual(hello);
    expect(verifyAccept(out.accepted.accept, out.accepted.acceptSig, SELLER_PUB)).toBe(true);
    expect(out.accepted.agreement.lineId).toBe(LINE_ID);
  });

  it('refuses a sessionKeyId the line does not pin', async () => {
    const world = makeEvmWorld();
    const other = secp256k1KeyId(secp256k1PublicKey(OTHER_EVM_SECRET));
    world.chain.setKey(registration(BUYER_OWNER, other));
    const responder = makeResponder(world);
    // Another EVM key, correctly signed by it.
    const foreign = await responder.handleBody(evmHelloBody(evmHello(world, {}, other), OTHER_EVM_SECRET));
    expectCode(foreign, 'key_mismatch');
    if (!foreign.ok) expect(foreign.error.message).toBe('iss.sessionKeyId is not the session key the line pins');
    // The same public key under another chain id: a different key id.
    const otherChain = secp256k1KeyId(EVM_PUB, 'eip155:1');
    expectCode(await responder.handleBody(evmHelloBody(evmHello(world, {}, otherChain))), 'key_mismatch');
    // A line pinning the ed25519 key refuses the EVM key, and the reverse.
    const edWorld = makeWorld();
    expectCode(await makeResponder(edWorld).handleBody(evmHelloBody(evmHello(edWorld))), 'key_mismatch');
    expectCode(await responder.handleBody(helloBody(baseHello(world))), 'key_mismatch');
  });

  it('refuses a signature of the wrong scheme, by another key, or with a high S', async () => {
    const world = makeEvmWorld();
    const responder = makeResponder(world);
    const hello = evmHello(world);
    // An ed25519 signature over the same bytes, with the sessionKeyId form.
    const edSig = ed25519Sign(helloSigningBytes(hello), BUYER_SEED);
    const wrongScheme = await responder.handleBody(evmHelloBody(hello, EVM_SECRET, edSig));
    expectCode(wrongScheme, 'bad_signature');
    if (!wrongScheme.ok) expect(wrongScheme.error.message).toBe('the hello signature does not verify under iss.sessionKeyId');
    // An EIP-191 signature by the EVM key over an ed25519-form hello.
    const edHello = baseHello(world);
    const crossed = await responder.handleBody(evmHelloBody(edHello, EVM_SECRET));
    expectCode(crossed, 'bad_signature');
    if (!crossed.ok) expect(crossed.error.message).toBe('the hello signature does not verify under iss.sessionKey');
    // Another EVM key's signature, and the malleated (high-S) form of the right one.
    expectCode(await responder.handleBody(evmHelloBody(evmHello(world), OTHER_EVM_SECRET)), 'bad_signature');
    const h2 = evmHello(world);
    const good = secp256k1SignEip191(helloSigningBytes(h2), EVM_SECRET);
    expectCode(await responder.handleBody(evmHelloBody(h2, EVM_SECRET, highS(good))), 'bad_signature');
    // Signature checks come before any chain read.
    expect(world.chain.calls).toEqual([]);
  });

  it('refuses a malformed sessionKeyId, both forms at once, and an ed25519 key in sessionKeyId', async () => {
    const world = makeEvmWorld();
    const responder = makeResponder(world);
    const named = (sessionKeyId: string) => evmHello(world, { iss: { badge: BUYER_BADGE, lineId: '7', sessionKeyId } });
    for (const hello of [
      named(sessionKeyIdHex(EVM_KEY).toUpperCase()),
      named(''),
      named('0'),
      named('00'),
      named(sessionKeyIdHex(BUYER_KEY)),
      named(sessionKeyIdHex(ed25519KeyId(BUYER_PUB, 'ccdtab:attestor-v1'))),
      { ...evmHello(world), iss: { ...evmHello(world).iss, sessionKey: toHex(BUYER_PUB) } },
      { ...evmHello(world), extra: 1 },
    ]) {
      expectCode(await responder.handleBody(evmHelloBody(hello as never)), 'invalid_hello');
    }
    expect(world.chain.calls).toEqual([]);
  });

  it('takes each nonce once per key, and checks the key binding (check_spend) for the EVM key', async () => {
    const world = makeEvmWorld();
    const responder = makeResponder(world);
    const body = evmHelloBody(evmHello(world));
    expect((await responder.handleBody(body)).ok).toBe(true);
    expectCode(await responder.handleBody(body), 'replayed_nonce');

    const displaced = makeEvmWorld();
    displaced.chain.setKey(registration(STRANGER, EVM_KEY));
    expectCode(await makeResponder(displaced).handleBody(evmHelloBody(evmHello(displaced))), 'key_revoked_or_displaced');
    const revoked = makeEvmWorld();
    revoked.chain.setKey(registration(BUYER_OWNER, EVM_KEY, 'Revoked'));
    expectCode(await makeResponder(revoked).handleBody(evmHelloBody(evmHello(revoked))), 'key_revoked_or_displaced');
  });
});

describe('the initiator and an EVM key', () => {
  it('sends the sessionKeyId hello, checks its own EIP-191 signatures, and returns openTab params', async () => {
    const world = makeEvmWorld();
    const transport = makeTransport(makeResponder(world));
    const out = await makeInitiator(world, transport, { signer: world.evmBuyer }).open(REQUEST);
    expect(out.hello.iss).toEqual({ badge: BUYER_BADGE, lineId: '7', sessionKeyId: sessionKeyIdHex(EVM_KEY) });
    expect(verifyHello(out.hello, out.helloSig, EVM_KEY, { strict: true })).toBe(true);
    expect(verifyHello(out.hello, out.helloSig, BUYER_KEY)).toBe(false);
    const { agreement, buyerSig, sellerSig } = out.openTab;
    expect(TabAgreementV1Codec.verifySession(agreement, buyerSig, EVM_KEY)).toBe(true);
    expect(TabAgreementV1Codec.verify(agreement, sellerSig, SELLER_PUB, { strict: true })).toBe(true);
    expect(agreement.handshakeHash).toEqual(out.handshakeHash);
    expect(transport.sent).toHaveLength(1);
    expect(transport.sent[0]).toBe(jcsString({ hello: out.hello, sig: toHex(out.helloSig) }));
    expect(transport.sent[0]).not.toContain('"sessionKey"');
  });

  it('refuses an EVM signer whose key the line does not pin, whose key id is malformed, or that signs with another key', async () => {
    const world = makeEvmWorld();
    const transport = makeTransport(makeResponder(world));
    // The line pins the EVM key; an ed25519 signer, and the EVM key under another chain id.
    await expectRejects(makeInitiator(world, transport).open(REQUEST), 'key_mismatch');
    await expectRejects(makeInitiator(world, transport, { signer: new EvmBuyerSigner(EVM_SECRET, 'eip155:1') }).open(REQUEST), 'key_mismatch');
    const evm = world.evmBuyer;
    const wrongType = { ...signerOf(evm), keyId: async () => ({ ...EVM_KEY, keyType: 'ed25519' }) };
    await expectRejects(makeInitiator(world, transport, { signer: wrongType }).open(REQUEST), 'signer_key_invalid');
    const otherPub = { ...signerOf(evm), publicKey: async () => secp256k1PublicKey(OTHER_EVM_SECRET) };
    await expectRejects(makeInitiator(world, transport, { signer: otherPub }).open(REQUEST), 'signer_key_invalid');
    const impostor = new EvmBuyerSigner(OTHER_EVM_SECRET);
    const lying = { ...signerOf(evm), signHello: (h: Parameters<EvmBuyerSigner['signHello']>[0]) => impostor.signHello(h) };
    await expectRejects(makeInitiator(world, transport, { signer: lying }).open(REQUEST), 'signer_key_invalid');
    expect(transport.sent).toHaveLength(0);
    const badAgreement = { ...signerOf(evm), signAgreement: (a: Parameters<EvmBuyerSigner['signAgreement']>[0]) => impostor.signAgreement(a) };
    await expectRejects(makeInitiator(world, transport, { signer: badAgreement }).open(REQUEST), 'signer_key_invalid');
  });
});

describe('an ed25519 hello is unchanged', () => {
  it('the initiator sends exactly the iss.sessionKey hello it sent before EVM keys', async () => {
    const world = makeWorld();
    const transport = makeTransport(makeResponder(world));
    const nonce = new Uint8Array(16).fill(7);
    const out = await makeInitiator(world, transport, { randomBytes: () => nonce }).open(REQUEST);
    const iat = Math.floor(NOW_MS / 1000);
    const expected = {
      iss: { badge: BUYER_BADGE, lineId: LINE_ID.toString(), sessionKey: toHex(BUYER_PUB) },
      aud: { badge: SELLER_BADGE, url: SELLER_URL },
      terms: { limit: REQUEST.limit.toString(), cycleMs: Number(REQUEST.cycleMs), maxLanes: REQUEST.maxLanes },
      nonce: Buffer.from(nonce).toString('base64url'),
      iat,
      exp: iat + 30,
    };
    expect(out.hello).toEqual(expected);
    expect(out.helloSig).toEqual(signHello(expected, BUYER_SEED));
    expect(transport.sent).toEqual([jcsString({ hello: expected, sig: toHex(signHello(expected, BUYER_SEED)) })]);
    expect(TabAgreementV1Codec.verify(out.openTab.agreement, out.openTab.buyerSig, BUYER_PUB, { strict: true })).toBe(true);
  });

  it('the responder refuses an ed25519 hello with the same messages as before', async () => {
    const world = makeWorld();
    const responder = makeResponder(world);
    const bad = await responder.handleBody(helloBody(baseHello(world), EVM_SECRET.subarray(0, 32)));
    expectCode(bad, 'bad_signature');
    if (!bad.ok) expect(bad.error.message).toBe('the hello signature does not verify under iss.sessionKey');
    world.chain.updateLine({ sessionKey: ed25519KeyId(SELLER_PUB) });
    const mismatch = await responder.handleBody(helloBody(baseHello(world)));
    expectCode(mismatch, 'key_mismatch');
    if (!mismatch.ok) expect(mismatch.error.message).toBe('iss.sessionKey is not the session key the line pins');
    const malformed = await responder.handleBody(utf8(jcsString({ hello: { ...baseHello(world), iss: { badge: BUYER_BADGE, lineId: '7' } }, sig: '00'.repeat(64) })));
    expectCode(malformed, 'invalid_hello');
    if (!malformed.ok) expect(malformed.error.message).toBe('hello.iss.sessionKey: Invalid input: expected string, received undefined');
  });
});

/** The four methods of a signer, as plain functions (so a test can replace one). */
function signerOf(s: EvmBuyerSigner) {
  return {
    keyId: () => s.keyId(),
    publicKey: () => s.publicKey(),
    signHello: (h: Parameters<EvmBuyerSigner['signHello']>[0]) => s.signHello(h),
    signAgreement: (a: Parameters<EvmBuyerSigner['signAgreement']>[0]) => s.signAgreement(a),
  };
}
