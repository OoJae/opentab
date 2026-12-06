import path from 'node:path';
import {
  Cis8CanonicalMessageCodec,
  type ContractAddress,
  decodeRegisterExternalKeyParams,
  ed25519KeyId,
  ed25519PublicKey,
  ed25519Sign,
  encodeExternalKeyId,
  evmAddress,
  formatContractAddress,
  fromHex,
  secp256k1KeyId,
  secp256k1PublicKey,
  toHex,
} from '@opentab/codec';
import { type AgentWalletProofInput, generateKeyFile } from '@opentab/keyd';
import { agentBadge, verifyCardSignature } from '@opentab/registry';
import { describe, expect, it } from 'vitest';
import { KeyFileOwnerSigner } from '../src/adapters/keyfile.js';
import { CCD_TAB_EXTENSION_URI } from '../src/card.js';
import { Onboarder, type RunResult } from '../src/onboarder.js';
import { energyWithMargin } from '../src/tx.js';
import { createPlan, MemoryPlanStore, parsePlan, type Plan, type PlanStore, type StepName } from '../src/plan.js';
import type { SessionKeys } from '../src/ports.js';
import { checkFunding, planSummary } from '../src/report.js';
import { BUREAU, walletExportFile } from './fakes.js';
import { BASE, harness, OTHER, OWNER, OWNER_SEED, specFor, START, WALLET, WALLET_SEED } from './harness.js';

function steps(plan: Plan): Record<string, string> {
  return Object.fromEntries(Object.entries(plan.steps).map(([k, v]) => [k, v.status]));
}

describe('a seller, end to end with key files', () => {
  it('registers, sets the wallet, binds the key, pins the badge and registers the seller', async () => {
    const h = await harness('seller');
    const first = await h.run();
    expect(first.state).toBe('pending_hosting');
    expect(first.step).toBe('badge');
    expect(steps(first.plan)).toMatchObject({ register: 'done', setAgentWallet: 'done', sessionKey: 'done', badge: 'pending_hosting', role: 'pending' });
    expect(h.chain.txCount).toBe(4);

    h.cards.hostAll(BASE);
    const second = await h.run();
    expect(second.state).toBe('complete');
    expect(steps(second.plan)).toEqual({ register: 'done', setAgentWallet: 'done', sessionKey: 'done', badge: 'done', role: 'done' });
    expect(h.chain.txCount).toBe(5);

    const plan = await h.saved();
    const tokenId = BigInt(plan.tokenId ?? '0');
    expect(plan.steps.register.data.badge).toBe(agentBadge(tokenId));
    for (const s of ['register', 'setAgentWallet', 'sessionKey', 'badge', 'role'] as const) {
      expect(plan.steps[s].txHash).toMatch(/^[0-9a-f]{64}$/);
      expect(plan.steps[s].explorer).toBe(`https://ccdexplorer.io/testnet/transaction/${plan.steps[s].txHash}`);
      expect(plan.steps[s].pending).toBeNull();
    }
    const agent = await h.chain.agentOf(tokenId);
    expect(agent).toMatchObject({ ownerAccount: OWNER, agentWallet: WALLET, agentUri: plan.cards.badged?.url, metadataHash: plan.cards.badged?.sha256 });
    expect(agent?.agentWallet).not.toBe(agent?.ownerAccount);
    expect(plan.cards.initial?.url).toBe(`${BASE}/cards/${plan.cards.initial?.sha256}.json`);
    expect(plan.steps.badge.data).toMatchObject({ badgeValid: 'true', hostedBadgeValid: 'true' });

    const key = ed25519KeyId(fromHex(plan.sessionKey?.publicKey ?? ''));
    expect(await h.chain.ownerOfKey(key)).toEqual({ owner: OWNER, status: 'Active' });
    const seller = await h.chain.sellerOf(BUREAU, tokenId);
    expect(toHex(seller?.policy.priceScheduleHash ?? new Uint8Array())).toBe('33'.repeat(32));
    expect(plan.steps.role.data.policyHash).toMatch(/^[0-9a-f]{64}$/);

    // Every MCP builder was compared byte for byte with the codec.
    const notes = Object.values(plan.steps).flatMap((s) => s.notes);
    for (const tool of ['build_register', 'set_agent_wallet_canonical_bytes', 'build_set_agent_wallet', 'build_cis8_canonical_bytes', 'build_cis8_register', 'build_set_agent_uri']) {
      expect(notes).toContain(`${tool} matches the codec byte for byte`);
    }
    expect(notes).toContain('build_agent_badge matches the local badge block');
    // Energy is the dry run + 20 %.
    expect(plan.steps.register.data.energy).toBe(energyWithMargin(1000n).toString());
    expect(energyWithMargin(1000n)).toBe(1200n);
    expect(energyWithMargin(1001n)).toBe(1202n);
  });

  it('sends nothing more when a complete plan runs again', async () => {
    const h = await harness('seller');
    await h.run();
    h.cards.hostAll(BASE);
    await h.run();
    const before = h.chain.sends.length;
    const again = await h.run();
    expect(again.state).toBe('complete');
    expect(h.chain.sends.length).toBe(before);
  });

  it('serves a card with the badge, the ccd-tab/v1 extension and the agent wallet', async () => {
    const h = await harness('seller');
    await h.run();
    const plan = await h.saved();
    const bytes = h.cards.stored.get(plan.cards.badged?.sha256 ?? '');
    const card = JSON.parse(new TextDecoder().decode(bytes)) as { capabilities: { extensions: { uri: string; params: Record<string, unknown> }[] } };
    const uris = card.capabilities.extensions.map((e) => e.uri);
    expect(uris).toEqual(['https://docs.concordium.com/a2a-extensions/concordium-badge/v1', CCD_TAB_EXTENSION_URI]);
    for (const e of card.capabilities.extensions) expect(String(e.params.agentWallet)).toMatch(new RegExp(`${WALLET}$`));
  });
});

describe('signed cards (spec §2.12)', () => {
  it('pins a card signed by the bound session key when the plan says so, and an unsigned one otherwise', async () => {
    const h = await harness('seller', { signCard: true });
    await h.run();
    h.cards.hostAll(BASE);
    expect((await h.run()).state).toBe('complete');
    const plan = await h.saved();
    const sha = plan.cards.badged?.sha256 ?? '';
    const card = JSON.parse(new TextDecoder().decode(h.cards.stored.get(sha))) as Record<string, unknown>;
    expect(card['signatures']).toHaveLength(1);
    // What was pinned is the signed card, and CIS-8 (the fake chain) binds its key to the owner.
    const view = await h.chain.agentOf(BigInt(plan.tokenId ?? '0'));
    expect(view?.metadataHash).toBe(sha);
    const verdict = await verifyCardSignature(card, {
      owner: OWNER,
      ownerOfKey: async (key) => {
        const r = await h.chain.ownerOfKey(key);
        return r === null ? null : { status: r.status, owner: r.owner, externalKey: encodeExternalKeyId(key) };
      },
    });
    expect(verdict.status).toBe('valid');
    if (verdict.status === 'valid') expect(toHex(encodeExternalKeyId(verdict.signer.ref.keyId))).toBe(plan.sessionKey?.keyIdHex);

    const unsigned = await harness('seller');
    await unsigned.run();
    const p2 = await unsigned.saved();
    const c2 = JSON.parse(new TextDecoder().decode(unsigned.cards.stored.get(p2.cards.badged?.sha256 ?? ''))) as Record<string, unknown>;
    expect(c2['signatures']).toBeUndefined();
  });

  it("signs the operator's card with its attestor key", async () => {
    const h = await harness('operator', { name: 'Bureau', signCard: true, sessionKey: { name: 'attestor', role: 'attestor' } });
    await h.run();
    const plan = await h.saved();
    const card = JSON.parse(new TextDecoder().decode(h.cards.stored.get(plan.cards.badged?.sha256 ?? ''))) as { signatures: { protected: string }[] };
    const header = JSON.parse(Buffer.from(card.signatures[0]?.protected ?? '', 'base64url').toString('utf8')) as { kid: string };
    expect(header.kid.endsWith(plan.sessionKey?.keyIdHex ?? 'none')).toBe(true);
    expect(plan.steps.sessionKey.data.namespace).toBe('ccdtab:attestor-v1');
  });

  it('refuses a signature by another key than the one the plan bound', async () => {
    const h = await harness('seller', { signCard: true });
    const other = await generateKeyFile(path.join(h.dir, 'keyd'), 'other', 'seller');
    other.secret.destroy();
    const keys = h.keys;
    const r = await h.run({ keys: { ensure: (n, role, o) => keys.ensure(n, role, o), signCis8: (n, c) => keys.signCis8(n, c), signCard: (_n, card) => keys.signCard('other', card) } });
    expect(r).toMatchObject({ state: 'failed', step: 'badge', error: { code: 'card_invalid' } });
  });
});

describe('buyers and operators', () => {
  it('stops a buyer at the owner consent URL', async () => {
    const h = await harness('buyer', { name: 'Scout', sessionKey: { name: 'scout', role: 'buyer' } });
    h.cards.hostAll(BASE);
    let r = await h.run();
    if (r.state === 'pending_hosting') {
      h.cards.hostAll(BASE);
      r = await h.run();
    }
    expect(r.state).toBe('awaiting_owner');
    expect(r.step).toBe('role');
    const url = new URL(r.consentUrl ?? '');
    const plan = await h.saved();
    expect(url.origin + url.pathname).toBe(`https://opentab.example/line/${plan.tokenId}`);
    const proposal = JSON.parse(Buffer.from(url.hash.replace(/^#p=/, ''), 'base64url').toString('utf8')) as Record<string, unknown>;
    expect(proposal).toMatchObject({ v: 1, sessionKey: plan.sessionKey?.publicKey });
    expect(h.chain.sellers.size).toBe(0);
  });

  it('binds an existing attestor key for the operator and skips the role step', async () => {
    const h = await harness('operator', { name: 'Bureau', sessionKey: { name: 'attestor', role: 'attestor', mustExist: true } });
    const missing = await h.run();
    expect(missing).toMatchObject({ state: 'failed', step: 'sessionKey', error: { code: 'key_mismatch' } });

    const key = await generateKeyFile(path.join(h.dir, 'keyd'), 'attestor', 'attestor');
    const pub = toHex(key.secret.publicKey);
    key.secret.destroy();
    const wrong = createPlan(specFor('operator', { sessionKey: { name: 'attestor', role: 'attestor', mustExist: true, expectedPublicKey: '00'.repeat(32) } }), { bureau: BUREAU });
    const r1 = await h.onboarder({ store: new MemoryPlanStore() }).run(wrong);
    expect(r1).toMatchObject({ state: 'failed', error: { code: 'key_mismatch' } });

    await h.store.save(Onboarder.resetStep(await h.saved(), 'sessionKey'));
    h.cards.hostAll(BASE);
    let r = await h.run();
    if (r.state === 'pending_hosting') {
      h.cards.hostAll(BASE);
      r = await h.run();
    }
    expect(r.state).toBe('complete');
    const plan = await h.saved();
    expect(plan.steps.role.status).toBe('skipped');
    expect(plan.sessionKey?.publicKey).toBe(pub);
    expect(plan.steps.sessionKey.data.namespace).toBe('ccdtab:attestor-v1');
  });

  it('runs a probe plan with a placeholder URI and only the first three steps', async () => {
    const h = await harness('buyer', {
      register: { uri: 'https://ci.opentab.invalid/cards/probe.json', metadataHash: null },
      steps: ['register', 'setAgentWallet', 'sessionKey'],
      sessionKey: { name: 'probe', role: 'buyer' },
    });
    const r = await h.run();
    expect(r.state).toBe('complete');
    expect(steps(r.plan)).toEqual({ register: 'done', setAgentWallet: 'done', sessionKey: 'done', badge: 'skipped', role: 'skipped' });
    const agent = await h.chain.agentOf(BigInt(r.plan.tokenId ?? '0'));
    expect(agent).toMatchObject({ agentUri: 'https://ci.opentab.invalid/cards/probe.json', metadataHash: null, agentWallet: WALLET });
    expect(h.cards.stored.size).toBe(0);
  });
});

describe('an EVM buyer session key (spec §1.2)', () => {
  const NS = 'eip155:84532';
  const evmKey = { name: 'scout-evm', role: 'buyer', keyType: 'secp256k1', namespace: NS } as const;
  /** TEST ONLY: a fixed secp256k1 key that is not the one keyd generates. */
  const STRANGER = toHex(secp256k1PublicKey(new Uint8Array(32).fill(0x46)));
  /** TEST ONLY: a fixed ed25519 key. */
  const ED_PUB = ed25519PublicKey(new Uint8Array(32).fill(0x47));

  /** Runs a buyer to the owner's consent step, hosting the card when asked. */
  async function toConsent(h: Awaited<ReturnType<typeof harness>>, overrides: Parameters<typeof h.run>[0] = {}): Promise<RunResult> {
    h.cards.hostAll(BASE);
    let r = await h.run(overrides);
    if (r.state === 'pending_hosting') {
      h.cards.hostAll(BASE);
      r = await h.run(overrides);
    }
    return r;
  }

  /** The session keys port, recording what the session key signs and what the owner sends to CIS-8. */
  function recording(h: Awaited<ReturnType<typeof harness>>): { keys: SessionKeys; signed: Uint8Array[] } {
    const signed: Uint8Array[] = [];
    return {
      signed,
      keys: {
        ensure: (name, role, opts) => h.keys.ensure(name, role, opts),
        signCis8: async (name, canonical) => (signed.push(canonical), h.keys.signCis8(name, canonical)),
        signCard: (name, card) => h.keys.signCard(name, card),
      },
    };
  }

  it('binds the key with an ethereum-personal-sign proof and stops at a consent URL naming its namespace', async () => {
    const h = await harness('buyer', { name: 'Scout', sessionKey: evmKey });
    const { keys, signed } = recording(h);
    const r = await toConsent(h, { keys });
    expect(r).toMatchObject({ state: 'awaiting_owner', step: 'role' });
    const plan = await h.saved();
    const pk = fromHex(plan.sessionKey?.publicKey ?? '', 33);
    expect([2, 3]).toContain(pk[0]);
    const keyId = secp256k1KeyId(pk, NS);
    expect(plan.sessionKey?.keyIdHex).toBe(toHex(encodeExternalKeyId(keyId)));
    expect(plan.steps.sessionKey.data).toMatchObject({ namespace: NS, keyType: 'secp256k1-compressed', evmAddress: evmAddress(pk), publicKey: toHex(pk) });
    expect(await h.chain.ownerOfKey(keyId)).toEqual({ owner: OWNER, status: 'Active' });

    // keyd signed exactly one message: the CIS-8 canonical bytes for this key, owner and scheme.
    expect(signed).toHaveLength(1);
    const message = Cis8CanonicalMessageCodec.decode(signed[0] as Uint8Array);
    expect(message.proofScheme).toBe('ethereum-personal-sign');
    expect(message.externalKey).toEqual(keyId);
    // The owner sent registerExternalKey with the 65-byte proof.
    const sent = h.chain.sentParams('CIS-8.registerExternalKey').map((b) => decodeRegisterExternalKeyParams(b));
    expect(sent).toHaveLength(1);
    expect(sent[0]?.proof.scheme).toBe('ethereum-personal-sign');
    expect(sent[0]?.proof.signature).toHaveLength(65);
    expect(sent[0]?.externalKey).toEqual(keyId);

    const proposal = JSON.parse(Buffer.from(new URL(r.consentUrl ?? '').hash.replace(/^#p=/, ''), 'base64url').toString('utf8')) as Record<string, unknown>;
    expect(proposal).toMatchObject({ v: 1, sessionKey: toHex(pk), sessionKeyNamespace: NS });
    expect(parsePlan(JSON.parse(JSON.stringify(plan)))).toEqual(plan);
    expect(plan.spec.sessionKey).toEqual({ name: 'scout-evm', role: 'buyer', mustExist: false, expectedPublicKey: null, keyType: 'secp256k1', namespace: NS });
  });

  it('keeps an ed25519 buyer as it was: no key type or namespace in the plan, none in the link', async () => {
    const h = await harness('buyer', { name: 'Scout', sessionKey: { name: 'scout', role: 'buyer' } });
    const r = await toConsent(h);
    const plan = await h.saved();
    expect(plan.spec.sessionKey).toEqual({ name: 'scout', role: 'buyer', mustExist: false, expectedPublicKey: null });
    expect(plan.sessionKey?.publicKey).toHaveLength(64);
    expect(plan.steps.sessionKey.data.keyType).toBeUndefined();
    const proposal = JSON.parse(Buffer.from(new URL(r.consentUrl ?? '').hash.replace(/^#p=/, ''), 'base64url').toString('utf8')) as Record<string, unknown>;
    expect(Object.keys(proposal).sort()).toEqual(['lineLimit', 'maxCycleMs', 'perSellerMax', 'sessionKey', 'v', 'validUntil']);
  });

  it('reuses an EVM key keyd already holds, and skips a binding already on chain for the owner', async () => {
    const h = await harness('buyer', { name: 'Scout', sessionKey: { ...evmKey, mustExist: true } });
    const made = await generateKeyFile(path.join(h.dir, 'keyd'), 'scout-evm', 'buyer', { keyType: 'secp256k1', namespace: NS });
    const pub = toHex(made.secret.publicKey);
    made.secret.destroy();
    h.chain.keys.set(toHex(encodeExternalKeyId(secp256k1KeyId(fromHex(pub, 33), NS))), { owner: OWNER, status: 'Active' });
    const r = await toConsent(h);
    expect(r.state).toBe('awaiting_owner');
    const plan = await h.saved();
    expect(plan.sessionKey?.publicKey).toBe(pub);
    expect(plan.steps.sessionKey.notes).toContain('key already bound to the owner');
  });

  it('refuses an EVM key bound to someone else', async () => {
    const h = await harness('buyer', { name: 'Scout', sessionKey: evmKey });
    const info = await h.keys.ensure('scout-evm', 'buyer', { mustExist: false, keyType: 'secp256k1', namespace: NS });
    h.chain.keys.set(toHex(encodeExternalKeyId(info.keyId)), { owner: OTHER, status: 'Active' });
    const r = await h.run();
    expect(r).toMatchObject({ state: 'failed', step: 'sessionKey', error: { code: 'key_taken' } });
  });

  it('refuses a proof that does not recover the key, and sends nothing for it', async () => {
    const h = await harness('buyer', { name: 'Scout', sessionKey: evmKey });
    const keys: SessionKeys = {
      ensure: (name, role, opts) => h.keys.ensure(name, role, opts),
      // The other recovery id: r and s still verify against some key, but not against this one.
      signCis8: async (name, canonical) => {
        const sig = await h.keys.signCis8(name, canonical);
        sig[64] = sig[64] === 27 ? 28 : 27;
        return sig;
      },
      signCard: (name, card) => h.keys.signCard(name, card),
    };
    const r = await h.run({ keys });
    expect(r).toMatchObject({ state: 'failed', step: 'sessionKey', error: { code: 'key_mismatch' } });
    expect(r.error?.message).toContain('ethereum-personal-sign');
    expect(h.chain.txCount).toBe(2);
  });

  it('refuses a keys port that answers with a key of the wrong form', async () => {
    const h = await harness('buyer', { name: 'Scout', sessionKey: evmKey });
    const keys: SessionKeys = {
      ensure: async (name, role, opts) => {
        const k = await h.keys.ensure(name, role, opts);
        const off = fromHex(`02${'00'.repeat(32)}`, 33);
        return { ...k, publicKey: off, keyId: { ...k.keyId, publicKey: off } };
      },
      signCis8: (name, canonical) => h.keys.signCis8(name, canonical),
      signCard: (name, card) => h.keys.signCard(name, card),
    };
    const r = await h.run({ keys });
    expect(r).toMatchObject({ state: 'failed', step: 'sessionKey', error: { code: 'key_mismatch' } });
    expect(r.error?.message).toContain('not a usable EVM key');
  });

  it('refuses a key file of the other type, or one bound under another chain, by name', async () => {
    const h = await harness('buyer', { name: 'Scout', sessionKey: evmKey });
    const ed = await generateKeyFile(path.join(h.dir, 'keyd'), 'scout-evm', 'buyer');
    ed.secret.destroy();
    const r = await h.run();
    expect(r).toMatchObject({ state: 'failed', step: 'sessionKey', error: { code: 'key_mismatch' } });
    expect(r.error?.message).toContain('is an ed25519 key, not the EVM (secp256k1) key asked for');

    const g = await harness('buyer', { name: 'Scout', sessionKey: { ...evmKey, namespace: 'eip155:1' } });
    const other = await generateKeyFile(path.join(g.dir, 'keyd'), 'scout-evm', 'buyer', { keyType: 'secp256k1', namespace: NS });
    other.secret.destroy();
    const r2 = await g.run();
    expect(r2).toMatchObject({ state: 'failed', step: 'sessionKey', error: { code: 'key_mismatch' } });
    expect(r2.error?.message).toContain(`bound under ${NS}, not eip155:1`);

    const e = await harness('buyer', { name: 'Scout', sessionKey: { name: 'scout', role: 'buyer' } });
    const evmFile = await generateKeyFile(path.join(e.dir, 'keyd'), 'scout', 'buyer', { keyType: 'secp256k1', namespace: NS });
    evmFile.secret.destroy();
    const r3 = await e.run();
    expect(r3).toMatchObject({ state: 'failed', step: 'sessionKey', error: { code: 'key_mismatch' } });
    expect(r3.error?.message).toContain(`--key-type secp256k1 --namespace ${NS}`);
  });

  it('refuses another expected EVM key', async () => {
    const h = await harness('buyer', { name: 'Scout', sessionKey: { ...evmKey, expectedPublicKey: STRANGER } });
    const r = await h.run();
    expect(r).toMatchObject({ state: 'failed', step: 'sessionKey', error: { code: 'key_mismatch' } });
    expect(r.error?.message).toContain('not the expected public key');
  });

  it('refuses a saved plan whose EVM key was edited, and makes no link', async () => {
    const h = await harness('buyer', { name: 'Scout', sessionKey: evmKey });
    expect((await toConsent(h)).state).toBe('awaiting_owner');
    const plan = await h.saved();
    const bound = plan.sessionKey as NonNullable<Plan['sessionKey']>;
    for (const sessionKey of [
      { ...bound, publicKey: STRANGER },
      { publicKey: STRANGER, keyIdHex: toHex(encodeExternalKeyId({ ...secp256k1KeyId(fromHex(STRANGER, 33), NS), namespace: 'eip155:0' })) },
      // A valid ed25519 key, but under eip155: not a key form the consent page takes.
      { publicKey: toHex(ED_PUB), keyIdHex: toHex(encodeExternalKeyId(ed25519KeyId(ED_PUB, NS))) },
    ]) {
      await h.store.save({ ...plan, sessionKey });
      const again = await h.run();
      expect(again).toMatchObject({ state: 'failed', step: 'role', error: { code: 'key_mismatch' } });
      expect(again.error?.message).not.toContain('small order');
      expect(again.consentUrl).toBeUndefined();
    }
  });
});

describe('wallet != owner', () => {
  it('refuses a plan whose wallet is the owner', () => {
    expect(() => createPlan(specFor('seller', { agentWallet: OWNER }), { bureau: BUREAU })).toThrow(expect.objectContaining({ code: 'wallet_is_owner' }));
  });

  it('refuses a tampered plan file that sets wallet = owner', async () => {
    const h = await harness('seller');
    const tampered = JSON.parse(JSON.stringify(h.plan)) as Plan;
    tampered.spec.agentWallet = OWNER;
    expect(() => parsePlan(tampered)).toThrow(expect.objectContaining({ code: 'plan_invalid' }));
  });
});

describe('resuming after a failure mid-way', () => {
  it('follows the same transaction when finalization could not be read', async () => {
    const h = await harness('seller');
    h.chain.failWaits = 1;
    const r = await h.run();
    expect(r).toMatchObject({ state: 'failed', step: 'register' });
    const plan = await h.saved();
    expect(plan.steps.register.status).toBe('submitted');
    expect(plan.steps.register.txHash).toMatch(/^[0-9a-f]{64}$/);
    expect(plan.steps.register.error?.message).toMatch(/timed out/);
    const sends = h.chain.sends.length;

    const resumed = await h.run();
    expect(resumed.state).toBe('pending_hosting');
    expect(resumed.plan.steps.register.txHash).toBe(plan.steps.register.txHash);
    expect(resumed.plan.steps.register.attempts).toBe(1);
    expect(h.chain.agents.size).toBe(1);
    expect(h.chain.sends.length).toBe(sends + 3);
  });

  it('resends the recorded bytes when the transaction never reached the node', async () => {
    const h = await harness('seller');
    await h.run();
    h.cards.hostAll(BASE);
    h.chain.failNextSend = 'not-landed';
    const r = await h.run();
    expect(r).toMatchObject({ state: 'failed', step: 'role' });
    const plan = await h.saved();
    expect(plan.steps.role.status).toBe('submitted');
    expect(plan.steps.role.pending).not.toBeNull();
    expect(await h.chain.status(plan.steps.role.txHash ?? '')).toBe('absent');

    const resumed = await h.run();
    expect(resumed.state).toBe('complete');
    expect(resumed.plan.steps.role.txHash).toBe(plan.steps.role.txHash);
    expect(h.chain.sends.at(-1)).toBe(plan.steps.role.pending?.transactionHex);
    expect(h.chain.sellers.size).toBe(1);
  });

  it('builds a new transaction when the lost one has expired', async () => {
    const h = await harness('seller');
    h.chain.failNextSend = 'not-landed';
    await h.run();
    const lost = (await h.saved()).steps.register;
    h.clock.t += 3_600_000;
    const r = await h.run();
    expect(r.state).toBe('pending_hosting');
    expect(r.plan.steps.register.txHash).not.toBe(lost.txHash);
    expect(r.plan.steps.register.attempts).toBe(2);
    expect(r.plan.steps.register.notes.some((n) => n.includes('expired before it reached the node'))).toBe(true);
    expect(h.chain.agents.size).toBe(1);
  });

  it('picks up exactly where a crashed process stopped (recorded, not yet sent)', async () => {
    const h = await harness('seller');
    // The process dies on the save that follows recording the setAgentWallet transaction.
    class CrashingStore implements PlanStore {
      crashed = false;
      readonly inner: PlanStore;
      constructor(inner: PlanStore) {
        this.inner = inner;
      }
      load(): Promise<Plan | null> {
        return this.inner.load();
      }
      async save(plan: Plan): Promise<void> {
        // After the crash nothing is written any more.
        if (this.crashed) throw new Error('process killed');
        await this.inner.save(plan);
        if (plan.steps.setAgentWallet.status === 'submitted' && plan.steps.setAgentWallet.pending !== null) {
          this.crashed = true;
          throw new Error('process killed');
        }
      }
    }
    const crashing = new CrashingStore(h.store);
    await expect(h.onboarder({ store: crashing }).run(await h.saved())).rejects.toThrow('process killed');
    const persisted = await h.saved();
    expect(persisted.steps.setAgentWallet.status).toBe('submitted');
    expect(await h.chain.status(persisted.steps.setAgentWallet.txHash ?? '')).toBe('absent');
    const resumed = await h.run();
    expect(resumed.state).toBe('pending_hosting');
    expect(resumed.plan.steps.setAgentWallet.txHash).toBe(persisted.steps.setAgentWallet.txHash);
    expect((await h.chain.agentOf(BigInt(resumed.plan.tokenId ?? '0')))?.agentWallet).toBe(WALLET);
  });

  it('marks an on-chain rejection failed, retries it, then refuses after too many attempts', async () => {
    const h = await harness('seller');
    h.chain.rejectOnChain.set('CIS-8004.register', -7299);
    const r = await h.run({ maxAttempts: 2 });
    expect(r).toMatchObject({ state: 'failed', step: 'register', error: { code: 'tx_failed' } });
    expect((await h.saved()).steps.register.status).toBe('failed');
    expect((await h.run({ maxAttempts: 2 })).error?.code).toBe('tx_failed');
    expect((await h.run({ maxAttempts: 2 })).error?.code).toBe('too_many_attempts');
    expect(h.chain.txCount).toBe(2);
    h.chain.rejectOnChain.clear();
    await h.store.save(Onboarder.resetStep(await h.saved(), 'register'));
    expect((await h.run({ maxAttempts: 2 })).state).toBe('pending_hosting');
  });

  it('will not reset a step whose transaction is in flight', async () => {
    const h = await harness('seller');
    h.chain.failWaits = 1;
    await h.run();
    const plan = await h.saved();
    expect(() => Onboarder.resetStep(plan, 'register')).toThrow(expect.objectContaining({ code: 'step_blocked' }));
  });
});

describe('unsigned payload mode', () => {
  it('emits each owner transaction for a wallet page and resumes from the sent hash', async () => {
    const h = await harness('seller');
    h.cards.hostAll(BASE);
    const companion = h.ownerSigner;
    const sent = new Map<StepName, string>();
    let r = await h.run({ signer: null });
    let rounds = 0;
    while (r.state === 'awaiting_signature' || r.state === 'pending_hosting') {
      if (rounds++ > 10) throw new Error('no progress');
      if (r.state === 'pending_hosting') {
        h.cards.hostAll(BASE);
        r = await h.run({ signer: null });
        continue;
      }
      const p = r.payload;
      expect(p?.kind).toBe('UpdateContract');
      expect(p?.sender).toBe(OWNER);
      expect(p?.maxContractExecutionEnergy).toBe('1200');
      const signed = await companion.signUpdate(
        {
          sender: p?.sender ?? '',
          contract: { index: BigInt(p?.contract.index ?? 0), subindex: 0n },
          receiveName: p?.receiveName ?? '',
          parameter: fromHex(p?.parameterHex ?? ''),
          amount: 0n,
        },
        { energy: 1200n, nonce: await h.chain.nextNonce(OWNER), expiry: BigInt(START / 1000 + 600) },
      );
      await h.chain.send(signed.blockItemHex);
      sent.set(r.step ?? 'register', signed.txHash);
      r = await h.run({ signer: null }, { external: { step: r.step ?? 'register', txHash: signed.txHash } });
    }
    expect(r.state).toBe('complete');
    expect(h.chain.txCount).toBe(5);
    // Each step followed the transaction the page sent, and the plan keeps its hash: the change
    // was already on chain when the run resumed, but the pasted hash is what was checked.
    expect([...sent.keys()]).toEqual(['register', 'setAgentWallet', 'sessionKey', 'badge', 'role']);
    for (const [step, hash] of sent) expect(r.plan.steps[step].txHash, step).toBe(hash);
    expect(r.plan.steps.setAgentWallet.notes).not.toContain('agentWallet already set on chain');
  });

  it('refuses a pasted hash that is another step’s transaction, then resumes from the chain', async () => {
    const h = await harness('seller');
    const companion = h.ownerSigner;
    const send = async (p: NonNullable<RunResult['payload']>) => {
      const signed = await companion.signUpdate(
        { sender: p.sender, contract: { index: BigInt(p.contract.index), subindex: 0n }, receiveName: p.receiveName, parameter: fromHex(p.parameterHex), amount: 0n },
        { energy: 1200n, nonce: await h.chain.nextNonce(OWNER), expiry: BigInt(START / 1000 + 600) },
      );
      await h.chain.send(signed.blockItemHex);
      return signed.txHash;
    };
    let r = await h.run({ signer: null });
    const registerTx = await send(r.payload!);
    r = await h.run({ signer: null }, { external: { step: 'register', txHash: registerTx } });
    expect(r).toMatchObject({ state: 'awaiting_signature', step: 'setAgentWallet' });
    await send(r.payload!);
    // The register transaction pasted for setAgentWallet logged no AgentWalletSet.
    const wrong = await h.run({ signer: null }, { external: { step: 'setAgentWallet', txHash: registerTx } });
    expect(wrong).toMatchObject({ state: 'failed', step: 'setAgentWallet', error: { code: 'tx_unexpected' } });
    // Run again without a hash: the wallet is set on chain, so the step is done without a new transaction.
    const before = h.chain.txCount;
    r = await h.run({ signer: null });
    expect(r).toMatchObject({ state: 'awaiting_signature', step: 'sessionKey' });
    expect(r.plan.steps.setAgentWallet.notes).toContain('agentWallet already set on chain');
    // The pasted register hash is not shown as setAgentWallet's transaction.
    expect(r.plan.steps.setAgentWallet.txHash).toBeNull();
    expect(r.plan.steps.setAgentWallet.notes).toContain(`transaction ${registerTx} of a failed attempt is not the step's transaction`);
    expect(h.chain.txCount).toBe(before);
  });

  it('refuses an external hash sent by another account, or not on chain', async () => {
    const h = await harness('seller');
    const r = await h.run({ signer: null });
    expect(r.state).toBe('awaiting_signature');
    const stranger = await KeyFileOwnerSigner.fromFile(await walletExportFile(h.dir, 'other', OTHER, OWNER_SEED.map((b) => b ^ 1)));
    const p = r.payload;
    const signed = await stranger.signUpdate(
      { sender: OTHER, contract: { index: 12802n, subindex: 0n }, receiveName: p?.receiveName ?? '', parameter: fromHex(p?.parameterHex ?? ''), amount: 0n },
      { energy: 1200n, nonce: 1n, expiry: BigInt(START / 1000 + 600) },
    );
    await h.chain.send(signed.blockItemHex);
    const bad = await h.run({ signer: null }, { external: { step: 'register', txHash: signed.txHash } });
    expect(bad).toMatchObject({ state: 'failed', error: { code: 'tx_unexpected' } });

    const h2 = await harness('seller');
    await h2.run({ signer: null });
    const missing = await h2.run({ signer: null }, { external: { step: 'register', txHash: 'ab'.repeat(32) } });
    expect(missing).toMatchObject({ state: 'failed', error: { code: 'tx_failed' } });
  });

  it('asks the wallet to sign the 162-byte message and uses its signature', async () => {
    const h = await harness('seller');
    let r = await h.run({ walletProver: null });
    expect(r).toMatchObject({ state: 'awaiting_signature', step: 'setAgentWallet' });
    expect(r.walletMessageHex).toHaveLength(324);
    const message = fromHex(r.walletMessageHex ?? '');
    // Asked again without a signature: the same message.
    expect((await h.run({ walletProver: null })).walletMessageHex).toBe(r.walletMessageHex);

    const forged = toHex(ed25519Sign(message, OWNER_SEED));
    const bad = await h.run({ walletProver: null }, { external: { step: 'setAgentWallet', walletSignatureHex: forged } });
    expect(bad).toMatchObject({ state: 'failed', error: { code: 'dry_run_failed' } });
    expect(bad.error?.message).toMatch(/-7212/);

    await h.store.save(Onboarder.resetStep(await h.saved(), 'setAgentWallet'));
    r = await h.run({ walletProver: null });
    const sig = toHex(ed25519Sign(fromHex(r.walletMessageHex ?? ''), WALLET_SEED));
    const ok = await h.run({ walletProver: null }, { external: { step: 'setAgentWallet', walletSignatureHex: sig } });
    expect(ok.plan.steps.setAgentWallet.status).toBe('done');
  });

  it('refuses a malformed wallet signature', async () => {
    const h = await harness('seller');
    await h.run({ walletProver: null });
    const r = await h.run({ walletProver: null }, { external: { step: 'setAgentWallet', walletSignatureHex: 'zz' } });
    expect(r).toMatchObject({ state: 'failed', error: { code: 'invalid_input' } });
  });
});

describe('MCP cross-checks', () => {
  it('refuses to send when an MCP builder disagrees with the codec', async () => {
    const h = await harness('seller');
    h.mcp.mode = 'lying';
    const r = await h.run();
    expect(r).toMatchObject({ state: 'failed', step: 'register', error: { code: 'mcp_mismatch' } });
    expect(h.chain.txCount).toBe(0);
    expect(h.chain.dryRuns).toEqual([]);
  });

  it('refuses an MCP badge that names the owner as the wallet', async () => {
    const h = await harness('seller');
    h.mcp.badgeWallet = 'owner';
    const r = await h.run();
    expect(r).toMatchObject({ state: 'failed', step: 'badge', error: { code: 'mcp_mismatch' } });
    expect(r.error?.message).toMatch(/agentWallet/);
  });

  it('pins the local badge block when the MCP one agrees on every checked field but words it differently', async () => {
    const h = await harness('seller');
    h.mcp.badgeDescription = 'Another wording';
    await h.run();
    const plan = await h.saved();
    const card = JSON.parse(new TextDecoder().decode(h.cards.stored.get(plan.cards.badged?.sha256 ?? ''))) as { capabilities: { extensions: { description: string }[] } };
    expect(card.capabilities.extensions[0]?.description).toMatch(/^Verified by Concordium badge/);
    expect(plan.steps.badge.notes).toContain('build_agent_badge matches the local badge block on every checked field; its text differs, and the local block is used');
  });

  it('notes a down MCP and carries on with the codec and the local badge', async () => {
    const h = await harness('seller');
    h.mcp.mode = 'down';
    await h.run();
    h.cards.hostAll(BASE);
    const r = await h.run();
    expect(r.state).toBe('complete');
    const notes = Object.values(r.plan.steps).flatMap((s) => s.notes);
    expect(notes.some((n) => n.startsWith('build_register cross-check skipped: fetch failed'))).toBe(true);
    expect(notes.some((n) => n.startsWith('build_agent_badge skipped'))).toBe(true);
    expect(notes.some((n) => n.startsWith('hosted check-badge skipped'))).toBe(true);
  });

  it('runs without any MCP', async () => {
    const h = await harness('seller');
    await h.run({ mcp: null });
    h.cards.hostAll(BASE);
    const r = await h.run({ mcp: null });
    expect(r.state).toBe('complete');
    expect(r.plan.steps.register.notes).toContain('build_register cross-check skipped: no MCP');
    expect(r.plan.steps.badge.data.hostedBadgeValid).toBeUndefined();
  });
});

describe('refusals and idempotency', () => {
  it('reports a dry-run rejection with the bureau error name and sends nothing', async () => {
    const h = await harness('seller');
    h.cards.hostAll(BASE);
    await h.run();
    h.cards.hostAll(BASE);
    h.chain.rejectDryRun.set('tab_bureau.registerSeller', -7310);
    const sent = h.chain.txCount;
    const r = await h.run();
    expect(r).toMatchObject({ state: 'failed', step: 'role', error: { code: 'dry_run_failed' } });
    expect(r.error?.message).toMatch(/-7310 KeyNotBound/);
    expect(h.chain.txCount).toBe(sent);
  });

  it('refuses to bind a small-order session key, and signs and sends nothing for it', async () => {
    const h = await harness('seller');
    const identity = fromHex(`01${'00'.repeat(31)}`, 32);
    const cis8: Uint8Array[] = [];
    // A signer that reports the identity point and answers with R = identity, S = 0: under ZIP-215
    // (the contract's rules) that "signs" every message, so the binding would go through.
    const weak: SessionKeys = {
      ensure: async (name, role, opts) => {
        const k = await h.keys.ensure(name, role, opts);
        return { ...k, publicKey: identity, keyId: { ...k.keyId, publicKey: identity } };
      },
      signCis8: async (_name, canonical) => (cis8.push(canonical), Uint8Array.from([...identity, ...new Uint8Array(32)])),
      signCard: (name, card) => h.keys.signCard(name, card),
    };
    const r = await h.run({ keys: weak });
    expect(r).toMatchObject({ state: 'failed', step: 'sessionKey', error: { code: 'key_mismatch' } });
    expect(r.error?.message).toMatch(/small order/);
    expect(cis8).toEqual([]);
    // register and setAgentWallet only.
    expect(h.chain.txCount).toBe(2);
    expect(await h.chain.ownerOfKey(ed25519KeyId(identity))).toBeNull();
  });

  it('refuses a small-order session key written into a saved plan', async () => {
    const h = await harness('buyer', { name: 'Scout', sessionKey: { name: 'scout', role: 'buyer' } });
    h.cards.hostAll(BASE);
    let r = await h.run();
    if (r.state === 'pending_hosting') {
      h.cards.hostAll(BASE);
      r = await h.run();
    }
    expect(r.state).toBe('awaiting_owner');
    const plan = await h.saved();
    await h.store.save({ ...plan, sessionKey: { ...(plan.sessionKey as NonNullable<Plan['sessionKey']>), publicKey: `01${'00'.repeat(31)}` } });
    const again = await h.run();
    expect(again).toMatchObject({ state: 'failed', step: 'role', error: { code: 'key_mismatch' } });
    expect(again.consentUrl).toBeUndefined();
  });

  it('binds the CIS-8 proof and the wallet proof to the plan’s network, not to a builder default', async () => {
    const h = await harness('seller');
    const cis8: Uint8Array[] = [];
    const proofs: AgentWalletProofInput[] = [];
    const keys: SessionKeys = {
      ensure: (name, role, opts) => h.keys.ensure(name, role, opts),
      signCis8: async (name, canonical) => (cis8.push(canonical), h.keys.signCis8(name, canonical)),
      signCard: (name, card) => h.keys.signCard(name, card),
    };
    const walletProver = {
      address: h.walletProver.address,
      prove: async (input: AgentWalletProofInput) => (proofs.push(input), h.walletProver.prove(input)),
    };
    await h.run({ keys, walletProver });
    const plan = await h.saved();
    const signed = Cis8CanonicalMessageCodec.decode(cis8[0] as Uint8Array);
    expect(formatContractAddress(signed.contract)).toBe(plan.cis8);
    expect(toHex(signed.genesis)).toBe(plan.genesis);
    expect(proofs).toHaveLength(1);
    expect(formatContractAddress(proofs[0]?.contract as ContractAddress)).toBe(plan.cis8004);
    expect(toHex(proofs[0]?.genesis as Uint8Array)).toBe(plan.genesis);

    // Another CIS-8 instance in the plan: the canonical bytes name it (the fake chain knows only
    // the testnet one, so the transaction itself is refused; the bytes are what matters here).
    const other = await harness('seller');
    const seen: Uint8Array[] = [];
    const otherKeys: SessionKeys = {
      ensure: (name, role, opts) => other.keys.ensure(name, role, opts),
      signCis8: async (name, canonical) => (seen.push(canonical), other.keys.signCis8(name, canonical)),
      signCard: (name, card) => other.keys.signCard(name, card),
    };
    await other.store.save({ ...(await other.saved()), cis8: '<99,0>' });
    await other.run({ keys: otherKeys, mcp: null });
    expect(seen).toHaveLength(1);
    expect(formatContractAddress(Cis8CanonicalMessageCodec.decode(seen[0] as Uint8Array).contract)).toBe('<99,0>');
  });

  it('refuses a session key already bound to someone else', async () => {
    const h = await harness('seller');
    const info = await h.keys.ensure('meter', 'seller', { mustExist: false });
    h.chain.keys.set(toHex(encodeExternalKeyId(info.keyId)), { owner: OTHER, status: 'Active' });
    const r = await h.run();
    expect(r).toMatchObject({ state: 'failed', step: 'sessionKey', error: { code: 'key_taken' } });
  });

  it('skips what is already on chain: wallet, key binding and seller record', async () => {
    const h = await harness('seller');
    await h.run();
    h.cards.hostAll(BASE);
    await h.run();
    const done = await h.saved();
    // A fresh plan for the same agent and key: only the registration is new.
    const fresh = createPlan(specFor('seller'), { bureau: BUREAU });
    fresh.tokenId = done.tokenId;
    fresh.cards = done.cards;
    const store = new MemoryPlanStore(fresh);
    const before = h.chain.txCount;
    const r = await h.onboarder({ store }).run(fresh);
    expect(r.state).toBe('complete');
    expect(h.chain.txCount).toBe(before);
    expect(r.plan.steps.setAgentWallet.notes).toContain('agentWallet already set on chain');
    expect(r.plan.steps.sessionKey.notes).toContain('key already bound to the owner');
    expect(r.plan.steps.role.notes).toContain('seller already registered with this key, wallet and policy');
  });

  it('refuses key files for the wrong accounts', async () => {
    const h = await harness('seller');
    const stranger = await KeyFileOwnerSigner.fromFile(await walletExportFile(h.dir, 'x', OTHER, OWNER_SEED.map((b) => b ^ 2)));
    expect((await h.run({ signer: stranger })).error?.code).toBe('invalid_input');
    const h2 = await harness('seller');
    const { KeyFileWalletProver } = await import('../src/adapters/keyfile.js');
    const wrongWallet = await KeyFileWalletProver.fromFile(await walletExportFile(h2.dir, 'y', OTHER, WALLET_SEED));
    const r = await h2.run({ walletProver: wrongWallet });
    expect(r).toMatchObject({ state: 'failed', step: 'setAgentWallet', error: { code: 'invalid_input' } });
  });

  it('keeps the badge pending until the right bytes are served and the hosted check passes', async () => {
    const h = await harness('seller');
    await h.run();
    const plan = await h.saved();
    const url = plan.cards.badged?.url ?? '';
    h.cards.served.set(url, new TextEncoder().encode('{"tampered":true}'));
    let r = await h.run();
    expect(r.state).toBe('pending_hosting');
    expect(r.plan.steps.badge.data.hosting).toMatch(/served bytes hash/);
    h.cards.hostAll(BASE);
    h.mcp.hostedBadgeValid = false;
    r = await h.run();
    expect(r.state).toBe('pending_hosting');
    expect(r.plan.steps.badge.data.hosting).toMatch(/badge_valid false/);
    h.mcp.hostedBadgeValid = true;
    r = await h.run();
    expect(r.state).toBe('complete');
    expect(r.plan.steps.badge.data.hosting).toBeUndefined();
  });

  it('fails the badge when the local recomputation fails on chain', async () => {
    const h = await harness('seller');
    await h.run();
    h.cards.hostAll(BASE);
    const tokenId = BigInt((await h.saved()).tokenId ?? '0');
    const agent = h.chain.agents.get(tokenId);
    if (agent !== undefined) agent.wallet = OTHER;
    const r = await h.run();
    expect(r).toMatchObject({ state: 'failed', step: 'badge', error: { code: 'badge_invalid' } });
  });

  it('requires a testnet node', async () => {
    const h = await harness('seller');
    h.chain.testnet = false;
    await expect(h.run()).rejects.toThrow('not testnet');
  });
});

describe('reports', () => {
  it('checks the owner funding and summarizes the plan', async () => {
    const h = await harness('seller');
    expect(await checkFunding(h.chain, h.plan)).toMatchObject({ address: OWNER, ok: true, explorer: `https://ccdexplorer.io/testnet/account/${OWNER}` });
    h.chain.balances.set(OWNER, 1n);
    expect((await checkFunding(h.chain, h.plan)).ok).toBe(false);
    const lines = planSummary(h.plan);
    expect(lines[0]).toBe('agent Meter (seller)');
    expect(lines.join('\n')).toMatch(/seller policy: max tab 500000000 microCCD, min tier T0/);
    h.chain.balances.set(OWNER, 20_000_000_000n);
    await h.run();
    expect(planSummary(await h.saved()).join('\n')).toMatch(/badge\s+pending_hosting/);
  });
});
