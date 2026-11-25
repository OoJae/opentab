import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getKv, KV, setKv } from '../src/db/kv.js';
import type { Sql } from '../src/db/sql.js';
import { canonicalizeCis8Keys } from '../src/ingest/canonicalKeys.js';
import { insertEvent, refreshProjections } from '../src/ingest/insert.js';
import { silentLogger } from '../src/log.js';
import { O1 } from './helpers/builders.js';
import { newDb } from './helpers/db.js';

let sql: Sql;
let close: () => Promise<void>;
beforeEach(async () => ({ sql, close } = await newDb()));
afterEach(async () => close());

// Agent 7's key on testnet: logged uncompressed, stored and answered compressed by the live CIS-8.
const X = '187b4f9fd2c80c64890e89ad3e7131d4e06703bb03d74561742f80916257b539';
const UNCOMPRESSED = `04${X}862ded8b4cadbdd615fc03ce9894f29c7b7207daec24a182f0cfd62f0d8d13cb`;
const COMPRESSED = `03${X}`;

/** What an indexer before the canonical key identity stored for a registration logged uncompressed. */
async function storedByAnOlderIndexer(): Promise<void> {
  await sql.transaction(async (q) => {
    const row = await insertEvent(q, {
      source: 'cis8',
      blockHeight: 50_748_881n,
      blockHash: 'aa'.repeat(32),
      txHash: 'bb'.repeat(32),
      txIndex: 0,
      eventIndex: 0,
      atMs: 1_000,
      kind: 'ExternalKeyRegistered',
      data: { owner: O1, externalKeyType: 'secp256k1-uncompressed' },
      rawHex: 'e7',
      origin: 'backfill',
      key: { namespace: 'eip155:1', keyType: 'secp256k1-uncompressed', keyHex: UNCOMPRESSED },
    });
    await refreshProjections(q, row === null ? [] : [row]);
  });
  // The backfill compared the view's (compressed) key with the logged one and gave up on it.
  await sql.query("INSERT INTO backfill_cis8 (namespace, key_type, key_hex, outcome) VALUES ('eip155:1', 'secp256k1-compressed', $1, 'not_found')", [COMPRESSED]);
  await sql.query("INSERT INTO backfill_cis8 (namespace, key_type, key_hex, outcome) VALUES ('eip155:1', 'secp256k1-compressed', $1, 'registered')", [`02${'11'.repeat(32)}`]);
  await setKv(sql, KV.cis8Backfill, 'done');
}

describe('canonicalizeCis8Keys (a database written before the canonical key identity)', () => {
  it('re-keys uncompressed secp256k1 events and projections, and has the keys not located looked for again', async () => {
    await storedByAnOlderIndexer();
    expect(await canonicalizeCis8Keys(sql, silentLogger)).toEqual({ rekeyed: 1, retried: 1 });
    expect(await sql.query('SELECT key_type, key_hex FROM events')).toEqual([{ key_type: 'secp256k1-compressed', key_hex: COMPRESSED }]);
    expect(await sql.query('SELECT key_type, key_hex, owner, status FROM cis8_keys')).toEqual([
      { key_type: 'secp256k1-compressed', key_hex: COMPRESSED, owner: O1, status: 'Active' },
    ]);
    // The key not located is tried again; the one located stays done.
    expect(await sql.query('SELECT outcome FROM backfill_cis8')).toEqual([{ outcome: 'registered' }]);
    expect(await getKv(sql, KV.cis8Backfill)).toBeNull();
  });

  it('runs once', async () => {
    expect(await canonicalizeCis8Keys(sql, silentLogger)).toEqual({ rekeyed: 0, retried: 0 });
    await storedByAnOlderIndexer();
    expect(await canonicalizeCis8Keys(sql, silentLogger)).toEqual({ rekeyed: 0, retried: 0 });
    expect(await sql.query('SELECT key_type FROM cis8_keys')).toEqual([{ key_type: 'secp256k1-uncompressed' }]);
  });
});
