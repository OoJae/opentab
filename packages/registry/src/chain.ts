/**
 * Direct chain reads of the CIS-8004 and CIS-8 registries through gRPC `InvokeInstance`
 * (web-sdk `invokeContract`), with hand-serialized parameters and strict parsers, plus
 * `getAccountInfo` credential evidence. Read-only: nothing here sends a transaction.
 */
import {
  AccountAddress,
  BlockHash,
  ContractAddress,
  Energy,
  isKnown,
  Parameter,
  ReceiveName,
  RejectReasonTag,
  ReturnValue,
} from '@concordium/web-sdk';
import { accountEvidenceFromInfo, type AccountEvidence } from './accountEvidence.js';
import { accountFromBase58, isAccountAlias } from './address.js';
import { toHex } from './bytes.js';
import {
  isKeyBoundTo,
  parseOwnerOfKeyResponse,
  serializeExternalKeyId,
  type Cis8Registration,
  type ExternalKeyId,
} from './cis8.js';
import {
  parseAgentOfResponse,
  parseGetAgentWalletNonceResponse,
  parseGetAgentWalletResponse,
  parseGetMetadataResponse,
  serializeAgentTokenId,
  serializeExternalReference,
  serializeGetMetadataParam,
  type AgentView,
  type ExternalReference,
} from './cis8004.js';
import { CIS8, CIS8004, type RegistryContract } from './constants.js';
import { RegistryInvokeError, RegistryParseError } from './errors.js';
import { assertTestnet, type RegistryGrpcClient } from './grpc.js';
import { assertRegistryModules, type ModuleRefReport } from './moduleRefs.js';

/** CIS-8004 `AgentNotFound` (cis-8004.rst). The live module answers None instead, but accept both. */
const AGENT_NOT_FOUND = -7200;

export type ModuleCheckMode = 'cached' | 'always' | 'off';

export interface RegistryReaderOptions {
  readonly cis8004?: RegistryContract;
  readonly cis8?: RegistryContract;
  /**
   * Verify both registries' module refs before reading: `cached` (default) checks at most once per
   * `moduleCheckTtlMs` per block, `always` checks before every read, `off` never checks.
   */
  readonly moduleCheck?: ModuleCheckMode;
  readonly moduleCheckTtlMs?: number;
  /** Energy ceiling for each `InvokeInstance`. Default 100 000 NRG (agentOf uses about 600). */
  readonly energy?: bigint;
  readonly now?: () => number;
}

export interface ReadOptions {
  /** Read the state at the end of this block (hex). Default: last finalized block. */
  readonly blockHash?: string;
}

export class RegistryReader {
  readonly client: RegistryGrpcClient;
  readonly cis8004: RegistryContract;
  readonly cis8: RegistryContract;
  readonly #moduleCheck: ModuleCheckMode;
  readonly #ttl: number;
  readonly #energy: bigint;
  readonly #now: () => number;
  /** blockHash (or 'latest') -> time the module check last passed. */
  readonly #checked = new Map<string, number>();

  constructor(client: RegistryGrpcClient, opts: RegistryReaderOptions = {}) {
    this.client = client;
    this.cis8004 = opts.cis8004 ?? CIS8004;
    this.cis8 = opts.cis8 ?? CIS8;
    this.#moduleCheck = opts.moduleCheck ?? 'cached';
    this.#ttl = opts.moduleCheckTtlMs ?? 60_000;
    this.#energy = opts.energy ?? 100_000n;
    this.#now = opts.now ?? Date.now;
  }

  /** Fail unless the node is on testnet. */
  async assertTestnet(): Promise<void> {
    await assertTestnet(this.client);
  }

  /** Check both registries against the pinned module refs; throws `RegistryChangedError`. */
  async assertModules(opts: ReadOptions = {}): Promise<ModuleRefReport> {
    const report = await assertRegistryModules(this.client, { cis8004: this.cis8004, cis8: this.cis8 }, opts.blockHash);
    this.#markChecked(opts.blockHash);
    return report;
  }

  #markChecked(blockHash: string | undefined): void {
    const key = blockHash ?? 'latest';
    this.#checked.delete(key);
    this.#checked.set(key, this.#now());
    while (this.#checked.size > 64) {
      const oldest = this.#checked.keys().next().value;
      if (oldest === undefined) break;
      this.#checked.delete(oldest);
    }
  }

  async #ensureModules(blockHash: string | undefined): Promise<void> {
    if (this.#moduleCheck === 'off') return;
    if (this.#moduleCheck === 'cached') {
      const at = this.#checked.get(blockHash ?? 'latest');
      if (at !== undefined && this.#now() - at < this.#ttl) return;
    }
    await this.assertModules(blockHash === undefined ? {} : { blockHash });
  }

  /** Invoke a registry entrypoint and return the raw return value bytes. */
  async invokeRaw(contract: RegistryContract, entrypoint: string, parameter: Uint8Array, opts: ReadOptions = {}): Promise<Uint8Array> {
    await this.#ensureModules(opts.blockHash);
    const method = `${contract.contractName}.${entrypoint}`;
    const res = await this.client.invokeContract(
      {
        contract: ContractAddress.create(contract.address.index, contract.address.subindex),
        method: ReceiveName.fromString(method),
        parameter: Parameter.fromHexString(toHex(parameter)),
        energy: Energy.create(this.#energy),
      },
      opts.blockHash === undefined ? undefined : BlockHash.fromHexString(opts.blockHash),
    );
    if (res.tag === 'failure') {
      const reason = res.reason;
      if (isKnown(reason) && reason.tag === RejectReasonTag.RejectedReceive) {
        throw new RegistryInvokeError(method, `rejected with code ${reason.rejectReason}`, reason.rejectReason);
      }
      throw new RegistryInvokeError(method, `invocation failed (${isKnown(reason) ? reason.tag : 'unknown reason'})`);
    }
    if (res.returnValue === undefined) throw new RegistryParseError(`${method}: no return value`);
    return Uint8Array.from(ReturnValue.toBuffer(res.returnValue));
  }

  async #agentRead<T>(entrypoint: string, parameter: Uint8Array, opts: ReadOptions, parse: (b: Uint8Array) => T): Promise<T | null> {
    let bytes: Uint8Array;
    try {
      bytes = await this.invokeRaw(this.cis8004, entrypoint, parameter, opts);
    } catch (e) {
      if (e instanceof RegistryInvokeError && e.rejectCode === AGENT_NOT_FOUND) return null;
      throw e;
    }
    return parse(bytes);
  }

  /** `agentOf(token_id)`; `null` when no agent has that id. */
  agentOf(tokenId: bigint | number | string, opts: ReadOptions = {}): Promise<AgentView | null> {
    return this.#agentRead('agentOf', serializeAgentTokenId(tokenId), opts, (b) => parseAgentOfResponse(b, tokenId));
  }

  /** `agentByExternalReference(ref)`; `null` when no active agent holds it. */
  agentByExternalReference(ref: ExternalReference, opts: ReadOptions = {}): Promise<AgentView | null> {
    return this.#agentRead('agentByExternalReference', serializeExternalReference(ref), opts, (b) => parseAgentOfResponse(b));
  }

  /** `getAgentWallet(token_id)`: the payment account, or `null` (unset, or no such agent). */
  getAgentWallet(tokenId: bigint | number | string, opts: ReadOptions = {}): Promise<string | null> {
    return this.#agentRead('getAgentWallet', serializeAgentTokenId(tokenId), opts, parseGetAgentWalletResponse);
  }

  /** `getAgentWalletNonce(token_id)`; `null` when there is no such agent. */
  getAgentWalletNonce(tokenId: bigint | number | string, opts: ReadOptions = {}): Promise<bigint | null> {
    return this.#agentRead('getAgentWalletNonce', serializeAgentTokenId(tokenId), opts, parseGetAgentWalletNonceResponse);
  }

  /** `getMetadata(token_id, key)`: the value as lowercase hex, or `null`. */
  getMetadata(tokenId: bigint | number | string, key: string, opts: ReadOptions = {}): Promise<string | null> {
    return this.#agentRead('getMetadata', serializeGetMetadataParam(tokenId, key), opts, parseGetMetadataResponse);
  }

  /**
   * CIS-8 `ownerOfKey(key)`, as stored. The registration may be Revoked, and its key may be a
   * canonical form of `key` (secp256k1); use {@link RegistryReader.isKeyBoundTo} for decisions.
   */
  async ownerOfKey(key: ExternalKeyId, opts: ReadOptions = {}): Promise<Cis8Registration | null> {
    const bytes = await this.invokeRaw(this.cis8, 'ownerOfKey', serializeExternalKeyId(key), opts);
    return parseOwnerOfKeyResponse(bytes);
  }

  /** Spec §3.4 displacement check, read live. */
  async isKeyBoundTo(owner: string, pinned: ExternalKeyId, opts: ReadOptions = {}): Promise<boolean> {
    return isKeyBoundTo(await this.ownerOfKey(pinned, opts), owner, pinned);
  }

  /** Credential evidence for an account (see accountEvidence.ts). */
  async accountEvidence(address: string, opts: ReadOptions = {}): Promise<AccountEvidence> {
    accountFromBase58(address);
    const info = await this.client.getAccountInfo(
      AccountAddress.fromBase58(address),
      opts.blockHash === undefined ? undefined : BlockHash.fromHexString(opts.blockHash),
    );
    const evidence = accountEvidenceFromInfo(info);
    if (evidence.address !== address) {
      // The node resolves aliases to the canonical address; report the canonical one but never
      // silently accept a different account.
      if (!isAccountAlias(evidence.address, address)) {
        throw new RegistryParseError(`getAccountInfo returned ${evidence.address} for ${address}`);
      }
    }
    return evidence;
  }
}
