import { jcs, toHex } from '@opentab/codec';
import { describe, expect, it } from 'vitest';
import { anchorPack, anchorPayload, buildPack, type DrpPack, parseCase, verifyPack, withAnchor } from '../src/index.js';
import { B58, BUREAU, FakeChain, KEY_1, KEY_2, NOW, txHash, world } from './fixtures.js';

async function built(): Promise<{ pack: DrpPack; root: string }> {
  const { chain, caseFile } = world();
  const { pack, root } = await buildPack(parseCase(caseFile), { chain, key: KEY_1, bureau: BUREAU, now: () => NOW });
  return { pack, root };
}

const clone = (p: DrpPack): DrpPack => structuredClone(p);

describe('verifyPack', () => {
  it('accepts an untouched pack, as bytes, text or JSON', async () => {
    const { pack, root } = await built();
    for (const input of [jcs(pack), JSON.stringify(pack), pack]) {
      const r = await verifyPack(input, KEY_1, { expectedRoot: root });
      expect(r).toMatchObject({ ok: true, root, issues: [] });
    }
  });

  it.each<[string, (p: DrpPack) => void]>([
    ['an amount', (p) => void (p.defaults[0] && (p.defaults[0].unpaid = '1'))],
    ['an owner account', (p) => void (p.defaults[0] && (p.defaults[0].owner = B58.sellerWallet))],
    ['a credential id', (p) => void (p.subjects[0]?.credentials[0] && (p.subjects[0].credentials[0].credId = 'ab'.repeat(48)))],
    ['an AR share', (p) => void (p.subjects[0]?.credentials[0]?.arData[0] && (p.subjects[0].credentials[0].arData[0].encIdCredPubShare = 'cd'.repeat(96)))],
    ['the readiness verdict', (p) => void (p.readyForAuthority = !p.readyForAuthority)],
    ['a checklist status', (p) => void (p.legalBasis[3] && (p.legalBasis[3].status = 'not_met'))],
    ['the build time', (p) => void (p.builtAt = '2026-11-19T12:00:01.000Z')],
    ['the order of defaults', (p) => void p.defaults.reverse()],
    ['a removed default', (p) => void p.defaults.pop()],
    ['a report transaction', (p) => void (p.defaults[1]?.reports[0] && (p.defaults[1].reports[0].txHash = txHash('forged')))],
  ])('detects a changed %s', async (_name, tamper) => {
    const { pack, root } = await built();
    const forged = clone(pack);
    tamper(forged);
    const r = await verifyPack(forged, KEY_1, { expectedRoot: root });
    expect(r.ok).toBe(false);
    expect(r.issues.join(' ')).toMatch(/root/);
  });

  it('refuses an added field (strict schema)', async () => {
    const { pack } = await built();
    const r = await verifyPack({ ...pack, note: 'x' }, KEY_1);
    expect(r).toMatchObject({ ok: false, root: null });
  });

  it('refuses a recomputed root under another key', async () => {
    const { pack, root } = await built();
    const r = await verifyPack(pack, KEY_2);
    expect(r.ok).toBe(false);
    expect(r.root).not.toBe(root);
  });

  it('refuses a pack that does not have the expected root', async () => {
    const { pack } = await built();
    const r = await verifyPack(pack, KEY_1, { expectedRoot: '00'.repeat(32) });
    expect(r.ok).toBe(false);
    expect(r.issues).toContain('the pack does not have the expected root');
  });

  it('detects a forged leaf count or anchor payload', async () => {
    const { pack } = await built();
    const a = clone(pack);
    a.integrity.leafCount += 1;
    expect((await verifyPack(a, KEY_1)).issues.join(' ')).toMatch(/leaf count/);
    const b = clone(pack);
    b.integrity.anchor.payload = toHex(anchorPayload('11'.repeat(32)));
    expect((await verifyPack(b, KEY_1)).issues.join(' ')).toMatch(/anchor payload/);
  });

  it('refuses garbage without throwing', async () => {
    for (const input of ['not json', Uint8Array.of(0xff), 42, null, { format: 'DRP-1' }]) {
      const r = await verifyPack(input, KEY_1);
      expect(r).toMatchObject({ ok: false, root: null, pack: null });
    }
  });

  describe('with the anchor on chain', () => {
    const tx = txHash('anchor');

    it('accepts a finalized RegisterData of exactly the payload from the expected sender', async () => {
      const { pack, root } = await built();
      const chain = new FakeChain();
      chain.data.set(tx, { txHash: tx, sender: B58.sellerWallet, data: toHex(anchorPayload(root)) });
      const r = await verifyPack(withAnchor(pack, tx), KEY_1, { anchors: chain, anchorSender: B58.sellerWallet });
      expect(r).toMatchObject({ ok: true, issues: [] });
    });

    it('detects a missing, different or foreign anchor', async () => {
      const { pack, root } = await built();
      const chain = new FakeChain();
      expect((await verifyPack(pack, KEY_1, { anchors: chain })).issues).toContain('the pack records no anchor transaction');
      expect((await verifyPack(withAnchor(pack, tx), KEY_1, { anchors: chain })).issues.join(' ')).toMatch(/not a finalized RegisterData/);
      chain.data.set(tx, { txHash: tx, sender: B58.ownerA, data: toHex(anchorPayload('22'.repeat(32))) });
      const r = await verifyPack(withAnchor(pack, tx), KEY_1, { anchors: chain, anchorSender: B58.sellerWallet });
      expect(r.issues).toEqual(['the anchored data is not "OTDRP1" followed by this root', 'the anchor was sent by another account']);
      chain.data.set(tx, { txHash: tx, sender: B58.sellerWallet, data: toHex(anchorPayload(root)) });
      chain.failWith = new Error('down');
      expect((await verifyPack(withAnchor(pack, tx), KEY_1, { anchors: chain })).issues).toEqual(['the anchor transaction could not be read from the chain']);
    });
  });
});

describe('anchorPack', () => {
  it('sends exactly the payload and records the transaction outside the root', async () => {
    const { pack, root } = await built();
    const sent: Uint8Array[] = [];
    const anchored = await anchorPack(pack, { registerData: async (p) => (sent.push(p), { txHash: txHash('a') }) });
    expect(sent.map((p) => toHex(p))).toEqual([toHex(anchorPayload(root))]);
    expect(anchored.integrity.anchor.txHash).toBe(txHash('a'));
    expect((await verifyPack(anchored, KEY_1, { expectedRoot: root })).ok).toBe(true);
  });

  it('refuses a pack whose payload does not match its root, before sending', async () => {
    const { pack } = await built();
    const forged = clone(pack);
    forged.integrity.anchor.payload = toHex(anchorPayload('11'.repeat(32)));
    let sent = 0;
    await expect(anchorPack(forged, { registerData: async () => (sent++, { txHash: txHash('a') }) })).rejects.toThrow(/does not match/);
    expect(sent).toBe(0);
  });

  it('reports a failed or malformed anchor', async () => {
    const { pack } = await built();
    await expect(anchorPack(pack, { registerData: async () => Promise.reject(new Error('no funds')) })).rejects.toMatchObject({ code: 'anchor_failed' });
    await expect(anchorPack(pack, { registerData: async () => ({ txHash: 'xyz' }) })).rejects.toMatchObject({ code: 'anchor_failed' });
  });
});
