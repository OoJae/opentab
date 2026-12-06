/**
 * In-process signers: the full keyd core (roles, checks, voucher policy, persistence, audit)
 * without a daemon. For tests and CI in every OpenTab package.
 */
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import type { ContractAddress } from '@opentab/codec';
import type { SpendObserver } from './alerts.js';
import { type AuditSink, FileAuditLog, MemoryAuditLog } from './audit/log.js';
import { KeydCore, type KeydCoreOptions } from './core.js';
import { KeydError } from './errors.js';
import { keyFromSecp256k1Secret, keyFromSeed, type LoadedKey } from './keys/key.js';
import type { KeyType } from './keys/secret.js';
import { FileStateStore, MemoryStateStore, type StateStore } from './policy/store.js';
import { StaticTabDirectory, type TabDirectory } from './policy/tabs.js';
import type { KeyRole } from './roles.js';
import type { AttestorSigner } from './signer.js';
import {
  bindAttestor,
  bindBuyer,
  bindSeller,
  type KeydAttestorSigner,
  type KeydBackend,
  type KeydBuyerSigner,
  type KeydSellerSigner,
} from './signers.js';

export interface LocalKeySpec {
  name: string;
  role: KeyRole;
  /** 32 bytes (copied): the ed25519 seed, or the secp256k1 secret when `keyType` is `secp256k1`. */
  seed: Uint8Array;
  /** `ed25519` (default) or `secp256k1` (an EVM buyer session key; buyer keys only). */
  keyType?: KeyType;
  /** The `eip155:<chain id>` namespace of a secp256k1 key (default `eip155:84532`). */
  namespace?: string;
}

/** The {@link LoadedKey} of a spec. */
export function localKey(spec: LocalKeySpec): LoadedKey {
  if ((spec.keyType ?? 'ed25519') === 'ed25519') {
    if (spec.namespace !== undefined) throw new KeydError('invalid_params', 'a namespace is given only for a secp256k1 key');
    return keyFromSeed(spec.name, spec.role, spec.seed);
  }
  return keyFromSecp256k1Secret(spec.name, spec.role, spec.seed, spec.namespace);
}

export interface LocalKeyringOptions {
  keys: readonly LocalKeySpec[];
  bureau: ContractAddress;
  /** Defaults to the testnet genesis. */
  genesis?: Uint8Array;
  /** Tab terms source; defaults to a new {@link StaticTabDirectory}. */
  tabs?: TabDirectory;
  /** Persist the policy state durably here (default: in memory). */
  stateDir?: string;
  markerPath?: string;
  /** Treat the persisted state as restored from a backup. */
  restored?: boolean;
  /**
   * With `stateDir`: whether a directory with no state is a first start (default true: a keyring
   * makes its own directory). false treats it as a lost state, like the daemon without KEYD_INIT=1.
   */
  firstStart?: boolean;
  /** Policy store to use instead of `stateDir` (tests use this to inject faults). */
  store?: StateStore;
  /** Append the audit log here (default: in memory). */
  auditLog?: string;
  now?: () => number;
  maxSkewMs?: number;
  ciOwners?: readonly Uint8Array[];
  maxTabLimit?: bigint;
  maxPricePerCall?: bigint;
  /** Fail closed unless `tabs` gives every tab's on-chain bound (production directories do). */
  requireOnChainLimit?: boolean;
  /** Serve `signCard` (default true; `KeydCoreOptions.cardSigning`). */
  cardSigning?: boolean;
  /** The hosts `signAAuthRequest` may sign for (`KeydCoreOptions.aauthAuthorities`; default none: off). */
  aauthAuthorities?: readonly string[];
  /** Longest attestation validity, ms (`KeydCoreOptions.maxAttestationTtlMs`; default and most 7 days). */
  maxAttestationTtlMs?: number;
  /** Told about every voucher signed (`KeydCoreOptions.alerts`): spend alerts. */
  alerts?: SpendObserver;
}

/** A {@link KeydCore} exposed as signer objects. */
export class LocalKeyring {
  readonly core: KeydCore;
  readonly tabs: TabDirectory;
  readonly audit: AuditSink;
  readonly #backend: KeydBackend;

  private constructor(core: KeydCore, tabs: TabDirectory, audit: AuditSink) {
    this.core = core;
    this.tabs = tabs;
    this.audit = audit;
    this.#backend = core.backend();
  }

  static async open(opts: LocalKeyringOptions): Promise<LocalKeyring> {
    const tabs = opts.tabs ?? new StaticTabDirectory();
    const store =
      opts.store ??
      (opts.stateDir === undefined
        ? new MemoryStateStore({ restored: opts.restored ?? false })
        : new FileStateStore({
            dir: opts.stateDir,
            restored: opts.restored ?? false,
            firstStart: opts.firstStart ?? true,
            ...(opts.markerPath === undefined ? {} : { markerPath: opts.markerPath }),
          }));
    const audit = opts.auditLog === undefined ? new MemoryAuditLog() : await FileAuditLog.open(path.resolve(opts.auditLog));
    const coreOpts: KeydCoreOptions = {
      keys: opts.keys.map(localKey),
      bureau: opts.bureau,
      tabs,
      store,
      audit,
      ...(opts.genesis === undefined ? {} : { genesis: opts.genesis }),
      ...(opts.now === undefined ? {} : { now: opts.now }),
      ...(opts.maxSkewMs === undefined ? {} : { maxSkewMs: opts.maxSkewMs }),
      ...(opts.ciOwners === undefined ? {} : { ciOwners: opts.ciOwners }),
      ...(opts.maxTabLimit === undefined ? {} : { maxTabLimit: opts.maxTabLimit }),
      ...(opts.maxPricePerCall === undefined ? {} : { maxPricePerCall: opts.maxPricePerCall }),
      ...(opts.requireOnChainLimit === undefined ? {} : { requireOnChainLimit: opts.requireOnChainLimit }),
      ...(opts.cardSigning === undefined ? {} : { cardSigning: opts.cardSigning }),
      ...(opts.aauthAuthorities === undefined ? {} : { aauthAuthorities: opts.aauthAuthorities }),
      ...(opts.maxAttestationTtlMs === undefined ? {} : { maxAttestationTtlMs: opts.maxAttestationTtlMs }),
      ...(opts.alerts === undefined ? {} : { alerts: opts.alerts }),
    };
    return new LocalKeyring(await KeydCore.open(coreOpts), tabs, audit);
  }

  /** The keyring as a {@link KeydBackend} (the same interface the daemon client offers). */
  backend(): KeydBackend {
    return this.#backend;
  }

  buyer(name: string): KeydBuyerSigner {
    return bindBuyer(this.#backend, name);
  }

  seller(name: string): KeydSellerSigner {
    return bindSeller(this.#backend, name);
  }

  attestor(name: string): KeydAttestorSigner {
    return bindAttestor(this.#backend, name);
  }

  async close(): Promise<void> {
    await this.core.close();
  }
}

export interface LocalSignersOptions extends Omit<LocalKeyringOptions, 'keys' | 'tabs'> {
  /** Each seed defaults to 32 random bytes. With `buyerKeyType: 'secp256k1'`, `buyerSeed` is the secp256k1 secret. */
  buyerSeed?: Uint8Array;
  /** The buyer key's type: `ed25519` (default) or `secp256k1` (an EVM buyer session key). */
  buyerKeyType?: KeyType;
  /** The `eip155:<chain id>` namespace of a secp256k1 buyer key (default `eip155:84532`). */
  buyerNamespace?: string;
  sellerSeed?: Uint8Array;
  attestorSeed?: Uint8Array;
  ciAttestorSeed?: Uint8Array;
}

export interface LocalSigners {
  keyring: LocalKeyring;
  /** Register each tab's terms here before signing vouchers on it. */
  tabs: StaticTabDirectory;
  buyer: KeydBuyerSigner;
  seller: KeydSellerSigner;
  attestor: KeydAttestorSigner;
  /** The flagged CI attestor; it signs only for `ciOwners`. */
  ciAttestor: AttestorSigner;
}

/**
 * One buyer, seller, attestor and CI attestor key (named `buyer`, `seller`, `attestor`,
 * `ci-attestor`) on an in-process keyring with a {@link StaticTabDirectory}.
 */
export async function createLocalSigners(opts: LocalSignersOptions): Promise<LocalSigners> {
  const seed = (s: Uint8Array | undefined): Uint8Array => s ?? new Uint8Array(randomBytes(32));
  const tabs = new StaticTabDirectory();
  const keyring = await LocalKeyring.open({
    ...opts,
    tabs,
    keys: [
      {
        name: 'buyer',
        role: 'buyer',
        seed: seed(opts.buyerSeed),
        ...(opts.buyerKeyType === undefined ? {} : { keyType: opts.buyerKeyType }),
        ...(opts.buyerNamespace === undefined ? {} : { namespace: opts.buyerNamespace }),
      },
      { name: 'seller', role: 'seller', seed: seed(opts.sellerSeed) },
      { name: 'attestor', role: 'attestor', seed: seed(opts.attestorSeed) },
      { name: 'ci-attestor', role: 'ci-attestor', seed: seed(opts.ciAttestorSeed) },
    ],
  });
  return {
    keyring,
    tabs,
    buyer: keyring.buyer('buyer'),
    seller: keyring.seller('seller'),
    attestor: keyring.attestor('attestor'),
    ciAttestor: keyring.attestor('ci-attestor'),
  };
}
