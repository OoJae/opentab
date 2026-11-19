/**
 * {@link SessionKeys} over keyd's key directory (`KEYD_KEY_DIR`, default `~/.opentab/keyd`): the
 * key is generated with keyd's own key-file code (mode 0600, never overwritten) and signs the CIS-8
 * canonical binding in-process, as `opentab-keyd cis8-proof` does. Only the owner's onboarding uses
 * this; the running daemon itself still signs typed messages only.
 */
import { CIS8_CANONICAL_TAG, ed25519KeyId, fromUtf8 } from '@opentab/codec';
import { defaultKeyDir, generateKeyFile, keyFilePath, readKeyFile } from '@opentab/keyd';
import { OnboardError } from '../errors.js';
import type { SessionKeyInfo, SessionKeyRole, SessionKeys } from '../ports.js';

export class KeydSessionKeys implements SessionKeys {
  readonly dir: string;

  constructor(dir: string = defaultKeyDir()) {
    this.dir = dir;
  }

  async ensure(name: string, role: SessionKeyRole, opts: { mustExist: boolean }): Promise<SessionKeyInfo> {
    const file = keyFilePath(this.dir, name);
    let key;
    try {
      key = await readKeyFile(file);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      if (opts.mustExist) throw new OnboardError('key_mismatch', `key ${name} must already exist in ${this.dir}`);
      key = await generateKeyFile(this.dir, name, role);
    }
    try {
      if (key.role !== role) throw new OnboardError('key_mismatch', `key ${name} has role ${key.role}, not ${role}`);
      const publicKey = Uint8Array.from(key.secret.publicKey);
      return { name, publicKey, keyId: ed25519KeyId(publicKey, key.keyId.namespace) };
    } finally {
      key.secret.destroy();
    }
  }

  async signCis8(name: string, canonical: Uint8Array): Promise<Uint8Array> {
    // Only the CIS-8 canonical message: its tag starts the bytes and the key's own id is inside.
    if (fromUtf8(canonical.subarray(0, CIS8_CANONICAL_TAG.length)) !== CIS8_CANONICAL_TAG) {
      throw new OnboardError('invalid_input', 'not a CIS-8 canonical message');
    }
    const key = await readKeyFile(keyFilePath(this.dir, name));
    try {
      return key.secret.sign(canonical);
    } finally {
      key.secret.destroy();
    }
  }
}
