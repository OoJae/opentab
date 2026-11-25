import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  accountAddressFromBase58,
  CIS8_EVENT_TAGS,
  CIS8004_EVENT_TAGS,
  decodeCis8004Event,
  decodeCis8Event,
  encodeCis8004Event,
  encodeCis8Event,
  fromHex,
  toHex,
} from '../src/index.js';

interface Ev {
  transaction: string;
  event: string;
}

const live = JSON.parse(readFileSync(new URL('./fixtures/testnet-registry.json', import.meta.url), 'utf8')) as {
  registerExternalKey: { sender: string };
  setAgentWallet: { parameter: string };
  events: {
    cis8: Record<'ExternalKeyRegistered' | 'ExternalKeyRevoked', Ev>;
    cis8004: Record<'AgentWalletSet' | 'Transfer' | 'ExternalReferenceSetCleared' | 'AgentWalletSetCleared' | 'Revoked', Ev>;
  };
};
const { cis8, cis8004 } = live.events;

describe('live CIS-8 events', () => {
  it('ExternalKeyRegistered (231) carries owner, key, proof scheme and metadata', () => {
    const e = decodeCis8Event(fromHex(cis8.ExternalKeyRegistered.event));
    expect(e.type).toBe('ExternalKeyRegistered');
    if (e.type !== 'ExternalKeyRegistered') return;
    expect(e.owner).toEqual(accountAddressFromBase58(live.registerExternalKey.sender));
    expect(e.externalKey.namespace).toBe('concordium');
    expect(e.proofScheme).toBe('solana-ed25519');
    expect(e.metadata.length).toBe(2);
    expect(toHex(encodeCis8Event(e))).toBe(cis8.ExternalKeyRegistered.event);
  });

  it('ExternalKeyRevoked (232) is owner and key', () => {
    const e = decodeCis8Event(fromHex(cis8.ExternalKeyRevoked.event));
    expect(e.type).toBe('ExternalKeyRevoked');
    if (e.type !== 'ExternalKeyRevoked') return;
    expect(e.externalKey.keyType).toBe('secp256k1-compressed');
    expect(e.externalKey.publicKey.length).toBe(33);
    expect(toHex(encodeCis8Event(e))).toBe(cis8.ExternalKeyRevoked.event);
  });

  it('rejects unknown tags and trailing bytes', () => {
    for (const tag of [230, 236, 240, 255]) expect(() => decodeCis8Event(Uint8Array.of(tag))).toThrow(new RegExp(`tag ${tag}`));
    expect(() => decodeCis8Event(fromHex(`${cis8.ExternalKeyRevoked.event}00`))).toThrow(/trailing/);
    expect(CIS8_EVENT_TAGS.ExternalKeyRevoked).toBe(232);
  });
});

/** The four upgrades of <12801,0> before the bureau's init block (fixtures/testnet-cis8-upgraded.json). */
const upgradedVectors = JSON.parse(readFileSync(new URL('./fixtures/testnet-cis8-upgraded.json', import.meta.url), 'utf8')) as {
  upgrades: { height: string; tx: string; slotTimeMs: number; from: string; to: string; event: string }[];
};

describe('live CIS-8 Upgraded events (234)', () => {
  it('has the recorded vector of tx fe8958103e0b…6eb90b4d at block 46,650,578', () => {
    const v = upgradedVectors.upgrades.find((u) => u.height === '46650578');
    expect(v?.tx).toBe('fe8958103e0b4348217089de478c3479c0e9a7fdff3ac00e36b86b566eb90b4d');
    expect(upgradedVectors.upgrades.map((u) => u.height)).toEqual(['44622628', '46433205', '46650578', '48939093']);
  });

  it.each(upgradedVectors.upgrades)('Upgraded at $height names the module the node upgraded to and the block time', (v) => {
    const e = decodeCis8Event(fromHex(v.event));
    expect(e.type).toBe('Upgraded');
    if (e.type !== 'Upgraded') return;
    expect(toHex(e.newModule)).toBe(v.to);
    expect(e.upgradedAt).toBe(BigInt(v.slotTimeMs));
    expect(toHex(encodeCis8Event(e))).toBe(v.event);
    expect(CIS8_EVENT_TAGS.Upgraded).toBe(234);
  });

  it('rejects a truncated or over-long Upgraded event', () => {
    const v = upgradedVectors.upgrades[2]?.event as string;
    expect(() => decodeCis8Event(Uint8Array.of(234))).toThrow();
    expect(() => decodeCis8Event(fromHex(v.slice(0, -2)))).toThrow();
    expect(() => decodeCis8Event(fromHex(`${v}00`))).toThrow(/trailing/);
  });
});

describe('live CIS-8004 and CIS-2 events', () => {
  it('AgentWalletSet (245) after setAgentWallet carries the new wallet and updated_at', () => {
    const e = decodeCis8004Event(fromHex(cis8004.AgentWalletSet.event));
    expect(e.type).toBe('AgentWalletSet');
    if (e.type !== 'AgentWalletSet') return;
    expect(e.tokenId).toBe(1060n);
    // Same wallet as the setAgentWallet parameter (bytes 9..41).
    expect(e.newWallet).toEqual(fromHex(live.setAgentWallet.parameter).subarray(9, 41));
    expect(e.updatedAt).toBeGreaterThan(0n);
    expect(toHex(encodeCis8004Event(e))).toBe(cis8004.AgentWalletSet.event);
  });

  it('a CIS-2 transfer logs Transfer (255), then clears the reference (242) and the wallet (245)', () => {
    const t = decodeCis8004Event(fromHex(cis8004.Transfer.event));
    expect(t).toMatchObject({ type: 'Transfer', tokenId: 48n, amount: 1n });
    if (t.type !== 'Transfer') return;
    expect(t.from.kind).toBe('account');
    expect(t.to.kind).toBe('account');
    expect(toHex(encodeCis8004Event(t))).toBe(cis8004.Transfer.event);

    const ref = decodeCis8004Event(fromHex(cis8004.ExternalReferenceSetCleared.event));
    expect(ref).toMatchObject({ type: 'ExternalReferenceSet', tokenId: 48n, externalReference: null });
    const wallet = decodeCis8004Event(fromHex(cis8004.AgentWalletSetCleared.event));
    expect(wallet).toMatchObject({ type: 'AgentWalletSet', tokenId: 48n, newWallet: null });
    expect(toHex(encodeCis8004Event(wallet))).toBe(cis8004.AgentWalletSetCleared.event);
  });

  it('Revoked (244) carries the owner, the reason and revoked_at', () => {
    const e = decodeCis8004Event(fromHex(cis8004.Revoked.event));
    expect(e).toMatchObject({ type: 'Revoked', tokenId: 49n, reason: 'testnet cleanup' });
    if (e.type !== 'Revoked') return;
    expect(e.revokedAt).toBeGreaterThan(0n);
    expect(toHex(encodeCis8004Event(e))).toBe(cis8004.Revoked.event);
  });

  it('rejects unknown tags (including tab_bureau tags) and trailing bytes', () => {
    for (const tag of [1, 11, 246, 249, 250]) expect(() => decodeCis8004Event(Uint8Array.of(tag))).toThrow(/tag/);
    expect(() => decodeCis8004Event(fromHex(`${cis8004.Revoked.event}00`))).toThrow(/trailing/);
    expect(CIS8004_EVENT_TAGS.Transfer).toBe(255);
  });
});
