/**
 * One-off repair of a database written before CIS-8 keys were identified in the form the registry
 * stores them under (`cis8Key` in src/ingest/eventData.ts: a `secp256k1-uncompressed` key is the
 * compressed key the live CIS-8 lists and answers). Such a database keys the events and the
 * `cis8_keys` row of a key registered uncompressed by the logged form, and its CIS-8 backfill marked
 * the view's compressed keys whose events logged another form as not located.
 *
 * In one transaction: re-keys those events, recomputes the projections of both forms, deletes the
 * backfill's "not located" outcomes so the backfill looks for those keys again, and clears its
 * `done` mark if it removed any. Recorded in `kv`, so it runs once.
 */
import { fromHex, toHex } from '@opentab/codec';
import { getKv, KV, setKv } from '../db/kv.js';
import type { Sql } from '../db/sql.js';
import type { Logger } from '../log.js';
import { canonicalCis8Key } from './eventData.js';
import { recomputeCis8Key } from './projections.js';

export async function canonicalizeCis8Keys(sql: Sql, log: Logger): Promise<{ rekeyed: number; retried: number }> {
  return sql.transaction(async (q) => {
    if ((await getKv(q, KV.cis8CanonicalKeys)) === 'done') return { rekeyed: 0, retried: 0 };
    const logged = await q.query<{ key_ns: string; key_type: string; key_hex: string }>(
      `SELECT DISTINCT key_ns, key_type, key_hex FROM events WHERE source = 'cis8' AND key_type = 'secp256k1-uncompressed'`,
    );
    let rekeyed = 0;
    for (const r of logged) {
      const c = canonicalCis8Key({ namespace: r.key_ns, keyType: r.key_type, publicKey: fromHex(r.key_hex) });
      if (c.keyType === r.key_type) continue;
      const next = { namespace: c.namespace, keyType: c.keyType, keyHex: toHex(c.publicKey) };
      await q.query(`UPDATE events SET key_type = $4, key_hex = $5 WHERE source = 'cis8' AND key_ns = $1 AND key_type = $2 AND key_hex = $3`, [
        r.key_ns,
        r.key_type,
        r.key_hex,
        next.keyType,
        next.keyHex,
      ]);
      await recomputeCis8Key(q, { namespace: r.key_ns, keyType: r.key_type, keyHex: r.key_hex });
      await recomputeCis8Key(q, next);
      rekeyed += 1;
    }
    const retried = (await q.query(`DELETE FROM backfill_cis8 WHERE outcome <> 'registered' RETURNING 1`)).length;
    if (retried > 0) await q.query('DELETE FROM kv WHERE key = $1', [KV.cis8Backfill]);
    await setKv(q, KV.cis8CanonicalKeys, 'done');
    if (rekeyed > 0 || retried > 0) log('info', 'cis8 keys re-keyed to the registry form', { rekeyed, retried });
    return { rekeyed, retried };
  });
}
