/**
 * LimitV1 (spec §2.9): the seller's grant for `raiseLimit`. keyd signs it for seller keys only, for
 * this network and bureau, within its operator cap, with an expiry no more than 15 minutes away,
 * and only for a tab whose seller keys (tab directory) include the signing key. The first case
 * reproduces the golden vector's signature (spec/vectors/LimitV1.json, TEST-ONLY seed).
 */
import { readFileSync } from 'node:fs';
import { ed25519PublicKey, encodeRaiseLimitParams, fromHex, type LimitV1, LimitV1Codec, sha256, toHex } from '@opentab/codec';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MemoryAuditLog } from '../src/audit/log.js';
import type { KeydError } from '../src/errors.js';
import { LocalKeyring, type LocalSigners } from '../src/local.js';
import type { TabDirectory, TabLookupOptions, TabTerms } from '../src/policy/tabs.js';
import { KeydClient } from '../src/rpc/client.js';
import { KeydServer } from '../src/rpc/server.js';
import { MAX_LIMIT_TTL_MS } from '../src/validate.js';
import { BUREAU, Clock, GENESIS, OTHER_BUREAU, OTHER_SELLER_SEED, SELLER_PUB, SELLER_SEED, signersAt, T0, tabTerms, tempDir, testBytes32 } from './helpers.js';

interface VectorCase {
  readonly name: string;
  readonly fields: { genesis: string; bureau: { index: string; subindex: string }; tab_id: string; new_limit: string; nonce: string; expiry: string };
  readonly bytes: string;
  readonly signer_seed: string;
  readonly public_key: string;
  readonly signature: string;
}
const VECTORS = JSON.parse(readFileSync(new URL('../../../spec/vectors/LimitV1.json', import.meta.url), 'utf8')) as VectorCase[];

const TAB = 7n;
const LIMIT: LimitV1 = { genesis: GENESIS, bureau: BUREAU, tabId: TAB, newLimit: 2_000_000n, nonce: 1n, expiry: BigInt(T0) + 300_000n };

let s: LocalSigners;
let clock: Clock;
beforeEach(async () => {
  clock = new Clock();
  s = await signersAt(clock);
  s.tabs.set(tabTerms(TAB));
});
afterEach(async () => {
  await s.keyring.close();
});

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    return (e as KeydError).code;
  }
  return 'ok';
}

describe('LimitV1 golden vector', () => {
  it('keyd signs exactly the vector bytes and reproduces its signature', async () => {
    const v = VECTORS[0]!;
    const limit: LimitV1 = {
      genesis: fromHex(v.fields.genesis, 32),
      bureau: { index: BigInt(v.fields.bureau.index), subindex: BigInt(v.fields.bureau.subindex) },
      tabId: BigInt(v.fields.tab_id),
      newLimit: BigInt(v.fields.new_limit),
      nonce: BigInt(v.fields.nonce),
      expiry: BigInt(v.fields.expiry),
    };
    expect(toHex(LimitV1Codec.encode(limit))).toBe(v.bytes);
    const at = new Clock();
    at.now = Number(limit.expiry) - 600_000;
    const signers = await signersAt(at, { sellerSeed: fromHex(v.signer_seed, 32), bureau: limit.bureau });
    try {
      signers.tabs.set(tabTerms(limit.tabId, { sellerKeys: [fromHex(v.public_key, 32)], openedAt: BigInt(at.now) - 10_000n }));
      const sig = await signers.seller.signLimit(limit);
      expect(toHex(sig)).toBe(v.signature);
    } finally {
      await signers.keyring.close();
    }
  });
});

describe('signLimit', () => {
  it('signs for the seller key of the tab; the signature verifies and fits RaiseLimitParams', async () => {
    const sig = await s.seller.signLimit(LIMIT);
    expect(LimitV1Codec.verify(LIMIT, sig, SELLER_PUB)).toBe(true);
    // 8 (tab_id) + LimitV1 body (96 - 16 tag bytes) + 64 (signature).
    expect(encodeRaiseLimitParams({ tabId: TAB, limit: LIMIT, sellerSig: sig }).length).toBe(8 + 80 + 64);
  });

  it('refuses every role but seller', async () => {
    for (const key of ['buyer', 'attestor', 'ci-attestor']) {
      expect(await code(s.keyring.core.signLimit(key, LIMIT))).toBe('role_forbidden');
    }
  });

  it('refuses another network or bureau, a zero limit, an expired grant and one that lives too long', async () => {
    expect(await code(s.seller.signLimit({ ...LIMIT, genesis: testBytes32('mainnet') }))).toBe('wrong_network');
    expect(await code(s.seller.signLimit({ ...LIMIT, bureau: OTHER_BUREAU }))).toBe('wrong_bureau');
    expect(await code(s.seller.signLimit({ ...LIMIT, newLimit: 0n }))).toBe('invalid_message');
    expect(await code(s.seller.signLimit({ ...LIMIT, expiry: BigInt(T0) }))).toBe('expired');
    expect(await code(s.seller.signLimit({ ...LIMIT, expiry: BigInt(T0) + BigInt(MAX_LIMIT_TTL_MS) + 1n }))).toBe('invalid_message');
    expect(await code(s.seller.signLimit({ ...LIMIT, expiry: BigInt(T0) + BigInt(MAX_LIMIT_TTL_MS) }))).toBe('ok');
  });

  it("refuses a limit over keyd's operator cap", async () => {
    const capped = await signersAt(clock, { maxTabLimit: 1_500_000n });
    try {
      capped.tabs.set(tabTerms(TAB));
      expect(await code(capped.seller.signLimit(LIMIT))).toBe('over_limit_cap');
      expect(await code(capped.seller.signLimit({ ...LIMIT, newLimit: 1_500_000n }))).toBe('ok');
    } finally {
      await capped.keyring.close();
    }
  });

  it('refuses a tab the directory does not know, and a tab sold under another key', async () => {
    expect(await code(s.seller.signLimit({ ...LIMIT, tabId: 99n }))).toBe('tab_unknown');
    s.tabs.set(tabTerms(8n, { sellerKeys: [ed25519PublicKey(OTHER_SELLER_SEED)] }));
    expect(await code(s.seller.signLimit({ ...LIMIT, tabId: 8n }))).toBe('not_tab_seller');
  });

  it('reads the tab fresh before refusing a key the cached terms do not list (a re-registered seller key)', async () => {
    const calls: { tabId: bigint; fresh: boolean }[] = [];
    const stale = tabTerms(TAB, { sellerKeys: [ed25519PublicKey(OTHER_SELLER_SEED)] });
    const current = tabTerms(TAB, { sellerKeys: [ed25519PublicKey(OTHER_SELLER_SEED), SELLER_PUB] });
    const tabs: TabDirectory = {
      async tabTerms(tabId: bigint, opts?: TabLookupOptions): Promise<TabTerms | null> {
        calls.push({ tabId, fresh: opts?.fresh === true });
        return opts?.fresh === true ? current : stale;
      },
    };
    const ring = await LocalKeyring.open({ keys: [{ name: 'seller', role: 'seller', seed: SELLER_SEED }], bureau: BUREAU, tabs, now: clock.fn });
    try {
      const sig = await ring.seller('seller').signLimit(LIMIT);
      expect(LimitV1Codec.verify(LIMIT, sig, SELLER_PUB)).toBe(true);
      expect(calls).toEqual([
        { tabId: TAB, fresh: false },
        { tabId: TAB, fresh: true },
      ]);
    } finally {
      await ring.close();
    }
  });

  it('writes an audit entry for each signature and each refusal, with the message hash and no key material', async () => {
    const audit = s.keyring.audit as MemoryAuditLog;
    const before = audit.entries().length;
    await s.seller.signLimit(LIMIT);
    await code(s.seller.signLimit({ ...LIMIT, tabId: 99n }));
    await code(s.keyring.core.signLimit('buyer', LIMIT));
    const added = audit.entries().slice(before);
    expect(added.map((e) => [e.method, e.keyName, e.outcome, e.error ?? null])).toEqual([
      ['signLimit', 'seller', 'signed', null],
      ['signLimit', 'seller', 'refused', 'tab_unknown'],
      ['signLimit', 'buyer', 'refused', 'role_forbidden'],
    ]);
    expect(added[0]!.messageHash).toBe(toHex(sha256(LimitV1Codec.encode(LIMIT))));
    expect(JSON.stringify(added)).not.toContain(toHex(SELLER_PUB));
  });

  it('is signed over the daemon socket too: the client checks the signature, and roles and policy hold there', async () => {
    const socketPath = `${await tempDir()}/run/keyd.sock`;
    const server = await KeydServer.listen({ socketPath, backend: s.keyring.backend() });
    const client = new KeydClient({ socketPath });
    try {
      const sig = await client.seller('seller').signLimit(LIMIT);
      expect(LimitV1Codec.verify(LIMIT, sig, SELLER_PUB)).toBe(true);
      expect(await code(client.signLimit('buyer', LIMIT))).toBe('role_forbidden');
      expect(await code(client.signLimit('seller', { ...LIMIT, tabId: 99n }))).toBe('tab_unknown');
      expect(await code(client.signLimit('seller', { ...LIMIT, bureau: OTHER_BUREAU }))).toBe('wrong_bureau');
    } finally {
      client.close();
      await server.close();
    }
  });
});
