import { describe, expect, it } from 'vitest';
import { AuditCipher, AuditLog } from '../src/audit.js';
import { VerifierStore } from '../src/store.js';
import { AUDIT_KEY, DAY, NOW } from './helpers.js';

describe('AuditCipher (AES-256-GCM)', () => {
  const cipher = new AuditCipher(AUDIT_KEY);
  const plaintext = Buffer.from('{"owner":"x"}');

  it('round-trips and never stores the plaintext', () => {
    const { iv, ciphertext } = cipher.seal('id-1', NOW, plaintext);
    expect(iv).toHaveLength(12);
    expect(Buffer.from(ciphertext).includes(plaintext)).toBe(false);
    expect(Buffer.from(cipher.open('id-1', NOW, iv, ciphertext)).toString()).toBe('{"owner":"x"}');
  });

  it('uses a fresh IV for every record', () => {
    const a = cipher.seal('id-1', NOW, plaintext);
    const b = cipher.seal('id-1', NOW, plaintext);
    expect(Buffer.from(a.iv).equals(Buffer.from(b.iv))).toBe(false);
    expect(Buffer.from(a.ciphertext).equals(Buffer.from(b.ciphertext))).toBe(false);
  });

  it('fails on a wrong key, id, time, IV or a flipped bit', () => {
    const { iv, ciphertext } = cipher.seal('id-1', NOW, plaintext);
    expect(() => new AuditCipher(new Uint8Array(32).fill(1)).open('id-1', NOW, iv, ciphertext)).toThrow();
    expect(() => cipher.open('id-2', NOW, iv, ciphertext)).toThrow();
    expect(() => cipher.open('id-1', NOW + 1, iv, ciphertext)).toThrow();
    expect(() => cipher.open('id-1', NOW, new Uint8Array(12), ciphertext)).toThrow();
    const flipped = Uint8Array.from(ciphertext);
    flipped[0]! ^= 1;
    expect(() => cipher.open('id-1', NOW, iv, flipped)).toThrow();
    expect(() => cipher.open('id-1', NOW, iv, ciphertext.subarray(0, 8))).toThrow();
  });

  it('requires a 32-byte key and fingerprints it', () => {
    expect(() => new AuditCipher(new Uint8Array(16))).toThrow(RangeError);
    expect(cipher.keyId).toMatch(/^[0-9a-f]{16}$/);
    expect(new AuditCipher(new Uint8Array(32).fill(1)).keyId).not.toBe(cipher.keyId);
  });
});

describe('AuditLog', () => {
  it('stores sealed entries and purges those past retention', () => {
    const store = VerifierStore.open(':memory:');
    const clock = { now: NOW };
    const log = new AuditLog(store, new AuditCipher(AUDIT_KEY), () => clock.now, 30 * DAY);
    const old = log.record({ event: 'attest', outcome: 'refused', code: 'proof_invalid' });
    store.insertRequest({
      vraTx: 'aa'.repeat(32),
      termsHash: 'bb'.repeat(32),
      owner: 'o',
      tier: 0,
      credentialType: 'individual',
      requestJson: '{}',
      ci: false,
      createdAt: NOW,
      expiresAt: NOW + 1,
    });
    clock.now = NOW + 31 * DAY;
    const fresh = log.record({ event: 'attest', outcome: 'issued', code: 'ok', tier: 1 });
    expect(log.read(old)).toEqual({ event: 'attest', outcome: 'refused', code: 'proof_invalid' });
    expect(log.purge()).toBe(2);
    expect(log.read(old)).toBeNull();
    expect(store.getRequest('aa'.repeat(32))).toBeNull();
    expect(log.readAll()).toEqual([{ event: 'attest', outcome: 'issued', code: 'ok', tier: 1 }]);
    expect(store.getAudit(fresh)?.keyId).toMatch(/^[0-9a-f]{16}$/);
  });

  it('cannot be read with another key', () => {
    const store = VerifierStore.open(':memory:');
    const id = new AuditLog(store, new AuditCipher(AUDIT_KEY), () => NOW, DAY).record({ event: 'attest', outcome: 'issued', code: 'ok' });
    expect(() => new AuditLog(store, new AuditCipher(new Uint8Array(32).fill(3)), () => NOW, DAY).read(id)).toThrow();
  });
});
