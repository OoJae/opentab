/**
 * DrpRequestV1: a claimant seller's signed request for a DRP-1 pack (services/drp, the Bureau's
 * `POST /v1/drp/packs`). keyd signs it for seller keys only, for this network and bureau, with
 * issued_at inside the 60 s window the DRP route accepts. The signatures are checked with
 * services/drp's own `authorizeDrpRequest`.
 */
import { ed25519Verify, sha256, toHex, utf8 } from '@opentab/codec';
import {
  authorizeDrpRequest,
  DRP_AUTH_HEADER as DRP_SERVICE_HEADER,
  DRP_REQUEST_SIZE as DRP_SERVICE_SIZE,
  DRP_REQUEST_TAG as DRP_SERVICE_TAG,
  encodeDrpRequestV1 as drpServiceEncode,
  MemoryNonceStore,
} from '@opentab/drp';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MemoryAuditLog } from '../src/audit/log.js';
import {
  DRP_AUTH_HEADER,
  DRP_REQUEST_SIZE,
  DRP_REQUEST_TAG,
  type DrpRequestV1,
  encodeDrpAuthHeader,
  encodeDrpRequestV1,
  newDrpRequest,
} from '../src/drpRequest.js';
import { KeydError } from '../src/errors.js';
import type { LocalSigners } from '../src/local.js';
import { KeydClient } from '../src/rpc/client.js';
import { KeydServer } from '../src/rpc/server.js';
import { BUREAU, Clock, GENESIS, OTHER_BUREAU, SELLER_PUB, signersAt, T0, tempDir, testBytes32 } from './helpers.js';

const SELLER_TOKEN = 55n;
/** A synthetic DRP-1 case body (TEST ONLY values). */
const BODY = utf8(JSON.stringify({ format: 'DRP-1/case', claimantSellerToken: '55', defaults: [{ tabId: '7', reportTx: 'ab'.repeat(32) }] }));
const REQ: DrpRequestV1 = {
  genesis: GENESIS,
  bureau: BUREAU,
  sellerToken: SELLER_TOKEN,
  bodyHash: sha256(BODY),
  nonce: testBytes32('drp nonce').subarray(0, 16),
  issuedAt: BigInt(T0),
};

let s: LocalSigners;
let clock: Clock;
beforeEach(async () => {
  clock = new Clock();
  s = await signersAt(clock);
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

/** services/drp's check of a claimant request, as the Bureau runs it. */
function drpCheck(header: string, body: Uint8Array = BODY, now = T0): Promise<bigint> {
  return authorizeDrpRequest({
    header,
    body,
    genesis: GENESIS,
    bureau: BUREAU,
    now,
    nonces: new MemoryNonceStore({ now: () => now }),
    sellerKey: async (token) => (token === SELLER_TOKEN ? SELLER_PUB : null),
  });
}

describe('DrpRequestV1 encoding', () => {
  it('is byte for byte the message services/drp checks: tag, size and header name', () => {
    expect(DRP_REQUEST_TAG).toBe(DRP_SERVICE_TAG);
    expect(DRP_REQUEST_SIZE).toBe(DRP_SERVICE_SIZE);
    expect(DRP_AUTH_HEADER).toBe(DRP_SERVICE_HEADER);
    expect(toHex(encodeDrpRequestV1(REQ))).toBe(toHex(drpServiceEncode(REQ)));
    const big = { ...REQ, sellerToken: (1n << 64n) - 1n, issuedAt: 1n << 40n, bureau: { index: 13064n, subindex: 7n } };
    expect(toHex(encodeDrpRequestV1(big))).toBe(toHex(drpServiceEncode(big)));
    expect(encodeDrpRequestV1(REQ).length).toBe(126);
  });

  it('builds a request bound to the exact body bytes with a fresh random nonce', () => {
    const a = newDrpRequest({ genesis: GENESIS, bureau: BUREAU, sellerToken: SELLER_TOKEN, body: BODY, issuedAt: BigInt(T0) });
    const b = newDrpRequest({ genesis: GENESIS, bureau: BUREAU, sellerToken: SELLER_TOKEN, body: BODY, issuedAt: BigInt(T0) });
    expect(toHex(a.bodyHash)).toBe(toHex(sha256(BODY)));
    expect(a.nonce.length).toBe(16);
    expect(toHex(a.nonce)).not.toBe(toHex(b.nonce));
  });
});

describe('signDrpRequest', () => {
  it('is signed by a seller key, and services/drp accepts the header', async () => {
    const sig = await s.seller.signDrpRequest(REQ);
    const bytes = encodeDrpRequestV1(REQ);
    expect(ed25519Verify(sig, bytes, SELLER_PUB)).toBe(true);
    expect(await drpCheck(encodeDrpAuthHeader(bytes, sig))).toBe(SELLER_TOKEN);
    // The signature covers the body: another body is refused by the route.
    await expect(drpCheck(encodeDrpAuthHeader(bytes, sig), utf8('{"format":"DRP-1/case"}'))).rejects.toThrow('not bound to this body');
  });

  it('refuses every role but seller', async () => {
    for (const key of ['buyer', 'attestor', 'ci-attestor']) {
      expect(await code(s.keyring.core.signDrpRequest(key, REQ))).toBe('role_forbidden');
    }
  });

  it('refuses another network or bureau, a request outside the 60 s window, and an empty nonce or body hash', async () => {
    expect(await code(s.seller.signDrpRequest({ ...REQ, genesis: testBytes32('mainnet') }))).toBe('wrong_network');
    expect(await code(s.seller.signDrpRequest({ ...REQ, bureau: OTHER_BUREAU }))).toBe('wrong_bureau');
    // keyd allows 120 s for its other messages; the DRP route accepts 60 s, so keyd signs no more.
    expect(await code(s.seller.signDrpRequest({ ...REQ, issuedAt: BigInt(T0) - 90_000n }))).toBe('clock_skew');
    expect(await code(s.seller.signDrpRequest({ ...REQ, issuedAt: BigInt(T0) + 61_000n }))).toBe('clock_skew');
    expect(await code(s.seller.signDrpRequest({ ...REQ, nonce: new Uint8Array(16) }))).toBe('invalid_message');
    expect(await code(s.seller.signDrpRequest({ ...REQ, bodyHash: new Uint8Array(32) }))).toBe('invalid_message');
    expect(await code(s.seller.signDrpRequest({ ...REQ, nonce: new Uint8Array(15).fill(1) }))).toBe('invalid_message');
    expect(await code(s.seller.signDrpRequest({ ...REQ, sellerToken: -1n }))).toBe('invalid_message');
  });

  it("uses keyd's own clock skew instead when it is smaller than the 60 s window", async () => {
    const tight = await signersAt(clock, { maxSkewMs: 30_000 });
    try {
      expect(await code(tight.seller.signDrpRequest({ ...REQ, issuedAt: BigInt(T0) - 45_000n }))).toBe('clock_skew');
      expect(await code(tight.seller.signDrpRequest({ ...REQ, issuedAt: BigInt(T0) + 45_000n }))).toBe('clock_skew');
      expect(await code(tight.seller.signDrpRequest({ ...REQ, issuedAt: BigInt(T0) - 25_000n }))).toBe('ok');
    } finally {
      await tight.keyring.close();
    }
  });

  it('writes an audit entry for each signature and each refusal, with the message hash and no key material', async () => {
    const audit = s.keyring.audit as MemoryAuditLog;
    const before = audit.entries().length;
    await s.seller.signDrpRequest(REQ);
    await code(s.seller.signDrpRequest({ ...REQ, bureau: OTHER_BUREAU }));
    await code(s.keyring.core.signDrpRequest('buyer', REQ));
    const added = audit.entries().slice(before);
    expect(added.map((e) => [e.method, e.keyName, e.outcome, e.error ?? null])).toEqual([
      ['signDrpRequest', 'seller', 'signed', null],
      ['signDrpRequest', 'seller', 'refused', 'wrong_bureau'],
      ['signDrpRequest', 'buyer', 'refused', 'role_forbidden'],
    ]);
    expect(added[0]!.messageHash).toBe(toHex(sha256(encodeDrpRequestV1(REQ))));
    expect(JSON.stringify(added)).not.toContain(toHex(SELLER_PUB));
  });

  it('is signed over the daemon socket too: the client checks the signature, and roles hold there', async () => {
    const socketPath = `${await tempDir()}/run/keyd.sock`;
    const server = await KeydServer.listen({ socketPath, backend: s.keyring.backend() });
    const client = new KeydClient({ socketPath });
    try {
      const sig = await client.seller('seller').signDrpRequest(REQ);
      expect(await drpCheck(encodeDrpAuthHeader(encodeDrpRequestV1(REQ), sig))).toBe(SELLER_TOKEN);
      expect(await code(client.signDrpRequest('buyer', REQ))).toBe('role_forbidden');
      expect(await code(client.signDrpRequest('seller', { ...REQ, genesis: testBytes32('mainnet') }))).toBe('wrong_network');
    } finally {
      client.close();
      await server.close();
    }
  });
});
