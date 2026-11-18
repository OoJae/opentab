import { agentTokenAddress, contractAddress, jcsString, TESTNET_CIS8004, toHex, utf8 } from '@opentab/codec';
import { describe, expect, it } from 'vitest';
import {
  acceptEnvelopeSchema,
  describeIssues,
  errorBodySchema,
  HANDSHAKE_PATH,
  helloEnvelopeSchema,
  isCanonicalHttpUrl,
  parseAgentBadge,
  parseCanonicalJson,
} from '../src/index.js';
import { baseHello, makeWorld } from './fakes.js';

describe('parseCanonicalJson', () => {
  it('accepts exactly the JCS text', () => {
    const value = { b: [1, 'x', null, true], a: { c: 0.5 } };
    expect(parseCanonicalJson(utf8(jcsString(value)))).toEqual({ ok: true, value });
  });

  it('distinguishes malformed from non-canonical', () => {
    expect(parseCanonicalJson(utf8('{"a":1'))).toMatchObject({ ok: false, reason: 'malformed_json' });
    expect(parseCanonicalJson(Uint8Array.of(0xc3, 0x28))).toMatchObject({ ok: false, reason: 'malformed_json' });
    expect(parseCanonicalJson(utf8('{"b":1,"a":2}'))).toMatchObject({ ok: false, reason: 'non_canonical_json' });
    expect(parseCanonicalJson(utf8('{"a":1.50}'))).toMatchObject({ ok: false, reason: 'non_canonical_json' });
    expect(parseCanonicalJson(utf8('"\\u00e9"'))).toMatchObject({ ok: false, reason: 'non_canonical_json' });
    expect(parseCanonicalJson(utf8('"é"'))).toEqual({ ok: true, value: 'é' });
  });
});

describe('schemas', () => {
  it('a valid hello envelope parses to the same value', () => {
    const hello = baseHello(makeWorld());
    const env = { hello, sig: '0'.repeat(128) };
    expect(helloEnvelopeSchema.parse(env)).toEqual(env);
  });

  it('describes issues without echoing input values', () => {
    const r = helloEnvelopeSchema.safeParse({ hello: { secret: 'do-not-echo' }, sig: 'zz' });
    expect(r.success).toBe(false);
    if (!r.success) {
      const msg = describeIssues(r.error);
      expect(msg).toContain('hello');
      expect(msg).not.toContain('do-not-echo');
    }
  });

  it('accept and error envelopes are strict', () => {
    const accept = { helloHash: '0'.repeat(64), agreement: '0'.repeat(498), sellerSig: '0'.repeat(128), iat: 1 };
    expect(acceptEnvelopeSchema.safeParse({ accept, sig: '0'.repeat(128) }).success).toBe(true);
    expect(acceptEnvelopeSchema.safeParse({ accept: { ...accept, agreement: '0'.repeat(496) }, sig: '0'.repeat(128) }).success).toBe(false);
    expect(acceptEnvelopeSchema.safeParse({ accept: { ...accept, x: 1 }, sig: '0'.repeat(128) }).success).toBe(false);
    expect(errorBodySchema.safeParse({ error: 'owner_defaulted', message: 'm', explain: 'https://x' }).success).toBe(true);
    expect(errorBodySchema.safeParse({ error: 'Bad-Code', message: 'm' }).success).toBe(false);
  });
});

describe('parseAgentBadge', () => {
  it('returns the token id of a canonical badge of the registry', () => {
    expect(parseAgentBadge(agentTokenAddress(TESTNET_CIS8004, 42n))).toBe(42n);
    expect(parseAgentBadge(agentTokenAddress(TESTNET_CIS8004, 2n ** 64n - 1n))).toBe(2n ** 64n - 1n);
  });

  it('rejects other registries, other token id sizes and garbage', () => {
    expect(parseAgentBadge(agentTokenAddress(contractAddress(12803n, 0n), 42n))).toBeNull();
    expect(parseAgentBadge(agentTokenAddress(contractAddress(1n, 0n), 1n), contractAddress(2n, 0n))).toBeNull();
    expect(parseAgentBadge('1111111')).toBeNull();
    expect(parseAgentBadge('')).toBeNull();
    expect(parseAgentBadge(toHex(new Uint8Array(8)))).toBeNull();
  });
});

describe('isCanonicalHttpUrl', () => {
  it('accepts canonical absolute http(s) URLs only', () => {
    expect(isCanonicalHttpUrl(`https://seller.example${HANDSHAKE_PATH}`)).toBe(true);
    expect(isCanonicalHttpUrl('http://127.0.0.1:8080/x?y=1')).toBe(true);
    for (const bad of ['https://seller.example', 'HTTPS://seller.example/', 'https://a@seller.example/', 'https://seller.example/#', 'wss://x/', 'x', 'https://seller.example:443/']) {
      expect(isCanonicalHttpUrl(bad)).toBe(false);
    }
  });
});
