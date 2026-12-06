/**
 * KeydCore: the one implementation of keyd's typed signing API. In-process signers call it
 * directly and the daemon calls it per RPC, so both apply the same role checks, message checks,
 * voucher policy, persistence and audit.
 *
 * Order for every signature: find the key, check its role, check the message, (for vouchers and
 * closes) apply the policy and durably commit, sign, append the audit entry (fsynced), return.
 * Refusals are audited too. If persisting or auditing fails, keyd stops signing until restarted;
 * `onFailure` is told once, and the daemon then exits non-zero so its supervisor restarts it.
 */
import {
  type AAuthSigningRequest,
  acceptSigningBytes,
  type AgentCardSignatureJson,
  type AnyHandshakeHello,
  base64urlEncode,
  bytesEqual,
  type CloseAckV1,
  CloseAckV1Codec,
  type CloseVoucherV1,
  CloseVoucherV1Codec,
  CodecError,
  type ConsentAttestationV1,
  ConsentAttestationV1Codec,
  type ContractAddress,
  encodeReceiptV1,
  type HandshakeAccept,
  helloSigningBytes,
  type LimitV1,
  LimitV1Codec,
  type ReceiptV1,
  ReceiptV1Codec,
  type ReportV1,
  ReportV1Codec,
  sha256,
  type TabAgreementV1,
  TabAgreementV1Codec,
  TESTNET_CIS8,
  testnetGenesis,
  toHex,
  type VoucherV1,
  VoucherV1Codec,
} from '@opentab/codec';
import { aauthSigningBytes } from './aauth.js';
import type { SpendObserver } from './alerts.js';
import { AUDIT_ROTATE_BYTES, type AuditHead, type AuditRecord, type AuditSink, MAX_AUDIT_BYTES } from './audit/log.js';
import { cardSigningParts, checkCard } from './card.js';
import { KeydError } from './errors.js';
import { KEY_NAME_RE, type KeyInfo, keyInfo, type LoadedKey } from './keys/key.js';
import { type LaneSyncResult, PolicyEngine, type PruneResult } from './policy/engine.js';
import { MAX_STATE_BYTES, type StateStore } from './policy/store.js';
import type { TabDirectory } from './policy/tabs.js';
import { assertKeyTypeAllowed, assertRoleAllowed, type SigningMethod } from './roles.js';
import type { SignedVoucher, VoucherPolicy } from './signer.js';
import type { KeydBackend } from './signers.js';
import { type DrpRequestV1, encodeDrpRequestV1 } from './drpRequest.js';
import { encodeTabStatusRequestV1, type TabStatusRequestV1 } from './statusRequest.js';
import {
  checkAccept,
  checkAgreement,
  checkAttestation,
  checkDomain,
  checkDrpRequest,
  checkHello,
  checkLimit,
  checkReceipt,
  checkStatusRequest,
  MAX_ATTESTATION_TTL_MS,
  type MessageContext,
} from './validate.js';

export const KEYD_VERSION = 'opentab-keyd/1';
/**
 * Default allowed distance between a message time and keyd's clock (tab-gate uses ±120 s). A
 * voucher may be at most this far behind keyd's clock but only 15 s ahead (`MAX_VOUCHER_AHEAD_MS`).
 */
export const DEFAULT_MAX_SKEW_MS = 120_000;
/** keyd warns once the state or the audit log is past this share of the size it reads at startup. */
export const STORAGE_WARN_FRACTION = 0.5;

export interface KeydCoreOptions {
  keys: readonly LoadedKey[];
  /** The tab_bureau instance every message must name. */
  bureau: ContractAddress;
  /** Defaults to the testnet genesis hash. */
  genesis?: Uint8Array;
  tabs: TabDirectory;
  store: StateStore;
  audit: AuditSink;
  now?: () => number;
  maxSkewMs?: number;
  /** Owner accounts (32 bytes) whose lines are CI lines, attested only by the `ci-attestor` key. */
  ciOwners?: readonly Uint8Array[];
  /** Operator cap on any agreement's limit and any limit raise, microCCD. */
  maxTabLimit?: bigint;
  /** Operator cap on any voucher's max_price, microCCD. */
  maxPricePerCall?: bigint;
  /** Fail closed unless the tab directory gives every tab's on-chain bound (the daemon's gRPC directory does). */
  requireOnChainLimit?: boolean;
  /** The CIS-8 registry a card signature's `kid` names. Defaults to testnet `<12801,0>`. */
  cis8?: ContractAddress;
  /**
   * Whether `signCard` is served (default true). In process the caller holds the key file anyway;
   * the daemon turns it off unless `KEYD_SIGN_CARDS=1`, because every agent that reaches its socket
   * could otherwise have it sign cards, which verify wherever a card is read without its pin.
   */
  cardSigning?: boolean;
  /**
   * The authorities (`host[:port]`) `signAAuthRequest` may sign AAuth requests for: the AAuth agent
   * provider and the sellers the buyer presents its agent token to (`KEYD_AAUTH_AUTHORITIES`).
   * Default none: the method is off (`method_disabled`).
   */
  aauthAuthorities?: readonly string[];
  /**
   * Longest an attestation keyd signs may stay valid, ms (`KEYD_MAX_ATTESTATION_TTL_MS`; default
   * and largest value 7 days, the verifier's own cap).
   */
  maxAttestationTtlMs?: number;
  /** Called once when keyd stops signing because persisting the state or appending to the audit log failed. */
  onFailure?: (reason: string) => void;
  /** Operator notes reported in `status().warnings` (the daemon's notes on its configuration). */
  notices?: readonly string[];
  /**
   * Told about every voucher signed, after its signature is released (spend alerts, alerts.ts).
   * It runs synchronously and must only queue work; what it throws is ignored.
   */
  alerts?: SpendObserver;
}

/** The state and audit log sizes against what keyd reads at startup. */
export interface KeydStorage {
  /** Bytes of the last state written or read (null when the store keeps no size). */
  stateBytes: number | null;
  stateMaxBytes: number;
  /** Bytes of the audit log (null when the sink keeps no size). */
  auditBytes: number | null;
  auditMaxBytes: number;
  /** Tabs in the policy state. */
  tabs: number;
}

export interface KeydStatus {
  version: string;
  keys: KeyInfo[];
  /** A restore was detected; lanes predating it need a resync. */
  restored: boolean;
  restoredAt: number | null;
  restoreReason: string | null;
  unsyncedLanes: number;
  audit: AuditHead;
  /** Why keyd stopped signing, or null while healthy. */
  failure: string | null;
  /** Sizes against the startup caps (absent from daemons older than this field). */
  storage?: KeydStorage | undefined;
  /**
   * What an operator should act on: the state or audit log past half its cap, a restore flag that
   * did not apply (absent from daemons older than this field).
   */
  warnings?: string[] | undefined;
}

type Gate = (key: LoadedKey, release: () => Promise<Uint8Array>) => Promise<Uint8Array>;

export class KeydCore {
  readonly #keys: ReadonlyMap<string, LoadedKey>;
  readonly #engine: PolicyEngine;
  readonly #audit: AuditSink;
  readonly #now: () => number;
  readonly #maxSkewMs: number;
  readonly #genesis: Uint8Array;
  readonly #bureau: ContractAddress;
  readonly #ciOwners: readonly Uint8Array[];
  readonly #maxTabLimit: bigint | undefined;
  readonly #tabs: TabDirectory;
  readonly #cis8: ContractAddress;
  readonly #cardSigning: boolean;
  readonly #aauthAuthorities: readonly string[];
  readonly #maxAttestationTtlMs: number;
  readonly #store: StateStore;
  readonly #onFailure: ((reason: string) => void) | undefined;
  readonly #notices: readonly string[];
  readonly #alerts: SpendObserver | undefined;
  #failure: string | null = null;
  #failureReported = false;
  #closed = false;

  private constructor(opts: KeydCoreOptions, engine: PolicyEngine) {
    this.#keys = new Map(opts.keys.map((k) => [k.name, k]));
    this.#engine = engine;
    this.#audit = opts.audit;
    this.#now = opts.now ?? Date.now;
    this.#maxSkewMs = opts.maxSkewMs ?? DEFAULT_MAX_SKEW_MS;
    this.#genesis = opts.genesis ?? testnetGenesis();
    this.#bureau = opts.bureau;
    this.#ciOwners = opts.ciOwners ?? [];
    this.#maxTabLimit = opts.maxTabLimit;
    this.#tabs = opts.tabs;
    this.#cis8 = opts.cis8 ?? TESTNET_CIS8;
    this.#cardSigning = opts.cardSigning ?? true;
    this.#aauthAuthorities = [...(opts.aauthAuthorities ?? [])];
    this.#maxAttestationTtlMs = opts.maxAttestationTtlMs ?? MAX_ATTESTATION_TTL_MS;
    this.#store = opts.store;
    this.#onFailure = opts.onFailure;
    this.#notices = [...(opts.notices ?? [])];
    this.#alerts = opts.alerts;
  }

  /** Loads the policy state (detecting a restore) and records a `started` audit entry. */
  static async open(opts: KeydCoreOptions): Promise<KeydCore> {
    if (new Set(opts.keys.map((k) => k.name)).size !== opts.keys.length) {
      throw new KeydError('key_file_invalid', 'key names must be unique');
    }
    const ttl = opts.maxAttestationTtlMs;
    if (ttl !== undefined && (!Number.isInteger(ttl) || ttl < 1 || ttl > MAX_ATTESTATION_TTL_MS)) {
      throw new KeydError('invalid_params', `maxAttestationTtlMs must be 1..${MAX_ATTESTATION_TTL_MS} ms (at most 7 days)`);
    }
    const now = opts.now ?? Date.now;
    let core: KeydCore | undefined;
    const engine = await PolicyEngine.open({
      store: opts.store,
      tabs: opts.tabs,
      bureau: opts.bureau,
      now,
      maxSkewMs: opts.maxSkewMs ?? DEFAULT_MAX_SKEW_MS,
      maxPricePerCall: opts.maxPricePerCall,
      requireOnChainLimit: opts.requireOnChainLimit,
      onFailure: (reason) => {
        if (core !== undefined) core.#reportFailure(reason);
      },
    });
    core = new KeydCore(opts, engine);
    const reason = engine.restoreReason;
    await core.#record({
      method: 'start',
      keyName: null,
      keyId: null,
      messageHash: null,
      outcome: 'started',
      ...(reason === null ? {} : { error: `restored: ${reason}` }),
    });
    return core;
  }

  /** This core as a {@link KeydBackend}, for the socket server and in-process signers. */
  backend(): KeydBackend {
    return {
      identity: async (name) => this.identity(name),
      status: async () => this.status(),
      signHello: (name, m) => this.signHello(name, m),
      signAccept: (name, m) => this.signAccept(name, m),
      signAgreement: (name, m) => this.signAgreement(name, m),
      signVoucher: (name, m, policy) => this.signVoucher(name, m, policy),
      signClose: (name, m) => this.signClose(name, m),
      signReceipt: (name, m) => this.signReceipt(name, m),
      signCloseAck: (name, m) => this.signCloseAck(name, m),
      signReport: (name, m) => this.signReport(name, m),
      signAttestation: (name, m) => this.signAttestation(name, m),
      signStatusRequest: (name, m) => this.signStatusRequest(name, m),
      signDrpRequest: (name, m) => this.signDrpRequest(name, m),
      signLimit: (name, m) => this.signLimit(name, m),
      signCard: (name, card) => this.signCard(name, card),
      signAAuthRequest: (name, request) => this.signAAuthRequest(name, request),
      resyncLane: (name, r, sig, answered) => this.resyncLane(name, r, sig, answered),
    };
  }

  /** Public identity of a key. */
  identity(name: string): KeyInfo {
    return keyInfo(this.#key(name));
  }

  status(): KeydStatus {
    const storage: KeydStorage = {
      stateBytes: this.#store.bytes?.() ?? null,
      stateMaxBytes: MAX_STATE_BYTES,
      auditBytes: this.#audit.bytes?.() ?? null,
      auditMaxBytes: MAX_AUDIT_BYTES,
      tabs: this.#engine.tabCount,
    };
    return {
      version: KEYD_VERSION,
      keys: [...this.#keys.values()].map(keyInfo),
      restored: this.#engine.restoredAt !== null,
      restoredAt: this.#engine.restoredAt,
      restoreReason: this.#engine.restoreReason,
      unsyncedLanes: this.#engine.unsyncedLanes(),
      audit: this.#audit.head(),
      failure: this.#failure ?? this.#engine.failure,
      storage,
      warnings: [...this.#notices, ...this.#engine.notices, ...storageWarnings(storage)].slice(0, 16),
    };
  }

  /**
   * Drops the lane state of tabs that are Closed on chain (see `PolicyEngine.pruneClosed`), which
   * keeps the state file, rewritten whole on every commit, from growing without bound. It stops,
   * dropping nothing more, once keyd is closed.
   */
  async pruneClosed(): Promise<PruneResult> {
    if (this.#closed) throw new KeydError('unavailable', 'keyd is closed');
    const failure = this.#failure ?? this.#engine.failure;
    if (failure !== null) throw new KeydError('persist_failed', `keyd stopped signing: ${failure}; restart it`);
    return this.#engine.pruneClosed(() => this.#closed);
  }

  /**
   * The buyer's hello. It names this key as `iss.sessionKey` (an ed25519 key) or `iss.sessionKeyId`
   * (any other key, such as an EVM key; spec §5), and is signed in the key's scheme.
   */
  signHello(name: string, hello: AnyHandshakeHello): Promise<Uint8Array> {
    return this.#sign('signHello', name, (key, ctx) => {
      return helloSigningBytes(checkHello(hello, key.keyId, ctx));
    });
  }

  signAccept(name: string, accept: HandshakeAccept): Promise<Uint8Array> {
    return this.#sign('signAccept', name, (key, ctx) => {
      return acceptSigningBytes(checkAccept(accept, key.secret.publicKey, ctx, this.#maxTabLimit));
    });
  }

  signAgreement(name: string, agreement: TabAgreementV1): Promise<Uint8Array> {
    return this.#sign('signAgreement', name, (_key, ctx) => {
      checkAgreement(agreement, ctx, this.#maxTabLimit);
      return TabAgreementV1Codec.encode(agreement);
    });
  }

  signVoucher(name: string, voucher: VoucherV1, policy: VoucherPolicy): Promise<Uint8Array> {
    return this.#sign(
      'signVoucher',
      name,
      (_key, ctx) => {
        checkDomain(voucher, ctx, 'voucher');
        return VoucherV1Codec.encode(voucher);
      },
      (key, release) => {
        const alerts = this.#alerts;
        return this.#engine.voucher(
          key.keyId,
          voucher,
          policy,
          release,
          alerts === undefined ? undefined : (spend) => alerts.voucherSigned({ ...spend, keyName: key.name }),
        );
      },
    );
  }

  signClose(name: string, close: CloseVoucherV1): Promise<Uint8Array> {
    return this.#sign(
      'signClose',
      name,
      (_key, ctx) => {
        checkDomain(close, ctx, 'close');
        return CloseVoucherV1Codec.encode(close);
      },
      (key, release) => this.#engine.close(key.keyId, close, release),
    );
  }

  signReceipt(name: string, receipt: ReceiptV1): Promise<Uint8Array> {
    return this.#sign('signReceipt', name, (_key, ctx) => {
      checkReceipt(receipt, ctx);
      return ReceiptV1Codec.encode(receipt);
    });
  }

  signCloseAck(name: string, ack: CloseAckV1): Promise<Uint8Array> {
    return this.#sign('signCloseAck', name, (_key, ctx) => {
      checkDomain(ack, ctx, 'close ack');
      return CloseAckV1Codec.encode(ack);
    });
  }

  signReport(name: string, report: ReportV1): Promise<Uint8Array> {
    return this.#sign('signReport', name, (_key, ctx) => {
      checkDomain(report, ctx, 'report');
      return ReportV1Codec.encode(report);
    });
  }

  signAttestation(name: string, attestation: ConsentAttestationV1): Promise<Uint8Array> {
    return this.#sign('signAttestation', name, (key, ctx) => {
      checkAttestation(attestation, ctx, key.role === 'ci-attestor', this.#ciOwners, this.#maxAttestationTtlMs);
      return ConsentAttestationV1Codec.encode(attestation);
    });
  }

  /** The buyer's short-lived proof of the line key for a seller's `GET /tab/:id` (no policy state). */
  signStatusRequest(name: string, request: TabStatusRequestV1): Promise<Uint8Array> {
    return this.#sign('signStatusRequest', name, (_key, ctx) => {
      checkStatusRequest(request, ctx);
      return encodeTabStatusRequestV1(request);
    });
  }

  /**
   * The claimant seller's request for a DRP-1 pack (seller keys only; no policy state). keyd does
   * not see the body: the request binds its hash, and the route checks it against the body sent.
   */
  signDrpRequest(name: string, request: DrpRequestV1): Promise<Uint8Array> {
    return this.#sign('signDrpRequest', name, (_key, ctx) => {
      checkDrpRequest(request, ctx);
      return encodeDrpRequestV1(request);
    });
  }

  /**
   * The seller's LimitV1 for `raiseLimit` (seller keys only; no policy state). Besides the message
   * checks, the tab must be one this key sells on: its directory terms list this key among the
   * tab's seller keys (re-read once fresh before refusing, as the seller's current key can change).
   * The contract verifies against the seller's current pinned key, so a grant for another seller's
   * tab would be useless; refusing it keeps a confused or compromised caller from collecting them.
   */
  signLimit(name: string, limit: LimitV1): Promise<Uint8Array> {
    return this.#sign(
      'signLimit',
      name,
      (_key, ctx) => {
        checkLimit(limit, ctx, this.#maxTabLimit);
        return LimitV1Codec.encode(limit);
      },
      async (key, release) => {
        await this.#assertTabSeller(limit.tabId, key.secret.publicKey);
        return release();
      },
    );
  }

  /**
   * The agent's A2A card signature (spec §2.12; card.ts): keyd checks the card, canonicalizes it,
   * and signs the JWS signing input under its fixed protected header, whose `kid` names this key's
   * CIS-8 key id. Returns the `AgentCardSignature` to append to the card's `signatures`. No policy
   * state; the audit entry's message hash is SHA-256 of the signing input. Refused, and audited,
   * with `method_disabled` when this keyd does not serve card signing (`cardSigning`), and with
   * `key_type_unsupported` for a secp256k1 key (a card signature is ed25519 EdDSA).
   */
  async signCard(name: string, card: Readonly<Record<string, unknown>>): Promise<AgentCardSignatureJson> {
    let prot: string | undefined;
    const signature = await this.#sign('signCard', name, (key, ctx) => {
      if (!this.#cardSigning) throw new KeydError('method_disabled', 'this keyd does not sign cards (a daemon signs them only with KEYD_SIGN_CARDS=1)');
      checkCard(card, key.role, ctx);
      const parts = cardSigningParts(card, key.keyId, ctx, this.#cis8);
      prot = parts.protected;
      return parts.signingInput;
    });
    if (prot === undefined) throw new KeydError('internal', 'signCard produced no protected header');
    return { protected: prot, signature: base64urlEncode(signature) };
  }

  /**
   * An AAuth request signature (aauth.ts): keyd builds the RFC 9421 signature base from the request's
   * typed parts, presenting this key inline (`token` null, enrolment at the AAuth provider) or the
   * given agent token, which must confirm this key. Buyer ed25519 keys only; no policy state; the
   * audit entry's message hash is SHA-256 of the base. Refused, and audited, with `method_disabled`
   * unless the request's authority is one of `aauthAuthorities` (none by default).
   */
  signAAuthRequest(name: string, request: AAuthSigningRequest): Promise<Uint8Array> {
    return this.#sign('signAAuthRequest', name, (key, ctx) => aauthSigningBytes(request, key.secret.publicKey, ctx, this.#aauthAuthorities));
  }

  /**
   * Resyncs a lane from a seller-signed ReceiptV1 (from a corrective 402 or the seller's lane
   * snapshot): verifies the signature against the tab's pinned seller key and sets the lane
   * high-water mark from it. `answered` is the buyer-signed voucher the receipt answers, as the
   * seller keeps it: a lane keyd lost track of in a restore resyncs only with it (its signature must
   * verify under this key, and the receipt must fit it), and with it an earlier receipt can date the
   * lane's previous cycle segment.
   */
  async resyncLane(name: string, receipt: ReceiptV1, signature: Uint8Array, answered?: SignedVoucher): Promise<LaneSyncResult> {
    let result: LaneSyncResult | undefined;
    await this.#run(
      'resyncLane',
      name,
      (_key, ctx) => {
        checkDomain(receipt, ctx, 'receipt');
        if (answered !== undefined) checkDomain(answered.voucher, ctx, 'voucher');
        return encodeReceiptV1(receipt);
      },
      async (key, messageHash) => {
        result = await this.#engine.resync(
          key.keyId,
          receipt,
          signature,
          async (r) => {
            await this.#record({ method: 'resyncLane', ...this.#keyFields(key), messageHash, outcome: 'resynced' });
            return r;
          },
          answered,
        );
      },
    );
    if (result === undefined) throw new KeydError('internal', 'resync produced no result');
    return result;
  }

  /** Stops signing, wipes the seeds held in memory and closes the audit log. */
  async close(): Promise<void> {
    this.#closed = true;
    for (const key of this.#keys.values()) key.secret.destroy();
    await this.#audit.close();
  }

  // -------------------------------------------------------------------------

  #key(name: string): LoadedKey {
    const key = typeof name === 'string' ? this.#keys.get(name) : undefined;
    if (key === undefined) throw new KeydError('unknown_key', `no key named ${JSON.stringify(String(name).slice(0, 64))}`);
    return key;
  }

  /** Refuses unless `publicKey` is one of tab `tabId`'s seller keys (a fresh read decides a miss). */
  async #assertTabSeller(tabId: bigint, publicKey: Uint8Array): Promise<void> {
    const holds = (keys: readonly Uint8Array[]): boolean => keys.some((k) => bytesEqual(k, publicKey));
    let terms = await this.#tabs.tabTerms(tabId);
    if (terms !== null && !holds(terms.sellerKeys)) terms = await this.#tabs.tabTerms(tabId, { fresh: true });
    if (terms === null) throw new KeydError('tab_unknown', `tab ${tabId} does not exist`);
    if (!holds(terms.sellerKeys)) throw new KeydError('not_tab_seller', `tab ${tabId} is not sold under this key`);
  }

  #context(): MessageContext {
    return { genesis: this.#genesis, bureau: this.#bureau, now: this.#now(), maxSkewMs: this.#maxSkewMs };
  }

  #keyFields(key: LoadedKey): Pick<AuditRecord, 'keyName' | 'keyId' | 'keyType'> {
    return { keyName: key.name, keyId: toHex(key.keyIdHash), ...auditKeyType(key) };
  }

  async #record(record: AuditRecord): Promise<void> {
    try {
      await this.#audit.append(record);
    } catch (err) {
      const reason = `appending to the audit log failed (${(err as Error).message})`;
      this.#failure ??= reason;
      this.#reportFailure(this.#failure);
      throw new KeydError('audit_failed', reason);
    }
  }

  /** Tells `onFailure`, once, why keyd stopped signing. */
  #reportFailure(reason: string): void {
    if (this.#failureReported) return;
    this.#failureReported = true;
    try {
      this.#onFailure?.(reason);
    } catch {
      // the listener's own error changes nothing: keyd has stopped signing either way
    }
  }

  async #sign(
    method: SigningMethod,
    name: string,
    preimage: (key: LoadedKey, ctx: MessageContext) => Uint8Array,
    gate?: Gate,
  ): Promise<Uint8Array> {
    let signature: Uint8Array | undefined;
    await this.#run(method, name, preimage, async (key, messageHash, bytes) => {
      const release = async (): Promise<Uint8Array> => {
        const sig = key.secret.sign(bytes);
        await this.#record({ method, ...this.#keyFields(key), messageHash, outcome: 'signed' });
        return sig;
      };
      signature = gate === undefined ? await release() : await gate(key, release);
    });
    if (signature === undefined) throw new KeydError('internal', `${method} produced no signature`);
    return signature;
  }

  /** Key lookup, role and health checks, message checks, then `act`; refusals are audited. */
  async #run(
    method: SigningMethod,
    name: string,
    preimage: (key: LoadedKey, ctx: MessageContext) => Uint8Array,
    act: (key: LoadedKey, messageHash: string, bytes: Uint8Array) => Promise<void>,
  ): Promise<void> {
    if (this.#closed) throw new KeydError('unavailable', 'keyd is closed');
    let key: LoadedKey | undefined;
    let messageHash: string | null = null;
    try {
      key = this.#key(name);
      assertRoleAllowed(method, key.role, key.name);
      assertKeyTypeAllowed(method, key.secret.keyType, key.name);
      const failure = this.#failure ?? this.#engine.failure;
      if (failure !== null) throw new KeydError('persist_failed', `keyd stopped signing: ${failure}; restart it`);
      let bytes: Uint8Array;
      try {
        bytes = preimage(key, this.#context());
      } catch (err) {
        if (err instanceof CodecError) throw new KeydError('invalid_message', err.message);
        throw err;
      }
      messageHash = toHex(sha256(bytes));
      await act(key, messageHash, bytes);
    } catch (err) {
      const error = err instanceof KeydError ? err : new KeydError('internal', (err as Error).message ?? String(err));
      if (error.code !== 'audit_failed') {
        await this.#record({
          method,
          keyName: key?.name ?? (typeof name === 'string' && KEY_NAME_RE.test(name) ? name : null),
          keyId: key === undefined ? null : toHex(key.keyIdHash),
          ...(key === undefined ? {} : auditKeyType(key)),
          messageHash,
          outcome: 'refused',
          error: error.code,
        });
      }
      throw error;
    }
  }
}

/** The audit `keyType` of a key: `secp256k1` for an EVM key; absent for an ed25519 key (entries as before). */
function auditKeyType(key: LoadedKey): Pick<AuditRecord, 'keyType'> {
  return key.secret.keyType === 'secp256k1' ? { keyType: 'secp256k1' } : {};
}

function mib(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

/** Warnings for a state or audit log past {@link STORAGE_WARN_FRACTION} of the size keyd reads at startup. */
function storageWarnings(s: KeydStorage): string[] {
  const out: string[] = [];
  if (s.stateBytes !== null && s.stateBytes >= s.stateMaxBytes * STORAGE_WARN_FRACTION) {
    out.push(
      `the policy state is ${mib(s.stateBytes)} (${s.tabs} tabs), over half of the ${mib(s.stateMaxBytes)} keyd reads at startup; ` +
        'the daemon drops tabs that are Closed on chain from it daily, and tabs still open stay until they close',
    );
  }
  if (s.auditBytes !== null && s.auditBytes >= s.auditMaxBytes * STORAGE_WARN_FRACTION) {
    out.push(
      `the audit log is ${mib(s.auditBytes)}, over half of the ${mib(s.auditMaxBytes)} keyd reads at startup; ` +
        `restart keyd before it reaches the cap: at startup keyd seals a log of ${mib(AUDIT_ROTATE_BYTES)} or more into a segment beside it and begins a new one`,
    );
  }
  return out;
}
