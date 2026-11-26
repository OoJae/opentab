/**
 * Default adapters over the live chain: gRPC `InvokeInstance` reads of CIS-8004, CIS-8 and
 * tab_bureau (parsed strictly with @opentab/codec), the pinned-module check, card fetches through
 * the SSRF-safe fetch of @opentab/registry, local badge recomputation and account credentials.
 * Read-only: nothing here sends a transaction.
 */
import {
  ContractAddress as SdkContractAddress,
  Energy,
  isKnown,
  Parameter,
  ReceiveName,
  RejectReasonTag,
  ReturnValue,
} from '@concordium/web-sdk';
import {
  BUREAU_CONTRACT_NAME,
  bytesEqual,
  type ContractAddress,
  decodeAgentOfResult,
  decodeLineOfResult,
  decodeOwnerOfKeyResult,
  decodeSellerOfResult,
  decodeStandingOfResult,
  encodeAgentOfParams,
  encodeLineOfParams,
  encodeOwnerOfKeyParams,
  encodeSellerOfParams,
  encodeStandingOfParams,
  fromUtf8,
  sha256,
  toHex,
} from '@opentab/codec';
import {
  accountToBase58,
  type CardFetch,
  checkRegistryModules,
  fetchAgentCard,
  PINNED_REGISTRIES,
  type PinnedRegistries,
  fromCodecRegistration,
  recomputeBadge,
  RegistryReader,
  type RegistryGrpcClient,
  type SafeFetchOptions,
  verifyCardSignature,
} from '@opentab/registry';
import { memoizeByKey } from '../cache.js';
import type { BadgeVerifier, CardSignatureStatus, CardSource, CredentialSource, HandshakeChain, VerifiedCard } from '../ports.js';

/** CIS-8004 `AgentNotFound` (cis-8004.rst). The live module answers None instead; both mean "no agent". */
const AGENT_NOT_FOUND = -7200;

/** A contract rejected a view call. */
export class ViewRejectedError extends Error {
  override readonly name = 'ViewRejectedError';
  readonly rejectCode: number | undefined;

  constructor(method: string, rejectCode?: number) {
    super(`${method} was rejected${rejectCode === undefined ? '' : ` with code ${rejectCode}`}`);
    this.rejectCode = rejectCode;
  }
}

export interface RegistryChainOptions {
  readonly client: RegistryGrpcClient;
  /** The tab_bureau instance. */
  readonly bureau: ContractAddress;
  /** Registry instances and pinned module refs. Default: testnet. */
  readonly registries?: PinnedRegistries;
  /** Energy ceiling per view call. Default 100 000 NRG. */
  readonly energy?: bigint;
  /** How long a passed module check is trusted. Default 60 s; a failure is never cached. */
  readonly moduleCheckTtlMs?: number;
  readonly now?: () => number;
}

/** Invokes `<contractName>.<entrypoint>` on the last finalized block and returns the raw return value. */
async function invokeView(
  client: RegistryGrpcClient,
  address: { readonly index: bigint; readonly subindex: bigint },
  contractName: string,
  entrypoint: string,
  parameter: Uint8Array,
  energy: bigint,
): Promise<Uint8Array> {
  const method = `${contractName}.${entrypoint}`;
  const res = await client.invokeContract({
    contract: SdkContractAddress.create(address.index, address.subindex),
    method: ReceiveName.fromString(method),
    parameter: Parameter.fromHexString(toHex(parameter)),
    energy: Energy.create(energy),
  });
  if (res.tag === 'failure') {
    const reason = res.reason;
    throw new ViewRejectedError(method, isKnown(reason) && reason.tag === RejectReasonTag.RejectedReceive ? reason.rejectReason : undefined);
  }
  if (res.returnValue === undefined) throw new Error(`${method}: no return value`);
  return Uint8Array.from(ReturnValue.toBuffer(res.returnValue));
}

/** {@link HandshakeChain} over gRPC. Every read is live except the module check (see `moduleCheckTtlMs`). */
export function registryChain(options: RegistryChainOptions): HandshakeChain {
  const { client, bureau } = options;
  const pins = options.registries ?? PINNED_REGISTRIES;
  const energy = options.energy ?? 100_000n;
  const ttl = options.moduleCheckTtlMs ?? 60_000;
  const now = options.now ?? Date.now;
  const view = (address: { index: bigint; subindex: bigint }, name: string, entrypoint: string, param: Uint8Array) =>
    invokeView(client, address, name, entrypoint, param, energy);
  const bureauView = (entrypoint: string, param: Uint8Array) => view(bureau, BUREAU_CONTRACT_NAME, entrypoint, param);
  let modulesOkUntil = 0;

  return {
    async agentOf(tokenId) {
      try {
        return decodeAgentOfResult(await view(pins.cis8004.address, pins.cis8004.contractName, 'agentOf', encodeAgentOfParams(tokenId)), tokenId);
      } catch (e) {
        if (e instanceof ViewRejectedError && e.rejectCode === AGENT_NOT_FOUND) return null;
        throw e;
      }
    },
    async ownerOfKey(key) {
      return decodeOwnerOfKeyResult(await view(pins.cis8.address, pins.cis8.contractName, 'ownerOfKey', encodeOwnerOfKeyParams(key)));
    },
    async lineOf(lineId) {
      return decodeLineOfResult(await bureauView('lineOf', encodeLineOfParams(lineId)));
    },
    async sellerOf(tokenId) {
      return decodeSellerOfResult(await bureauView('sellerOf', encodeSellerOfParams(tokenId)));
    },
    async standingOf(key) {
      return decodeStandingOfResult(await bureauView('standingOf', encodeStandingOfParams(key)));
    },
    async registryModulesOk() {
      if (now() < modulesOkUntil) return true;
      const report = await checkRegistryModules(client, pins);
      if (report.ok) modulesOkUntil = now() + ttl;
      return report.ok;
    },
  };
}

export interface CacheOptions {
  /** Default 5 minutes. */
  readonly ttlMs?: number;
  /** Default 1 000 entries. */
  readonly maxEntries?: number;
  readonly now?: () => number;
}

export interface CardSourceOptions extends CacheOptions {
  /** SSRF-safe fetch options (size cap, deadline; test-only allow-list). */
  readonly fetch?: SafeFetchOptions;
}

/**
 * Fetches a card with the SSRF-safe fetch, and throws when it could not be fetched (an HTTP error, a
 * timeout, a DNS failure: often transient). A thrown load is never cached (cache.ts), so the next
 * call fetches again; an answer computed from a failed fetch would be cached for the whole TTL.
 */
async function fetchCardOrThrow(uri: string, fetch: SafeFetchOptions | undefined): Promise<CardFetch & { readonly body: Uint8Array }> {
  const card = await fetchAgentCard(uri, fetch);
  if (!card.ok || card.body === undefined) throw new Error(`card fetch failed: ${card.error ?? 'unknown error'}`);
  return { ...card, body: card.body };
}

/**
 * A card's signature (spec §2.12) through @opentab/registry's verifier: the key an OpenTab
 * signature's kid names must be bound, Active, to the agent's owner in CIS-8. Signatures by keys
 * outside CIS-8 are not checked (`unverifiable` when there are only those). A CIS-8 read that fails
 * throws, so the card is answered as unavailable and read again next time.
 */
async function cardSignature(chain: Pick<HandshakeChain, 'ownerOfKey'>, json: unknown, owner: Uint8Array): Promise<CardSignatureStatus> {
  const verdict = await verifyCardSignature(json, { owner, ownerOfKey: async (key) => fromCodecRegistration(await chain.ownerOfKey(key)) });
  if (verdict.status !== 'invalid') return { status: verdict.status };
  return { status: 'invalid', reason: verdict.problems.map((p) => `${p.index < 0 ? 'signatures' : `signature ${p.index}`}: ${p.code}`).join('; ') };
}

/**
 * Reads `agent_uri` and `metadata_hash` from the chain, fetches the card with the SSRF-safe fetch
 * and returns it only when SHA-256 of its bytes equals `metadata_hash`, with its signature checked
 * when it carries one. Results are cached; a card that could not be fetched (or whose signer's
 * CIS-8 binding could not be read) throws and is not.
 */
export function registryCardSource(chain: Pick<HandshakeChain, 'agentOf' | 'ownerOfKey'>, options: CardSourceOptions = {}): CardSource {
  const load = async (tokenId: bigint): Promise<VerifiedCard | null> => {
    const agent = await chain.agentOf(tokenId);
    if (agent === null || agent.agentUri === null || agent.metadataHash === null) return null;
    const card = await fetchCardOrThrow(agent.agentUri, options.fetch);
    if (!bytesEqual(sha256(card.body), agent.metadataHash)) return null;
    let json: unknown;
    try {
      json = JSON.parse(fromUtf8(card.body)) as unknown;
    } catch {
      return null;
    }
    return { tokenId, json, signature: await cardSignature(chain, json, agent.ownerAccount) };
  };
  return { verifiedCard: memoizeByKey(load, String, options.ttlMs ?? 300_000, options.maxEntries ?? 1_000, options.now) };
}

/**
 * Local badge recomputation with @opentab/registry (`badgeValid` of its verdict). Verdicts are
 * cached. A card that could not be fetched throws instead of evaluating to an invalid badge
 * (`recomputeBadge` alone would answer `card not fetched`), so one failed fetch is neither cached
 * as an invalid badge nor reported as one: the caller answers it as unavailable, and the next
 * call fetches again.
 */
export function registryBadgeVerifier(
  reader: Pick<RegistryReader, 'agentOf'>,
  options: CardSourceOptions = {},
): BadgeVerifier {
  const fetchCard = (uri: string): Promise<CardFetch> => fetchCardOrThrow(uri, options.fetch);
  const load = async (tokenId: bigint) => {
    const verdict = await recomputeBadge(reader, tokenId, { fetchCard });
    return { valid: verdict.badgeValid, issues: verdict.issues };
  };
  return { verifyBadge: memoizeByKey(load, String, options.ttlMs ?? 300_000, options.maxEntries ?? 1_000, options.now) };
}

/** First millisecond after a credential's `validTo` month (`YYYYMM`, UTC). */
export function yearMonthExpiryMs(yearMonth: string): bigint {
  const m = /^([0-9]{4})(0[1-9]|1[0-2])$/.exec(yearMonth);
  if (m === null) throw new RangeError(`not a YYYYMM value: ${yearMonth}`);
  return BigInt(Date.UTC(Number(m[1]), Number(m[2]), 1));
}

/**
 * Credential expiries from `getAccountInfo`. Results are cached per account like cards and badges:
 * an existing credential's `validTo` never changes, so a cached answer is stale only when the
 * owner adds or removes a credential within the TTL.
 */
export function registryCredentialSource(reader: Pick<RegistryReader, 'accountEvidence'>, options: CacheOptions = {}): CredentialSource {
  const load = async (account: Uint8Array): Promise<readonly bigint[]> => {
    const evidence = await reader.accountEvidence(accountToBase58(account));
    return evidence.credentials.map((c) => yearMonthExpiryMs(c.policy.validTo));
  };
  return { credentialExpiries: memoizeByKey(load, toHex, options.ttlMs ?? 300_000, options.maxEntries ?? 1_000, options.now) };
}

export interface RegistryAdapters {
  readonly chain: HandshakeChain;
  readonly cards: CardSource;
  readonly badges: BadgeVerifier;
  readonly credentials: CredentialSource;
}

/** All default adapters over one gRPC client. */
export function registryAdapters(options: RegistryChainOptions & { readonly cache?: CardSourceOptions }): RegistryAdapters {
  const chain = registryChain(options);
  const pins = options.registries ?? PINNED_REGISTRIES;
  const reader = new RegistryReader(options.client, {
    cis8004: pins.cis8004,
    cis8: pins.cis8,
    moduleCheck: 'off',
    ...(options.energy === undefined ? {} : { energy: options.energy }),
  });
  const cache = options.cache ?? {};
  return {
    chain,
    cards: registryCardSource(chain, cache),
    badges: registryBadgeVerifier(reader, cache),
    credentials: registryCredentialSource(reader, cache),
  };
}
