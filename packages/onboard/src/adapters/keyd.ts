/**
 * {@link SessionKeys} over keyd's key directory (`KEYD_KEY_DIR`, default `~/.opentab/keyd`): the
 * key is generated with keyd's own key-file code (mode 0600, never overwritten) and signs the CIS-8
 * canonical binding in-process, as `opentab-keyd cis8-proof` does. Only the owner's onboarding uses
 * this; the running daemon itself still signs typed messages only.
 *
 * A session key is ed25519 (proof scheme `solana-ed25519`) unless onboarding asks for an EVM buyer
 * key (spec §1.2): a keyd secp256k1 key under an `eip155:<chain id>` namespace, as keyd
 * `create --key-type secp256k1` makes it, bound with the 65-byte `ethereum-personal-sign` proof that
 * keyd's `signCis8Proof` signs. A key file of another type than the one asked for, or an EVM key
 * under another namespace, is refused by name (`key_mismatch`). The secret never leaves this module:
 * only public keys and proofs are returned.
 *
 * Card signatures go through keyd's typed `signCard` on an in-process keyd core holding just that
 * key, so keyd's role and card checks and its audit apply as they do in the daemon.
 */
import {
  type AgentCardSignatureJson,
  CIS8_CANONICAL_TAG,
  Cis8CanonicalMessageCodec,
  type ContractAddress,
  ed25519KeyId,
  externalKeyIdEqual,
  type ExternalKeyId,
  fromUtf8,
  isEip155Namespace,
  KEY_TYPE_ED25519,
  PROOF_SCHEME_ETHEREUM_PERSONAL_SIGN,
} from '@opentab/codec';
import {
  type AuditSink,
  defaultKeyDir,
  FileAuditLog,
  generateKeyFile,
  KeydCore,
  keyFilePath,
  type LoadedKey,
  MemoryAuditLog,
  MemoryStateStore,
  readKeyFile,
  StaticTabDirectory,
} from '@opentab/keyd';
import { OnboardError } from '../errors.js';
import type { SessionKeyInfo, SessionKeyRequest, SessionKeyRole, SessionKeys } from '../ports.js';

export interface KeydSessionKeysOptions {
  /** The tab_bureau instance: keyd signs a card only when its ccd-tab/v1 extension names it. */
  readonly bureau?: ContractAddress;
  /** Append keyd's audit entries for card signatures here (default: in memory, discarded). */
  readonly auditLog?: string;
}

/** The request, checked: an EVM key is a buyer's, under an eip155 namespace; an ed25519 key names no namespace. */
function checkRequest(name: string, role: SessionKeyRole, opts: SessionKeyRequest): void {
  if (opts.keyType === 'secp256k1') {
    if (role !== 'buyer') throw new OnboardError('invalid_input', `key ${name}: only a buyer session key may be an EVM (secp256k1) key; a ${role} key is ed25519`);
    if (opts.namespace === undefined || !isEip155Namespace(opts.namespace)) {
      throw new OnboardError('invalid_input', `key ${name}: an EVM session key needs its eip155:<chain id> namespace (1 to 32 digits, no leading zero), e.g. eip155:84532`);
    }
  } else if (opts.namespace !== undefined) {
    throw new OnboardError('invalid_input', `key ${name}: a namespace is given only for an EVM (secp256k1) key`);
  }
}

/**
 * The key file must hold the type of key that was asked for and, for an EVM key, be bound under
 * the namespace asked for. Each refusal names what the file holds and how to use it instead.
 */
function assertKeyType(name: string, key: LoadedKey, opts: SessionKeyRequest): void {
  const wanted = opts.keyType ?? 'ed25519';
  const held = key.secret.keyType;
  if (held === 'secp256k1' && wanted !== 'secp256k1') {
    throw new OnboardError(
      'key_mismatch',
      `key ${name} is an EVM (secp256k1) key under ${key.keyId.namespace}, not the ed25519 key asked for: onboard it as an EVM buyer key (opentab init --key-type secp256k1 --namespace ${key.keyId.namespace}), or choose another key name`,
    );
  }
  if (held !== 'secp256k1' && wanted === 'secp256k1') {
    throw new OnboardError('key_mismatch', `key ${name} is an ed25519 key, not the EVM (secp256k1) key asked for: onboard it without --key-type, or choose another key name for the EVM key`);
  }
  if (held === 'secp256k1' && key.keyId.namespace !== opts.namespace) {
    throw new OnboardError('key_mismatch', `key ${name} is an EVM key bound under ${key.keyId.namespace}, not ${opts.namespace ?? ''}: a key id names its chain, so use --namespace ${key.keyId.namespace} or another key name`);
  }
}

/** An EVM key signs only its own CIS-8 binding: canonical bytes that name its key id and `ethereum-personal-sign`. */
function assertOwnEvmBinding(name: string, keyId: ExternalKeyId, canonical: Uint8Array): void {
  let named: ExternalKeyId;
  let scheme: string;
  try {
    const m = Cis8CanonicalMessageCodec.decode(canonical);
    named = m.externalKey;
    scheme = m.proofScheme;
  } catch {
    throw new OnboardError('invalid_input', 'not a CIS-8 canonical message');
  }
  if (!externalKeyIdEqual(named, keyId) || scheme !== PROOF_SCHEME_ETHEREUM_PERSONAL_SIGN) {
    throw new OnboardError('key_mismatch', `key ${name} signs only its own ${PROOF_SCHEME_ETHEREUM_PERSONAL_SIGN} binding, not a binding of another key or scheme`);
  }
}

export class KeydSessionKeys implements SessionKeys {
  readonly dir: string;
  readonly #opts: KeydSessionKeysOptions;

  constructor(dir: string = defaultKeyDir(), opts: KeydSessionKeysOptions = {}) {
    this.dir = dir;
    this.#opts = opts;
  }

  async ensure(name: string, role: SessionKeyRole, opts: SessionKeyRequest): Promise<SessionKeyInfo> {
    checkRequest(name, role, opts);
    const file = keyFilePath(this.dir, name);
    let key: LoadedKey;
    try {
      key = await readKeyFile(file);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      if (opts.mustExist) throw new OnboardError('key_mismatch', `key ${name} must already exist in ${this.dir}`);
      key =
        opts.keyType === 'secp256k1'
          ? await generateKeyFile(this.dir, name, role, { keyType: 'secp256k1', ...(opts.namespace === undefined ? {} : { namespace: opts.namespace }) })
          : await generateKeyFile(this.dir, name, role);
    }
    try {
      if (key.role !== role) throw new OnboardError('key_mismatch', `key ${name} has role ${key.role}, not ${role}`);
      assertKeyType(name, key, opts);
      const publicKey = Uint8Array.from(key.secret.publicKey);
      if (key.secret.keyType === 'secp256k1') {
        return { name, publicKey, keyId: { namespace: key.keyId.namespace, keyType: key.keyId.keyType, publicKey: Uint8Array.from(key.keyId.publicKey) } };
      }
      if (key.keyId.keyType !== KEY_TYPE_ED25519) throw new OnboardError('key_mismatch', `key ${name} is a ${key.keyId.keyType} key, not ed25519`);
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
      if (key.secret.keyType === 'secp256k1') {
        // The ethereum-personal-sign proof: r‖s‖v over the EIP-191 digest, signed inside keyd's secret.
        assertOwnEvmBinding(name, key.keyId, canonical);
        return key.secret.signCis8Proof(canonical);
      }
      if (key.keyId.keyType !== KEY_TYPE_ED25519) throw new OnboardError('key_mismatch', `key ${name} is a ${key.keyId.keyType} key, not ed25519`);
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
