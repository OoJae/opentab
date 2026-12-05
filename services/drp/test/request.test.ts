import { DOMAIN_TAGS, ed25519PublicKey, sha256, utf8 } from '@opentab/codec';
import { describe, expect, it } from 'vitest';
import {
  authorizeDrpRequest,
  type AuthorizeInput,
  decodeDrpRequestV1,
  DRP_REQUEST_SIZE,
  DRP_REQUEST_TAG,
  DrpError,
  encodeDrpRequestV1,
  MemoryNonceStore,
  nonceExpiry,
  parseDrpAuthHeader,
} from '../src/index.js';
import { BUREAU, GENESIS, NOW, OTHER_SEED, SELLER_TOKEN, sellerKey, signedHeader } from './fixtures.js';

const body = utf8('{"format":"DRP-1/case"}');

function input(header: string | null, extra: Partial<AuthorizeInput> = {}): AuthorizeInput {
  return {
    header,
    body,
    genesis: GENESIS,
    bureau: BUREAU,
    now: NOW,
    nonces: new MemoryNonceStore({ now: () => NOW }),
    sellerKey: async (token) => (token === SELLER_TOKEN ? sellerKey : null),
    ...extra,
  };
}

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    if (e instanceof DrpError) return e.code;
    throw e;
  }
  return 'ok';
}

describe('DrpRequestV1', () => {
  it('round-trips its exact bytes', () => {
    const r = { genesis: GENESIS, bureau: BUREAU, sellerToken: SELLER_TOKEN, bodyHash: sha256(body), nonce: new Uint8Array(16).fill(7), issuedAt: 1_700_000_000_000n };
    const bytes = encodeDrpRequestV1(r);
    expect(bytes).toHaveLength(DRP_REQUEST_SIZE);
    expect(DRP_REQUEST_SIZE).toBe(126);
    expect(decodeDrpRequestV1(bytes)).toEqual(r);
    expect(() => decodeDrpRequestV1(bytes.subarray(0, DRP_REQUEST_SIZE - 1))).toThrow();
    const wrongTag = Uint8Array.from(bytes);
    wrongTag[0] = 0x41;
    expect(() => decodeDrpRequestV1(wrongTag)).toThrow();
  });

  it('has a domain tag that no other ccd-tab/v1 tag prefixes or extends', () => {
    // TabStatusRequestV1 (keyd) uses "CCD-TAB/v1/status".
    for (const tag of [...Object.values(DOMAIN_TAGS), 'CCD-TAB/v1/status']) {
      expect(DRP_REQUEST_TAG.startsWith(tag)).toBe(false);
      expect(tag.startsWith(DRP_REQUEST_TAG)).toBe(false);
    }
  });

  it('parses only well-formed headers', () => {
    const h = signedHeader(body);
    expect(parseDrpAuthHeader(h)).not.toBeNull();
    expect(parseDrpAuthHeader(` ${h} `)).not.toBeNull();
    for (const bad of [null, undefined, '', 'x.y', h.toUpperCase(), h.replace('.', ':'), `${h}00`, h.slice(2)]) {
      expect(parseDrpAuthHeader(bad)).toBeNull();
    }
  });
});

describe('authorizeDrpRequest', () => {
  it('returns the claimant token for a fresh request signed by its pinned key', async () => {
    expect(await authorizeDrpRequest(input(signedHeader(body)))).toBe(SELLER_TOKEN);
  });

  it('accepts a request within 60 s either way', async () => {
    expect(await authorizeDrpRequest(input(signedHeader(body, { issuedAt: NOW - 60_000 })))).toBe(SELLER_TOKEN);
    expect(await authorizeDrpRequest(input(signedHeader(body, { issuedAt: NOW + 60_000 })))).toBe(SELLER_TOKEN);
  });

  it('refuses an expired or future-dated request', async () => {
    expect(await code(authorizeDrpRequest(input(signedHeader(body, { issuedAt: NOW - 60_001 }))))).toBe('unauthorized');
    expect(await code(authorizeDrpRequest(input(signedHeader(body, { issuedAt: NOW + 60_001 }))))).toBe('unauthorized');
  });

  it('refuses a request signed by another key', async () => {
    expect(ed25519PublicKey(OTHER_SEED)).not.toEqual(sellerKey);
    expect(await code(authorizeDrpRequest(input(signedHeader(body, { seed: OTHER_SEED }))))).toBe('unauthorized');
  });

  it('refuses a request for an unknown seller, even when well signed', async () => {
    expect(await code(authorizeDrpRequest(input(signedHeader(body, { sellerToken: 77n }))))).toBe('unauthorized');
  });

  it('refuses a request bound to another body', async () => {
    expect(await code(authorizeDrpRequest(input(signedHeader(utf8('{"other":1}')))))).toBe('unauthorized');
  });

  it('refuses a request for another network or bureau', async () => {
    expect(await code(authorizeDrpRequest(input(signedHeader(body, { genesis: new Uint8Array(32) }))))).toBe('unauthorized');
    expect(await code(authorizeDrpRequest(input(signedHeader(body, { bureauIndex: 1n }))))).toBe('unauthorized');
  });

  it('refuses a missing or malformed header', async () => {
    expect(await code(authorizeDrpRequest(input(null)))).toBe('unauthorized');
    expect(await code(authorizeDrpRequest(input('00.11')))).toBe('unauthorized');
  });

  it('refuses a replayed request, and does not burn a nonce on a bad signature', async () => {
    const nonces = new MemoryNonceStore({ now: () => NOW });
    const nonce = new Uint8Array(16).fill(9);
    expect(await code(authorizeDrpRequest(input(signedHeader(body, { nonce, seed: OTHER_SEED }), { nonces })))).toBe('unauthorized');
    const h = signedHeader(body, { nonce });
    expect(await authorizeDrpRequest(input(h, { nonces }))).toBe(SELLER_TOKEN);
    expect(await code(authorizeDrpRequest(input(h, { nonces })))).toBe('replayed');
  });

  it('still refuses a replay at the last instant a request dated 60 s ahead is fresh', async () => {
    // Accepted at once (issued_at = now + 60 s), the request stays fresh until issued_at + 60 s,
    // which is 120 s after acceptance: the nonce must still be held at that instant.
    let now = NOW;
    const nonces = new MemoryNonceStore({ now: () => now });
    const h = signedHeader(body, { issuedAt: NOW + 60_000 });
    expect(await authorizeDrpRequest(input(h, { nonces, now }))).toBe(SELLER_TOKEN);
    now = NOW + 120_000;
    expect(await code(authorizeDrpRequest(input(h, { nonces, now })))).toBe('replayed');
    now = NOW + 120_001;
    expect(await code(authorizeDrpRequest(input(h, { nonces, now })))).toBe('unauthorized');
  });

  it('keeps a nonce at least 120 s after acceptance and until its request is no longer fresh', () => {
    expect(nonceExpiry(NOW, NOW)).toBe(NOW + 120_000);
    expect(nonceExpiry(NOW - 60_000, NOW)).toBe(NOW + 120_000);
    expect(nonceExpiry(NOW + 60_000, NOW)).toBe(NOW + 120_001);
  });

  it('checks the signature over the exact bytes, not a re-encoding', async () => {
    const h = signedHeader(body);
    const [req, sig] = h.split('.') as [string, string];
    // A nonce byte (offset 102): every other check still passes, only the signature fails.
    const at = 102 * 2;
    const flipped = `${req.slice(0, at)}${req.slice(at, at + 2) === '00' ? '01' : '00'}${req.slice(at + 2)}.${sig}`;
    expect(await code(authorizeDrpRequest(input(flipped)))).toBe('unauthorized');
  });
});

describe('MemoryNonceStore', () => {
  it('forgets nonces after they expire', () => {
    let now = 0;
    const s = new MemoryNonceStore({ now: () => now });
    expect(s.remember('a', 100)).toBe(true);
    expect(s.remember('a', 100)).toBe(false);
    now = 100;
    expect(s.remember('a', 200)).toBe(true);
  });

  it('fails closed when full', () => {
    const s = new MemoryNonceStore({ maxEntries: 2, now: () => 0 });
    s.remember('a', 10);
    s.remember('b', 10);
    expect(() => s.remember('c', 10)).toThrow(expect.objectContaining({ code: 'replay_store_full' }));
  });
});
