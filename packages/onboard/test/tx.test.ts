import { contractAddress, ed25519KeyId, encodeCloseLineParams, encodeRegisterSellerParams, fromHex, secp256k1PublicKey, toHex } from '@opentab/codec';
import { describe, expect, it } from 'vitest';
import { consentUrl } from '../src/consent.js';
import type { ContractUpdate } from '../src/ports.js';
import { submitUpdate, unsignedPayload } from '../src/tx.js';
import { BUREAU } from './fakes.js';
import { BASE, harness, OWNER } from './harness.js';

describe('consentUrl', () => {
  const NOW = Date.UTC(2026, 10, 19, 12);
  const proposalOf = (url: string): unknown => JSON.parse(Buffer.from(new URL(url).hash.replace(/^#p=/, ''), 'base64url').toString('utf8'));

  it("builds the web app's consent page URL with a LineProposalV1 in the fragment", () => {
    const url = consentUrl('https://opentab.example/', { tokenId: 41n, owner: OWNER, sessionKeyHex: 'ab'.repeat(32), bureau: contractAddress(13064n, 0n) }, NOW);
    expect(url.split('#')[0]).toBe('https://opentab.example/line/41');
    expect(new URL(url).hash).toMatch(/^#p=[A-Za-z0-9_-]+$/);
    expect(proposalOf(url)).toEqual({
      v: 1,
      sessionKey: 'ab'.repeat(32),
      lineLimit: '100000000',
      perSellerMax: '25000000',
      maxCycleMs: '86400000',
      validUntil: String(NOW + 30 * 86_400_000),
    });
  });

  it('carries proposed terms and refuses impossible ones', () => {
    const terms = { lineLimit: 50_000_000n, perSellerMax: 50_000_000n, maxCycleMs: 120_000n, validForMs: 86_400_000n };
    const url = consentUrl('https://opentab.example', { tokenId: 7n, owner: OWNER, sessionKeyHex: 'cd'.repeat(32), bureau: BUREAU, terms }, NOW);
    expect(proposalOf(url)).toMatchObject({ lineLimit: '50000000', perSellerMax: '50000000', maxCycleMs: '120000', validUntil: String(NOW + 86_400_000) });
    for (const bad of [{ perSellerMax: 200_000_000n }, { lineLimit: 0n }, { maxCycleMs: 1n << 64n }]) {
      expect(() => consentUrl('https://opentab.example', { tokenId: 7n, owner: OWNER, sessionKeyHex: 'cd'.repeat(32), bureau: BUREAU, terms: bad }, NOW)).toThrow(
        expect.objectContaining({ code: 'invalid_input' }),
      );
    }
  });

  it('refuses bad input', () => {
    expect(() => consentUrl('http://opentab.example', { tokenId: 1n, owner: OWNER, sessionKeyHex: 'ab'.repeat(32), bureau: BUREAU })).toThrow();
    expect(() => consentUrl('https://opentab.example', { tokenId: 1n, owner: 'x', sessionKeyHex: 'ab'.repeat(32), bureau: BUREAU })).toThrow();
    expect(() => consentUrl('https://opentab.example', { tokenId: 1n, owner: OWNER, sessionKeyHex: 'AB'.repeat(32), bureau: BUREAU })).toThrow();
  });

  describe('an EVM session key (spec §1.2)', () => {
    /** TEST ONLY: a fixed secp256k1 key. */
    const EVM = toHex(secp256k1PublicKey(new Uint8Array(32).fill(0x46)));
    const NS = 'eip155:84532';

    it('carries the 33-byte key and its eip155 namespace', () => {
      const url = consentUrl('https://opentab.example', { tokenId: 7n, owner: OWNER, sessionKeyHex: EVM, sessionKeyNamespace: NS, bureau: BUREAU }, NOW);
      expect(proposalOf(url)).toEqual({
        v: 1,
        sessionKey: EVM,
        sessionKeyNamespace: NS,
        lineLimit: '100000000',
        perSellerMax: '25000000',
        maxCycleMs: '86400000',
        validUntil: String(NOW + 30 * 86_400_000),
      });
    });

    it.each([
      ['no namespace', EVM, undefined, 'needs its eip155:<chain id> namespace'],
      ['eip155:0', EVM, 'eip155:0', 'no leading zero'],
      ['a chain id with a leading 0', EVM, 'eip155:084532', 'no leading zero'],
      ['the ed25519 namespace', EVM, 'ccdtab:session-v1', 'must be eip155:<chain id>'],
      ['33 bytes with a bad prefix', `04${EVM.slice(2)}`, NS, 'must start with 02 or 03'],
      ['33 bytes off the curve', `02${'00'.repeat(32)}`, NS, 'not a point on the secp256k1 curve'],
      ['an ed25519 key under eip155', 'ab'.repeat(32), NS, 'takes no namespace'],
      ['34 bytes', `${EVM}00`, NS, 'must be 32 bytes (ed25519) or 33 bytes (EVM)'],
    ])('refuses %s', (_n, sessionKeyHex, sessionKeyNamespace, words) => {
      expect(() =>
        consentUrl('https://opentab.example', { tokenId: 7n, owner: OWNER, sessionKeyHex, ...(sessionKeyNamespace === undefined ? {} : { sessionKeyNamespace }), bureau: BUREAU }, NOW),
      ).toThrow(expect.objectContaining({ code: 'invalid_input', message: expect.stringContaining(words) }));
    });
  });
});

describe('submitUpdate', () => {
  /** A registered seller, and a valid re-registration of it (an owner transaction the fake bureau accepts). */
  async function reRegistration(): Promise<{ h: Awaited<ReturnType<typeof harness>>; update: ContractUpdate }> {
    const h = await harness('seller');
    await h.run();
    h.cards.hostAll(BASE);
    await h.run();
    const plan = await h.saved();
    const tokenId = BigInt(plan.tokenId ?? '0');
    const seller = await h.chain.sellerOf(BUREAU, tokenId);
    if (seller === null) throw new Error('seller not registered');
    const parameter = encodeRegisterSellerParams({ sellerToken: tokenId, sessionKey: ed25519KeyId(fromHex(plan.sessionKey?.publicKey ?? '', 32)), policy: seller.policy });
    return { h, update: { sender: OWNER, contract: BUREAU, receiveName: 'tab_bureau.registerSeller', parameter, amount: 0n } };
  }

  it('returns the unsigned payload with the dry-run energy when there is no signer', async () => {
    const { h, update } = await reRegistration();
    const before = h.chain.txCount;
    const r = await submitUpdate(update, { chain: h.chain, signer: null });
    expect(r).toEqual({ kind: 'unsigned', payload: unsignedPayload(update, 1200n) });
    expect(r.kind === 'unsigned' && r.payload).toMatchObject({ contract: { index: '13064', subindex: '0' }, parameterHex: toHex(update.parameter), maxContractExecutionEnergy: '1200' });
    expect(h.chain.txCount).toBe(before);
  });

  it('signs, sends and follows the transaction with a key file', async () => {
    const { h, update } = await reRegistration();
    const before = h.chain.txCount;
    const r = await submitUpdate(update, { chain: h.chain, signer: h.ownerSigner, now: () => h.clock.t });
    expect(r.kind === 'sent' && r.outcome.ok).toBe(true);
    expect(h.chain.txCount).toBe(before + 1);
  });

  it('refuses a dry-run rejection, an on-chain rejection and a key file for another account', async () => {
    const { h, update } = await reRegistration();
    const closeLine = { ...update, receiveName: 'tab_bureau.closeLine', parameter: encodeCloseLineParams(1n) };
    await expect(submitUpdate(closeLine, { chain: h.chain, signer: null })).rejects.toThrow(expect.objectContaining({ code: 'dry_run_failed' }));
    h.chain.rejectOnChain.set('tab_bureau.registerSeller', -7318);
    await expect(submitUpdate(update, { chain: h.chain, signer: h.ownerSigner, now: () => h.clock.t })).rejects.toThrow(expect.objectContaining({ code: 'tx_failed' }));
    await expect(submitUpdate({ ...update, sender: h.plan.spec.agentWallet }, { chain: h.chain, signer: h.ownerSigner })).rejects.toThrow(
      expect.objectContaining({ code: 'invalid_input' }),
    );
  });
});
