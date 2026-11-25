import { encodeBureauEvent, fromHex, toHex } from '@opentab/codec';
import { describe, expect, it } from 'vitest';
import { rawTxFromJson, rawTxToJson } from '../src/chain/types.js';
import { decodeTx, EventDecodeError } from '../src/ingest/decode.js';
import { cis8004Data, cis8Data, cis8Key } from '../src/ingest/eventData.js';
import { BUREAU, WATCHED } from './helpers/chain.js';
import { bureauTx, O2, settleParams, W_METER, W_SCOUT } from './helpers/builders.js';
import { RECORDED_BLOCKS, recordedBlock } from './helpers/fixtures.js';

describe('decoding recorded testnet blocks', () => {
  it('decodes token 1004 registration (Mint, Registered, AgentWalletSet) with per-contract indices', () => {
    const b = recordedBlock('CIS-8004 token 1004');
    const tx = b.txs[0];
    if (tx === undefined) throw new Error('no tx');
    const d = decodeTx(tx, WATCHED);
    expect(d.events.map((e) => [e.source, e.index, e.event.type])).toEqual([
      ['cis8004', 0, 'Mint'],
      ['cis8004', 1, 'Registered'],
      ['cis8004', 2, 'AgentWalletSet'],
    ]);
    expect(d.touches).toEqual(new Set(['cis8004']));
    expect(d.bureauCall).toBeNull();
    const reg = d.events[1];
    if (reg?.source !== 'cis8004') throw new Error('expected a CIS-8004 event');
    const data = cis8004Data(reg.event);
    expect(data.tokenId).toBe('1004');
    expect(data.owner).toBe('4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d');
    expect(data.agentUri).toBe('https://agenttrust.sabolabs.dev/.well-known/agent-card.json');
    expect(data.registeredAt).toBe('2026-11-04T23:40:17.188Z');
    const wallet = d.events[2];
    if (wallet?.source !== 'cis8004') throw new Error('expected a CIS-8004 event');
    expect(cis8004Data(wallet.event).wallet).toBe('4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d');
  });

  it('decodes a CIS-2 self-transfer that clears the reference and wallet, and a revocation', () => {
    const t = recordedBlock('CIS-8004 token 48: Transfer');
    const d = decodeTx(t.txs[0] as never, WATCHED);
    expect(d.events.map((e) => e.event.type)).toEqual(['Transfer', 'ExternalReferenceSet', 'AgentWalletSet']);
    const [transfer, ref, wallet] = d.events;
    if (transfer?.source !== 'cis8004' || ref?.source !== 'cis8004' || wallet?.source !== 'cis8004') throw new Error('expected CIS-8004 events');
    const td = cis8004Data(transfer.event);
    expect(td.tokenId).toBe('48');
    // A transfer to self: the live module clears the reference and the wallet on any transfer.
    expect(td.from).toBe(t.txs[0]?.sender);
    expect(td.to).toBe(t.txs[0]?.sender);
    const data = cis8004Data(ref.event);
    expect(data.field).toBe('externalReference');
    expect(data.externalContract).toBeNull();
    expect(cis8004Data(wallet.event).wallet).toBeNull();
    const r = recordedBlock('CIS-8004 token 48: Revoked');
    const rv = decodeTx(r.txs[0] as never, WATCHED).events[0];
    if (rv?.source !== 'cis8004') throw new Error('expected a CIS-8004 event');
    expect(rv.event.type).toBe('Revoked');
    expect(cis8004Data(rv.event).tokenId).toBe('48');
  });

  it('decodes CIS-8 registrations and revocations located through the CIS-8 view', () => {
    const active = recordedBlock('CIS-8 Active');
    const reg = decodeTx(active.txs[0] as never, WATCHED).events[0];
    if (reg?.source !== 'cis8') throw new Error('expected a CIS-8 event');
    expect(reg.event.type).toBe('ExternalKeyRegistered');
    const data = cis8Data(reg.event);
    expect(data.externalNamespace).toBe('solana:devnet');
    expect(data.proofScheme).toBe('solana-ed25519');
    const revoked = recordedBlock('CIS-8 Revoked');
    const rv = decodeTx(revoked.txs[0] as never, WATCHED).events[0];
    expect(rv?.event.type).toBe('ExternalKeyRevoked');
  });

  it('marks the tab_bureau init as touching the bureau, with no events', () => {
    const init = recordedBlock('tab_bureau init');
    const tx = init.txs[0];
    expect(tx?.kind).toBe('initContract');
    const d = decodeTx(tx as never, WATCHED);
    expect(d.touches).toEqual(new Set(['bureau']));
    expect(d.events).toEqual([]);
  });

  it('ignores contracts excluded at this height (the CIS-8004 cut-over)', () => {
    const b = recordedBlock('CIS-8004 token 1004');
    const d = decodeTx(b.txs[0] as never, WATCHED, (s) => s !== 'cis8004');
    expect(d.events).toEqual([]);
    expect(d.touches.size).toBe(0);
  });

  it('round-trips every recorded RawTx through its JSON form', () => {
    for (const b of RECORDED_BLOCKS) for (const tx of b.txs) expect(rawTxFromJson(rawTxToJson(tx))).toEqual(tx);
  });
});

describe('decodeTx on synthetic bureau transactions', () => {
  it('extracts the top-level call, forwarded transfers and events', () => {
    const tx = bureauTx({
      label: 'settle',
      sender: W_SCOUT,
      entrypoint: 'settleTab',
      parameter: settleParams(1n, 0, [{ lane: 0, seq: 3n, charged: 3_000_000n }]),
      amount: 3_000_000n,
      events: [{ type: 'TabSettled', tabId: 1n, cycle: 0, onTime: true, acked: true }],
      transfers: [{ to: W_METER, amount: 3_000_000n }],
    });
    const d = decodeTx(tx, WATCHED);
    expect(d.bureauCall?.entrypoint).toBe('settleTab');
    expect(d.bureauCall?.amount).toBe(3_000_000n);
    expect(d.bureauTransfers).toEqual([{ to: W_METER, amount: 3_000_000n }]);
    expect(d.events[0]?.event.type).toBe('TabSettled');
  });

  it('does not treat a contract-instigated update as the top-level call', () => {
    const tx = bureauTx({ label: 'inner', sender: O2, entrypoint: 'settleTab', events: [] });
    const t = tx.traces[0];
    if (t?.tag !== 'updated') throw new Error('expected updated');
    const inner = { ...tx, traces: [{ ...t, instigator: '<1,0>' }] };
    expect(decodeTx(inner, WATCHED).bureauCall).toBeNull();
  });

  it('counts events across interrupted and updated segments of one contract', () => {
    const e1 = toHex(encodeBureauEvent({ type: 'TabClosed', tabId: 1n }));
    const e2 = toHex(encodeBureauEvent({ type: 'TabClosed', tabId: 2n }));
    const base = bureauTx({ label: 'segments', sender: O2, entrypoint: 'closeLine', events: [] });
    const upd = base.traces[0];
    if (upd?.tag !== 'updated') throw new Error('expected updated');
    const tx = {
      ...base,
      traces: [
        { tag: 'interrupted' as const, contract: BUREAU, events: [e1] },
        { tag: 'resumed' as const, contract: BUREAU, success: true },
        { ...upd, events: [e2] },
      ],
    };
    const d = decodeTx(tx, WATCHED);
    expect(d.events.map((e) => [e.index, e.event.type === 'TabClosed' ? e.event.tabId : null])).toEqual([
      [0, 1n],
      [1, 2n],
    ]);
  });

  it('fails closed on an undecodable event', () => {
    const tx = bureauTx({ label: 'bad', sender: O2, entrypoint: 'openTab', events: [] });
    const t = tx.traces[0];
    if (t?.tag !== 'updated') throw new Error('expected updated');
    const bad = { ...tx, traces: [{ ...t, events: ['63'] }] };
    expect(() => decodeTx(bad, WATCHED)).toThrow(EventDecodeError);
  });

  it('records upgrades of watched contracts and rejected calls to them', () => {
    const tx = bureauTx({ label: 'up', sender: O2, entrypoint: 'upgrade', events: [] });
    const up = { ...tx, traces: [...tx.traces, { tag: 'upgraded' as const, contract: WATCHED.cis8004, from: 'aa'.repeat(32), to: 'bb'.repeat(32) }] };
    expect(decodeTx(up, WATCHED).upgrades).toEqual([{ source: 'cis8004', from: 'aa'.repeat(32), to: 'bb'.repeat(32) }]);
    const failed = { ...tx, kind: 'failed' as const, traces: [], rejected: { contract: BUREAU, receiveName: 'tab_bureau.openTab', code: -7316, reason: 'RejectedReceive' } };
    expect(decodeTx(failed, WATCHED).touches).toEqual(new Set(['bureau']));
  });

  it('rejects malformed RawTx JSON', () => {
    const good = rawTxToJson(bureauTx({ label: 'x', sender: O2, entrypoint: 'openTab' })) as Record<string, unknown>;
    expect(() => rawTxFromJson({ ...good, hash: 'XYZ' })).toThrow();
    expect(() => rawTxFromJson({ ...good, extra: 1 })).toThrow();
    expect(() => rawTxFromJson({ ...good, costMicroCcd: '-1' })).toThrow();
    expect(() => rawTxFromJson({ ...good, traces: [{ tag: 'mystery' }] })).toThrow();
  });
});

describe('cis8Key', () => {
  const owner = new Uint8Array(32);
  // Agent 7's key on testnet: logged uncompressed, stored and answered compressed by the live CIS-8.
  const X = '187b4f9fd2c80c64890e89ad3e7131d4e06703bb03d74561742f80916257b539';
  const Y_ODD = '862ded8b4cadbdd615fc03ce9894f29c7b7207daec24a182f0cfd62f0d8d13cb';

  it('names a secp256k1 key in the compressed form the registry stores it under', () => {
    const k = cis8Key({ type: 'ExternalKeyRevoked', owner, externalKey: { namespace: 'eip155:1', keyType: 'secp256k1-uncompressed', publicKey: fromHex(`04${X}${Y_ODD}`) } });
    expect(k && { ...k, publicKey: toHex(k.publicKey) }).toEqual({ namespace: 'eip155:1', keyType: 'secp256k1-compressed', publicKey: `03${X}` });
    const even = cis8Key({ type: 'ExternalKeyRevoked', owner, externalKey: { namespace: 'eip155:1', keyType: 'secp256k1-uncompressed', publicKey: fromHex(`04${X}${Y_ODD.slice(0, -2)}c8`) } });
    expect(even && toHex(even.publicKey)).toBe(`02${X}`);
  });

  it('leaves every other key as logged', () => {
    for (const externalKey of [
      { namespace: 'eip155:1', keyType: 'secp256k1-compressed', publicKey: fromHex(`03${X}`) },
      { namespace: 'ccdtab:session-v1', keyType: 'ed25519', publicKey: fromHex(X) },
      // Not a 65-byte 0x04 point: kept as it is.
      { namespace: 'eip155:1', keyType: 'secp256k1-uncompressed', publicKey: fromHex(`05${X}${Y_ODD}`) },
      { namespace: 'eip155:1', keyType: 'secp256k1-uncompressed', publicKey: fromHex(`04${X}`) },
    ]) {
      expect(cis8Key({ type: 'ExternalKeyRevoked', owner, externalKey })).toEqual(externalKey);
    }
    expect(cis8Key({ type: 'Upgraded', newModule: new Uint8Array(32), upgradedAt: 0n })).toBeNull();
  });
});
