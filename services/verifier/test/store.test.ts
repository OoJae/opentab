import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { VerifierStore } from '../src/store.js';
import { DAY, NOW, OWNER } from './helpers.js';

const MARKER = 'RETAINED-ROW-MARKER-5f1c0e';

function bytesOnDisk(path: string): string {
  return [path, `${path}-wal`].filter((p) => existsSync(p)).map((p) => readFileSync(p).toString('latin1')).join('');
}

describe('VerifierStore retention', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it('opens with secure_delete on', () => {
    const store = VerifierStore.open(':memory:');
    expect(store.secureDelete()).toBe(1);
    store.close();
  });

  it('leaves no copy of a purged row in the database file or its write-ahead log', () => {
    const dir = mkdtempSync(join(tmpdir(), 'verifier-store-'));
    dirs.push(dir);
    const path = join(dir, 'verifier.sqlite');
    const store = VerifierStore.open(path);
    const row = (vraTx: string, createdAt: number, marker: string) => ({
      vraTx,
      termsHash: 'ab'.repeat(32),
      owner: OWNER,
      tier: 0 as const,
      credentialType: 'individual' as const,
      requestJson: JSON.stringify({ marker }),
      ci: false,
      createdAt,
      expiresAt: createdAt + 1,
    });
    store.insertRequest(row('aa'.repeat(32), NOW - 100 * DAY, MARKER));
    store.insertAudit({ id: 'old', createdAt: NOW - 100 * DAY, keyId: 'k', iv: new Uint8Array(12), ciphertext: new TextEncoder().encode(MARKER) });
    store.insertRequest(row('bb'.repeat(32), NOW, 'kept-row'));
    expect(bytesOnDisk(path)).toContain(MARKER);

    expect(store.purgeBefore(NOW - 90 * DAY)).toBe(2);
    expect(bytesOnDisk(path)).not.toContain(MARKER);
    expect(store.getRequest('bb'.repeat(32))?.requestJson).toContain('kept-row');
    store.close();
    expect(bytesOnDisk(path)).not.toContain(MARKER);
  });
});
