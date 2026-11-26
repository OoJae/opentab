/**
 * KeydCore: the one implementation of keyd's typed signing API. In-process signers call it
 * directly and the daemon calls it per RPC, so both apply the same role checks, message checks,
 * voucher policy, persistence and audit.
 *
 * Order for every signature: find the key, check its role, check the message, (for vouchers and
 * closes) apply the policy and durably commit, sign, append the audit entry (fsynced), return.
 * Refusals are audited too. If persisting or auditing fails, keyd stops signing until restarted.
 */
import {
  acceptSigningBytes,
  type AgentCardSignatureJson,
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
  type HandshakeHello,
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
import type { AuditHead, AuditRecord, AuditSink } from './audit/log.js';
import { cardSigningParts, checkCard } from './card.js';
import { KeydError } from './errors.js';
import { KEY_NAME_RE, type KeyInfo, keyInfo, type LoadedKey } from './keys/key.js';
import { type LaneSyncResult, PolicyEngine } from './policy/engine.js';
import type { StateStore } from './policy/store.js';
import type { TabDirectory } from './policy/tabs.js';
import { assertRoleAllowed, type SigningMethod } from './roles.js';
import type { VoucherPolicy } from './signer.js';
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
  type MessageContext,
} from './validate.js';

export const KEYD_VERSION = 'opentab-keyd/1';
/** Default allowed distance between a message time and keyd's clock (tab-gate uses ±120 s). */
export const DEFAULT_MAX_SKEW_MS = 120_000;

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
  #failure: string | null = null;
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
  }

  /** Loads the policy state (detecting a restore) and records a `started` audit entry. */
  static async open(opts: KeydCoreOptions): Promise<KeydCore> {
    if (new Set(opts.keys.map((k) => k.name)).size !== opts.keys.length) {
      throw new KeydError('key_file_invalid', 'key names must be unique');
    }
    const now = opts.now ?? Date.now;
    const engine = await PolicyEngine.open({
      store: opts.store,
      tabs: opts.tabs,
      bureau: opts.bureau,
      now,
      maxSkewMs: opts.maxSkewMs ?? DEFAULT_MAX_SKEW_MS,
      maxPricePerCall: opts.maxPricePerCall,
      requireOnChainLimit: opts.requireOnChainLimit,
    });
    const core = new KeydCore(opts, engine);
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
      resyncLane: (name, r, sig) => this.resyncLane(name, r, sig),
    };
  }

  /** Public identity of a key. */
  identity(name: string): KeyInfo {
    return keyInfo(this.#key(name));
  }

  status(): KeydStatus {
    return {
      version: KEYD_VERSION,
      keys: [...this.#keys.values()].map(keyInfo),
      restored: this.#engine.restoredAt !== null,
      restoredAt: this.#engine.restoredAt,
      restoreReason: this.#engine.restoreReason,
      unsyncedLanes: this.#engine.unsyncedLanes(),
      audit: this.#audit.head(),
      failure: this.#failure ?? this.#engine.failure,
    };
  }

  signHello(name: string, hello: HandshakeHello): Promise<Uint8Array> {
    return this.#sign('signHello', name, (key, ctx) => {
      return helloSigningBytes(checkHello(hello, key.secret.publicKey, ctx));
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
      (key, release) => this.#engine.voucher(key.secret.publicKey, voucher, policy, release),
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
      (key, release) => this.#engine.close(key.secret.publicKey, close, release),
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
      checkAttestation(attestation, ctx, key.role === 'ci-attestor', this.#ciOwners);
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
   * with `method_disabled` when this keyd does not serve card signing (`cardSigning`).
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
   * Resyncs a lane from a seller-signed ReceiptV1 (from a corrective 402): verifies the signature
   * against the tab's pinned seller key and sets the lane high-water mark from it.
   */
  async resyncLane(name: string, receipt: ReceiptV1, signature: Uint8Array): Promise<LaneSyncResult> {
    let result: LaneSyncResult | undefined;
    await this.#run(
      'resyncLane',
      name,
      (_key, ctx) => {
        checkDomain(receipt, ctx, 'receipt');
        return encodeReceiptV1(receipt);
      },
      async (key, messageHash) => {
        result = await this.#engine.resync(key.secret.publicKey, receipt, signature, async (r) => {
          await this.#record({ method: 'resyncLane', ...this.#keyFields(key), messageHash, outcome: 'resynced' });
          return r;
        });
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

  #keyFields(key: LoadedKey): Pick<AuditRecord, 'keyName' | 'keyId'> {
    return { keyName: key.name, keyId: toHex(key.keyIdHash) };
  }

  async #record(record: AuditRecord): Promise<void> {
    try {
      await this.#audit.append(record);
    } catch (err) {
      this.#failure = `appending to the audit log failed (${(err as Error).message})`;
      throw new KeydError('audit_failed', this.#failure);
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
          messageHash,
          outcome: 'refused',
          error: error.code,
        });
      }
      throw error;
    }
  }
}
