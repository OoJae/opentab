import { decodeWith, ed25519KeyId, encodeCis8Event, fromHex, type Registration, TESTNET_CIS8, toHex } from '@opentab/codec';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Cis8Reader, cis8ViewResult } from '../src/bureau/reader.js';
import type { RawTx } from '../src/chain/types.js';
import { getKv, KV } from '../src/db/kv.js';
import type { Sql } from '../src/db/sql.js';
import { BlockLocator, Cis8Backfill } from '../src/ingest/cis8Backfill.js';
import { silentLogger } from '../src/log.js';
import { accountBytes, addr, bytes } from './helpers/builders.js';
import { FakeChain, txHash, WATCHED } from './helpers/chain.js';
import { newDb } from './helpers/db.js';
import { VIEWS } from './helpers/fixtures.js';

let sql: Sql;
let close: () => Promise<void>;
beforeEach(async () => ({ sql, close } = await newDb()));
afterEach(async () => close());

describe('BlockLocator', () => {
  /** Irregular block times: gaps of 1-7 s. */
  const chainWithTimes = (): { chain: FakeChain; times: Map<bigint, number> } => {
    const chain = new FakeChain();
    chain.tip = 100_000n;
    const times = new Map<bigint, number>();
    let t = 1_000_000;
    for (let h = 0n; h <= chain.tip; h++) {
      times.set(h, t);
      t += 1_000 + Number((h * 7919n) % 6n) * 1_000;
    }
    chain.timeOf = (h) => times.get(h) ?? 0;
    return { chain, times };
  };

  it('finds the exact height for a slot time, and null for a time no block has', async () => {
    const { chain, times } = chainWithTimes();
    const locator = new BlockLocator(chain);
    for (const h of [0n, 1n, 777n, 50_000n, 99_999n, 100_000n]) expect(await locator.byTime(times.get(h) as number, 0n, chain.tip)).toBe(h);
    expect(await locator.byTime((times.get(500n) as number) + 1, 0n, chain.tip)).toBeNull();
    expect(await locator.byTime(1, 0n, chain.tip)).toBeNull();
    expect(await locator.byTime(Number.MAX_SAFE_INTEGER, 0n, chain.tip)).toBeNull();
  });

  it('needs few reads thanks to interpolation and its cache', async () => {
    const { chain, times } = chainWithTimes();
    const locator = new BlockLocator(chain);
    await locator.byTime(times.get(42_424n) as number, 0n, chain.tip);
    const first = chain.calls.filter((c) => c.startsWith('blockAt')).length;
    expect(first).toBeLessThan(45);
    await locator.byTime(times.get(42_424n) as number, 0n, chain.tip);
    expect(chain.calls.filter((c) => c.startsWith('blockAt')).length).toBe(first);
  });
});

function cis8Tx(label: string, sender: string, events: Parameters<typeof encodeCis8Event>[0][], index = 0): RawTx {
  return {
    hash: txHash(label),
    index,
    kind: 'update',
    sender,
    sponsor: null,
    costMicroCcd: 1n,
    sponsorCostMicroCcd: 0n,
    traces: [
      {
        tag: 'updated',
        contract: TESTNET_CIS8,
        receiveName: 'CIS-8.registerExternalKey',
        amount: 0n,
        parameter: '',
        instigator: sender,
        events: events.map((e) => toHex(encodeCis8Event(e))),
      },
    ],
    transfer: null,
    data: null,
    init: null,
    rejected: null,
  };
}

describe('Cis8Backfill', () => {
  const owner = addr('cis8 owner');
  const other = addr('cis8 other');
  const keyA = ed25519KeyId(bytes('key A'));
  const keyB = { namespace: 'eip155:1', keyType: 'secp256k1-compressed', publicKey: bytes('key B', 33) };
  const keyC = ed25519KeyId(bytes('key C'));
  const START = 1_000n;
  const FOLLOW = 2_000n;

  function setup(): FakeChain {
    const chain = new FakeChain();
    chain.tip = 3_000n;
    const reg = (key: typeof keyA, status: 'Active' | 'Revoked', at: bigint, who = owner): Registration => ({
      owner: accountBytes(who),
      externalKey: key,
      proofScheme: 'solana-ed25519',
      metadata: [{ key: 'origin', value: 'test' }],
      status,
      lastUpdated: BigInt(chain.timeOf(at)),
    });
    // keyA: registered at 1100 and never changed (last_updated finds its registration block).
    chain.addBlock(1_100n, [cis8Tx('regA', owner, [{ type: 'ExternalKeyRegistered', owner: accountBytes(owner), externalKey: keyA, proofScheme: 'solana-ed25519', metadata: [] }])]);
    chain.cis8.push({ from: 1_100n, reg: reg(keyA, 'Active', 1_100n) });
    // keyB: registered at 1200, revoked at 1500 (last_updated points at the revocation).
    chain.addBlock(1_200n, [cis8Tx('regB', other, [{ type: 'ExternalKeyRegistered', owner: accountBytes(other), externalKey: keyB, proofScheme: 'x', metadata: [] }])]);
    chain.addBlock(1_500n, [cis8Tx('revB', other, [{ type: 'ExternalKeyRevoked', owner: accountBytes(other), externalKey: keyB }])]);
    chain.cis8.push({ from: 1_200n, reg: reg(keyB, 'Revoked', 1_500n, other) });
    // keyC: its last_updated matches no block (cannot be located).
    chain.cis8.push({ from: 1_300n, reg: { ...reg(keyC, 'Active', 1_300n), lastUpdated: BigInt(chain.timeOf(1_300n) + 1) } });
    return chain;
  }

  const backfill = (chain: FakeChain): Cis8Backfill =>
    new Cis8Backfill({ sql, chain, cis8: new Cis8Reader(chain, TESTNET_CIS8), watched: WATCHED, log: silentLogger, cis8Start: START, followStart: FOLLOW }, { concurrency: 2 });

  it('locates registrations by time, falls back to an ownerOfKey search, and enumerates keys', async () => {
    const chain = setup();
    const b = backfill(chain);
    await b.run();
    expect(b.status()).toBe('done (1 not located)');
    expect(await getKv(sql, KV.cis8Backfill)).toBe('done');
    const keys = await sql.query<{ namespace: string; owner: string; status: string; tx_hash: string; registered_at_ms: string; revoked_at_ms: string | null }>(
      'SELECT namespace, owner, status, tx_hash, registered_at_ms::text AS registered_at_ms, revoked_at_ms::text AS revoked_at_ms FROM cis8_keys ORDER BY namespace',
    );
    expect(keys).toEqual([
      { namespace: 'ccdtab:session-v1', owner, status: 'Active', tx_hash: txHash('regA'), registered_at_ms: String(chain.timeOf(1_100n)), revoked_at_ms: null },
      { namespace: 'eip155:1', owner: other, status: 'Revoked', tx_hash: txHash('regB'), registered_at_ms: String(chain.timeOf(1_200n)), revoked_at_ms: String(chain.timeOf(1_500n)) },
    ]);
    const outcomes = await sql.query<{ outcome: string }>('SELECT outcome FROM backfill_cis8 ORDER BY namespace, key_type');
    expect(outcomes.map((o) => o.outcome).sort()).toEqual(['not_found', 'registered', 'registered']);
    expect(await sql.query("SELECT 1 FROM events WHERE origin <> 'backfill'")).toEqual([]);
  });

  // The live CIS-8 stores a secp256k1 key in compressed form: a key registered uncompressed (logged
  // as such), or migrated from an earlier module at 46,650,578 (no event), is listed and answered
  // compressed. The pair is agent 7's key on testnet (packages/registry/test/cis8.test.ts).
  it('locates a key the view lists compressed from a registration event that logged it uncompressed', async () => {
    const chain = setup();
    const uncompressed = {
      namespace: 'eip155:1',
      keyType: 'secp256k1-uncompressed',
      publicKey: fromHex('04187b4f9fd2c80c64890e89ad3e7131d4e06703bb03d74561742f80916257b539862ded8b4cadbdd615fc03ce9894f29c7b7207daec24a182f0cfd62f0d8d13cb'),
    };
    const compressed = { namespace: 'eip155:1', keyType: 'secp256k1-compressed', publicKey: fromHex('03187b4f9fd2c80c64890e89ad3e7131d4e06703bb03d74561742f80916257b539') };
    chain.addBlock(1_600n, [cis8Tx('regD', owner, [{ type: 'ExternalKeyRegistered', owner: accountBytes(owner), externalKey: uncompressed, proofScheme: 'ethereum-personal-sign', metadata: [] }])]);
    chain.cis8.push({
      from: 1_600n,
      reg: { owner: accountBytes(owner), externalKey: compressed, proofScheme: 'ethereum-personal-sign', metadata: [], status: 'Active', lastUpdated: BigInt(chain.timeOf(1_600n)) },
    });
    const b = backfill(chain);
    await b.run();
    expect(b.status()).toBe('done (1 not located)');
    const keys = await sql.query<{ key_type: string; key_hex: string; tx_hash: string }>("SELECT key_type, key_hex, tx_hash FROM cis8_keys WHERE tx_hash = $1", [txHash('regD')]);
    expect(keys).toEqual([{ key_type: 'secp256k1-compressed', key_hex: toHex(compressed.publicKey), tx_hash: txHash('regD') }]);
    // The event keeps the key as it was logged.
    const ev = await sql.query<{ data: { externalKeyType: string } }>("SELECT data FROM events WHERE tx_hash = $1", [txHash('regD')]);
    expect(JSON.stringify(ev[0]?.data)).toContain('secp256k1-uncompressed');
  });

  it('is idempotent and resumable', async () => {
    const chain = setup();
    await backfill(chain).run();
    const before = await sql.query('SELECT id, kind FROM events ORDER BY id');
    await sql.query("DELETE FROM kv WHERE key = $1", [KV.cis8Backfill]);
    await sql.query("DELETE FROM backfill_cis8 WHERE namespace = 'eip155:1'");
    const calls = chain.calls.length;
    const again = backfill(chain);
    await again.run();
    expect(await sql.query('SELECT id, kind FROM events ORDER BY id')).toEqual(before);
    // Only keyB was located again.
    expect(chain.calls.slice(calls).filter((c) => c === 'invoke:CIS-8.ownerOfKey').length).toBeGreaterThan(0);
    expect(again.status()).toBe('done (1 not located)');
    await backfill(chain).run();
    expect(chain.calls.slice(calls).filter((c) => c === 'invoke:CIS-8.view').length).toBe(1);
  });

  it('stops early when aborted and reports failures', async () => {
    const chain = setup();
    const abort = new AbortController();
    abort.abort();
    const b = backfill(chain);
    await b.run(abort.signal);
    expect(b.status()).toBe('pending');
    chain.fail('invoke:CIS-8.view', 1, () => new Error('node down'));
    const failing = backfill(chain);
    await expect(failing.run()).rejects.toThrow('node down');
    expect(failing.status()).toBe('failed: node down');
  });
});

describe('the CIS-8 view decoder', () => {
  it('decodes the recorded live view layout (registrations, genesis, admin)', () => {
    const v = decodeWith(cis8ViewResult, fromHex(VIEWS.cis8ViewFirstThree), 'view');
    expect(v.registrations).toHaveLength(3);
    expect(v.registrations[0]?.externalKey.namespace).toBe('near');
    expect(VIEWS.cis8ViewCount).toBeGreaterThan(300);
  });
});
