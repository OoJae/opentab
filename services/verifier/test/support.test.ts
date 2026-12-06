import { createHash } from 'node:crypto';
import { ConsentAttestationV1Codec, ATTESTOR_KEY_NAMESPACE, ed25519PublicKey } from '@opentab/codec';
import { describe, expect, it } from 'vitest';
import { VerifierError } from '../src/errors.js';
import { jsonLogger } from '../src/logger.js';
import { Metrics } from '../src/metrics.js';
import { FixedWindowLimiter } from '../src/rateLimit.js';
import { SeedAttestorSigner } from '../src/signer.js';
import { type CiSettings, resolveMode } from '../src/mode.js';
import { BUREAU, CI_OWNER, OWNER } from './helpers.js';

const TOKEN = 'ci-token-0123456789abcdef';
const CI: CiSettings = { tokenSha256: createHash('sha256').update(TOKEN).digest(), owners: new Set([CI_OWNER]) };

function mode(auth: string | undefined, owner: string, ci = CI, available = true): string {
  try {
    return resolveMode(auth, owner, ci, available);
  } catch (e) {
    return (e as VerifierError).code;
  }
}

describe('resolveMode', () => {
  it('separates production and CI keys by credential and owner', () => {
    expect(mode(undefined, OWNER)).toBe('production');
    expect(mode(`Bearer ${TOKEN}`, CI_OWNER)).toBe('ci');
    expect(mode(undefined, CI_OWNER)).toBe('ci_owner');
    expect(mode(`Bearer ${TOKEN}`, OWNER)).toBe('not_ci_owner');
    expect(mode(`Bearer ${TOKEN}x`, CI_OWNER)).toBe('unauthorized');
    expect(mode(`bearer ${TOKEN}`, CI_OWNER)).toBe('unauthorized');
    expect(mode(`Bearer ${TOKEN}`, CI_OWNER, { ...CI, tokenSha256: null })).toBe('ci_disabled');
    expect(mode(`Bearer ${TOKEN}`, CI_OWNER, CI, false)).toBe('ci_disabled');
  });
});

describe('SeedAttestorSigner', () => {
  it('binds under ccdtab:attestor-v1 and signs the codec preimage', async () => {
    const seed = new Uint8Array(32).fill(3);
    const signer = new SeedAttestorSigner(seed);
    const pub = ed25519PublicKey(seed);
    expect(await signer.keyId()).toEqual({ namespace: ATTESTOR_KEY_NAMESPACE, keyType: 'ed25519', publicKey: pub });
    const a = {
      genesis: new Uint8Array(32),
      bureau: BUREAU,
      owner: new Uint8Array(32),
      termsHash: new Uint8Array(32),
      vraTx: new Uint8Array(32),
      vaaTx: new Uint8Array(32),
      statementsHash: new Uint8Array(32),
      tier: 0,
      subjectKey: new Uint8Array(32),
      validUntil: 1n,
    };
    const sig = await signer.signAttestation(a);
    expect(sig).toHaveLength(64);
    expect(ConsentAttestationV1Codec.verify(a, sig, pub)).toBe(true);
    seed.fill(0);
    expect(ConsentAttestationV1Codec.verify(a, await signer.signAttestation(a), pub)).toBe(true);
  });
});

describe('FixedWindowLimiter', () => {
  it('limits per key per window', () => {
    const clock = { now: 0 };
    const l = new FixedWindowLimiter(2, 1000, () => clock.now);
    expect([l.take('a'), l.take('a'), l.take('a'), l.take('b')]).toEqual([true, true, false, true]);
    clock.now = 1000;
    expect(l.take('a')).toBe(true);
  });

  it('reports what a key has left without spending it', () => {
    const clock = { now: 0 };
    const l = new FixedWindowLimiter(2, 1000, () => clock.now);
    expect(l.remaining('a')).toBe(2);
    l.take('a');
    expect([l.remaining('a'), l.remaining('a'), l.remaining('b')]).toEqual([1, 1, 2]);
    l.take('a');
    l.take('a');
    expect(l.remaining('a')).toBe(0);
    clock.now = 1000;
    expect(l.remaining('a')).toBe(2);
  });
});

describe('Metrics and logger', () => {
  it('renders sorted Prometheus counters with escaped labels', () => {
    const m = new Metrics();
    m.inc('b_total');
    m.inc('a_total', { code: 'x"y' });
    m.inc('a_total', { code: 'x"y' });
    expect(m.render()).toBe('opentab_verifier_a_total{code="x_y"} 2\nopentab_verifier_b_total 1\n');
  });

  it('writes one JSON object per line', () => {
    const lines: string[] = [];
    const log = jsonLogger((l) => lines.push(l), () => 0);
    log.warn('event', { a: 1, b: null });
    expect(JSON.parse(lines[0]!)).toEqual({ a: 1, b: null, ts: '1970-01-01T00:00:00.000Z', level: 'warn', event: 'event' });
  });
});
