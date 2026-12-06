/**
 * signAAuthRequest (aauth.ts): the buyer session key signs an AAuth request's RFC 9421 signature
 * base, which keyd builds itself. Off unless the operator lists the hosts it may sign for; buyer
 * ed25519 keys only; the token it presents must confirm this key; every signature and refusal is
 * audited; and the base can never be another message the key signs.
 */
import path from 'node:path';
import {
  aauthPartsFor,
  aauthSignatureBase,
  type AAuthSigningRequest,
  base64urlEncode,
  DOMAIN_TAGS,
  ed25519PublicKey,
  ed25519Verify,
  fromUtf8,
  sha256,
  toHex,
  utf8,
  VoucherV1Codec,
} from '@opentab/codec';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseAAuthAuthorities } from '../src/aauth.js';
import type { MemoryAuditLog } from '../src/audit/log.js';
import { daemonConfigFromEnv } from '../src/daemon.js';
import { KeydError } from '../src/errors.js';
import type { LocalSigners } from '../src/local.js';
import { KeydClient } from '../src/rpc/client.js';
import { KeydServer } from '../src/rpc/server.js';
import { BUYER_PUB, BUYER_SEED, Clock, EVM_SECRET, signersAt, T0, tempDir, testSeed, voucher } from './helpers.js';

const PROVIDER = 'aauth-testnet.agentcards.site';
const SELLER = 'meter.useopentab.com';

const b64urlJson = (v: unknown): string => base64urlEncode(utf8(JSON.stringify(v)));
/** An agent token's shape (unsigned: keyd checks only that it confirms its key). */
function token(key: Uint8Array, typ = 'aa-agent+jwt'): string {
  return `${b64urlJson({ alg: 'Ed25519', typ, kid: 'k' })}.${b64urlJson({ cnf: { jwk: { kty: 'OKP', crv: 'Ed25519', x: base64urlEncode(key), alg: 'Ed25519' } } })}.c2ln`;
}

function request(over: Partial<AAuthSigningRequest> = {}): AAuthSigningRequest {
  return {
    method: 'POST',
    authority: PROVIDER,
    path: '/.well-known/aauth/enroll',
    query: null,
    contentType: 'application/json',
    contentDigest: sha256(utf8('{"nonce":"n"}')),
    token: null,
    created: Math.floor(T0 / 1000),
    ...over,
  };
}

async function expectCode(p: Promise<unknown>, code: string): Promise<void> {
  await expect(p).rejects.toSatisfy((e: unknown) => e instanceof KeydError && e.code === code);
}

let clock: Clock;
let s: LocalSigners;
const closers: (() => Promise<void> | void)[] = [];

beforeEach(async () => {
  clock = new Clock();
  s = await signersAt(clock, { aauthAuthorities: [PROVIDER, SELLER] });
});
afterEach(async () => {
  for (const c of closers.splice(0).reverse()) await c();
  await s.keyring.close();
});

describe('signAAuthRequest', () => {
  it('is off unless authorities are configured', async () => {
    const off = await signersAt(clock);
    closers.push(() => off.keyring.close());
    await expectCode(off.buyer.signAAuthRequest(request()), 'method_disabled');
    const audit = off.keyring.audit as MemoryAuditLog;
    expect(audit.entries().at(-1)).toMatchObject({ method: 'signAAuthRequest', outcome: 'refused', error: 'method_disabled' });
  });

  it('signs the enrolment with the key inline, and a request presenting its own token', async () => {
    const sig = await s.buyer.signAAuthRequest(request());
    const base = aauthSignatureBase(aauthPartsFor(request(), BUYER_PUB));
    expect(ed25519Verify(sig, base, BUYER_PUB)).toBe(true);
    expect(fromUtf8(base)).toContain(`"signature-key": sig=hwk;alg="Ed25519";kty="OKP";crv="Ed25519";x="${base64urlEncode(BUYER_PUB)}"`);

    const call = request({ authority: SELLER, path: '/mcp', token: token(BUYER_PUB) });
    const sig2 = await s.buyer.signAAuthRequest(call);
    expect(ed25519Verify(sig2, aauthSignatureBase(aauthPartsFor(call, BUYER_PUB)), BUYER_PUB)).toBe(true);

    const audit = s.keyring.audit as MemoryAuditLog;
    const signed = audit.entries().filter((e) => e.method === 'signAAuthRequest' && e.outcome === 'signed');
    expect(signed.map((e) => e.messageHash)).toEqual([toHex(sha256(base)), toHex(sha256(aauthSignatureBase(aauthPartsFor(call, BUYER_PUB))))]);
    expect(audit.text()).not.toContain(toHex(BUYER_SEED));
  });

  it('refuses another host, a stale time, a token for another key and a malformed part', async () => {
    await expectCode(s.buyer.signAAuthRequest(request({ authority: 'evil.example.com' })), 'method_disabled');
    await expectCode(s.buyer.signAAuthRequest(request({ authority: `${SELLER}:8443` })), 'method_disabled');
    await expectCode(s.buyer.signAAuthRequest(request({ created: Math.floor(T0 / 1000) - 121 })), 'clock_skew');
    await expectCode(s.buyer.signAAuthRequest(request({ created: Math.floor(T0 / 1000) + 121 })), 'clock_skew');
    await expectCode(s.buyer.signAAuthRequest(request({ token: token(ed25519PublicKey(testSeed('another agent'))) })), 'invalid_message');
    await expectCode(s.buyer.signAAuthRequest(request({ token: token(BUYER_PUB, 'JWT') })), 'invalid_message');
    await expectCode(s.buyer.signAAuthRequest(request({ token: 'not-a-token' })), 'invalid_message');
    await expectCode(s.buyer.signAAuthRequest(request({ path: '/x\n"@method": GET' })), 'invalid_message');
    await expectCode(s.buyer.signAAuthRequest(request({ method: 'post' })), 'invalid_message');
    await expectCode(s.buyer.signAAuthRequest(request({ contentDigest: new Uint8Array(31) })), 'invalid_message');
  });

  it('is a buyer ed25519 method only', async () => {
    await expectCode(s.keyring.backend().signAAuthRequest('seller', request()), 'role_forbidden');
    await expectCode(s.keyring.backend().signAAuthRequest('attestor', request()), 'role_forbidden');
    const evm = await signersAt(clock, { buyerSeed: EVM_SECRET, buyerKeyType: 'secp256k1', aauthAuthorities: [PROVIDER] });
    closers.push(() => evm.keyring.close());
    await expectCode(evm.buyer.signAAuthRequest(request()), 'key_type_unsupported');
  });

  it('never signs bytes another message of the key could be', async () => {
    const base = aauthSignatureBase(aauthPartsFor(request(), BUYER_PUB));
    // `"@` against every ccd-tab tag (`CCD-TAB/v1/…`), the CIS-8 proof (`CIS-8/v1/…`), a card's JWS input (`eyJ…`).
    expect(fromUtf8(base.subarray(0, 2))).toBe('"@');
    const others = [...Object.values(DOMAIN_TAGS), 'CIS-8/v1/canonical', 'eyJ', fromUtf8(VoucherV1Codec.encode(voucher()).subarray(0, 11))];
    for (const o of others) expect(o.startsWith('"@')).toBe(false);
  });

  it('works over the socket, and the client checks the signature', async () => {
    const socketPath = path.join(await tempDir(), 'run', 'keyd.sock');
    const server = await KeydServer.listen({ socketPath, backend: s.keyring.backend() });
    const client = new KeydClient({ socketPath });
    closers.push(() => server.close(), () => client.close());
    const call = request({ authority: SELLER, method: 'GET', path: '/tab/7', query: 'x=1', contentType: null, contentDigest: null, token: token(BUYER_PUB) });
    const sig = await client.buyer('buyer').signAAuthRequest(call);
    expect(ed25519Verify(sig, aauthSignatureBase(aauthPartsFor(call, BUYER_PUB)), BUYER_PUB)).toBe(true);
    await expectCode(client.buyer('buyer').signAAuthRequest(request({ authority: 'evil.example.com' })), 'method_disabled');
    await expectCode(client.buyer('buyer').signAAuthRequest(request({ path: 'no-slash' })), 'invalid_message');
    await expectCode(client.buyer('seller').signAAuthRequest(request()), 'role_forbidden');
  });
});

describe('KEYD_AAUTH_AUTHORITIES', () => {
  it('reads hosts and https origins, and refuses anything else', () => {
    expect(parseAAuthAuthorities('')).toEqual([]);
    expect(parseAAuthAuthorities(' https://AAuth-Testnet.agentcards.site , meter.useopentab.com,meter.useopentab.com,localhost:8787')).toEqual([
      PROVIDER,
      SELLER,
      'localhost:8787',
    ]);
    for (const bad of ['http://meter.useopentab.com', 'https://meter.useopentab.com/mcp', 'a b', 'https://u:p@x.com', 'x.com/path']) {
      expect(() => parseAAuthAuthorities(bad), bad).toThrow(KeydError);
    }
    expect(daemonConfigFromEnv({ KEYD_BUREAU: '1,0' }).aauthAuthorities).toEqual([]);
    expect(daemonConfigFromEnv({ KEYD_BUREAU: '1,0', KEYD_AAUTH_AUTHORITIES: `${PROVIDER},${SELLER}` }).aauthAuthorities).toEqual([PROVIDER, SELLER]);
  });
});
