/**
 * {@link SessionKeys} over keyd's key directory (`KEYD_KEY_DIR`, default `~/.opentab/keyd`): the
 * key is generated with keyd's own key-file code (mode 0600, never overwritten) and signs the CIS-8
 * canonical binding in-process, as `opentab-keyd cis8-proof` does. Only the owner's onboarding uses
 * this; the running daemon itself still signs typed messages only.
 *
 * Onboarding binds ed25519 session keys only (proof scheme `solana-ed25519`). An EVM buyer key
 * (keyd `create --key-type secp256k1`, spec §1.2) is refused here by name: it is bound with an
 * `ethereum-personal-sign` proof, which `opentab-keyd cis8-proof` makes for it.
 *
 * Card signatures go through keyd's typed `signCard` on an in-process keyd core holding just that
 * key, so keyd's role and card checks and its audit apply as they do in the daemon.
 */
import { type AgentCardSignatureJson, CIS8_CANONICAL_TAG, type ContractAddress, ed25519KeyId, fromUtf8, KEY_TYPE_ED25519 } from '@opentab/codec';
import {
  type AuditSink,
  defaultKeyDir,
  FileAuditLog,
  generateKeyFile,
  KeydCore,
  keyFilePath,
  MemoryAuditLog,
  MemoryStateStore,
  readKeyFile,
  StaticTabDirectory,
} from '@opentab/keyd';
import { OnboardError } from '../errors.js';
import type { SessionKeyInfo, SessionKeyRole, SessionKeys } from '../ports.js';

export interface KeydSessionKeysOptions {
  /** The tab_bureau instance: keyd signs a card only when its ccd-tab/v1 extension names it. */
  readonly bureau?: ContractAddress;
  /** Append keyd's audit entries for card signatures here (default: in memory, discarded). */
  readonly auditLog?: string;
}

/** Onboarding's keys are ed25519; an EVM key is named as such, with the command that binds it. */
function assertEd25519(name: string, keyType: string): void {
  if (keyType !== KEY_TYPE_ED25519) {
    throw new OnboardError(
      'key_mismatch',
      `key ${name} is a ${keyType} key: onboarding binds ed25519 session keys; bind an EVM buyer key with \`opentab-keyd cis8-proof --key ${name} --account <owner>\``,
    );
  }
}

export class KeydSessionKeys implements SessionKeys {
  readonly dir: string;
  readonly #opts: KeydSessionKeysOptions;

  constructor(dir: string = defaultKeyDir(), opts: KeydSessionKeysOptions = {}) {
    this.dir = dir;
    this.#opts = opts;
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
      assertEd25519(name, key.keyId.keyType);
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
      assertEd25519(name, key.keyId.keyType);
      return key.secret.sign(canonical);
    } finally {
      key.secret.destroy();
    }
  }

  async signCard(name: string, card: Readonly<Record<string, unknown>>): Promise<AgentCardSignatureJson> {
    const bureau = this.#opts.bureau;
    if (bureau === undefined) throw new OnboardError('invalid_input', 'signing a card needs the bureau (KeydSessionKeys option `bureau`)');
    const key = await readKeyFile(keyFilePath(this.dir, name));
    let audit: AuditSink;
    try {
      audit = this.#opts.auditLog === undefined ? new MemoryAuditLog() : await FileAuditLog.open(this.#opts.auditLog);
    } catch (err) {
      key.secret.destroy();
      throw err;
    }
    let core: KeydCore;
    try {
      core = await KeydCore.open({ keys: [key], bureau, tabs: new StaticTabDirectory(), store: new MemoryStateStore(), audit });
    } catch (err) {
      key.secret.destroy();
      await audit.close();
      throw err;
    }
    // close() wipes the seed and closes the audit log, whatever the outcome.
    try {
      return await core.signCard(name, card);
    } finally {
      await core.close();
    }
  }
}
