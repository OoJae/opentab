/**
 * Decoded codec events → the API's flat `data` records (decimal strings, lowercase hex, base58
 * accounts, ISO times, "true"/"false"), and the kind mappings the API exposes.
 */
import {
  accountAddressToBase58,
  type BureauEvent,
  type Cis2Address,
  type Cis8004Event,
  type Cis8Event,
  type ExternalKeyId,
  type ExternalReference,
  PARAMS_CHANGED_WHAT,
  toHex,
} from '@opentab/codec';
import type { AgentEventKind } from '@opentab/indexer-client';

export type EventData = Record<string, string | null>;

/** ISO-8601 UTC from milliseconds. */
export function iso(ms: bigint | number): string {
  return new Date(Number(ms)).toISOString();
}

export const account = (bytes: Uint8Array): string => accountAddressToBase58(bytes);
const optAccount = (bytes: Uint8Array | null): string | null => (bytes === null ? null : account(bytes));
const optHex = (bytes: Uint8Array | null): string | null => (bytes === null ? null : toHex(bytes));

function cis2Address(a: Cis2Address): string {
  return a.kind === 'account' ? account(a.address) : `<${a.address.index},${a.address.subindex}>`;
}

/** Flat fields of an ExternalKeyId, prefixed. */
export function keyFields(prefix: string, key: ExternalKeyId | null): EventData {
  return {
    [`${prefix}Namespace`]: key?.namespace ?? null,
    [`${prefix}KeyType`]: key?.keyType ?? null,
    [`${prefix}Key`]: key === null ? null : toHex(key.publicKey),
  };
}

function externalReference(ref: ExternalReference | null): EventData {
  return {
    ...keyFields('external', ref?.key ?? null),
    externalContract: ref === null ? null : `<${ref.contract.index},${ref.contract.subindex}>`,
  };
}

export function cis8004Data(e: Cis8004Event): EventData {
  switch (e.type) {
    case 'Registered':
      return {
        tokenId: e.tokenId.toString(),
        owner: account(e.ownerAccount),
        agentUri: e.agentUri,
        metadataHash: optHex(e.metadataHash),
        ...externalReference(e.externalReference),
        registeredAt: iso(e.registeredAt),
      };
    case 'URIUpdated':
      return { tokenId: e.tokenId.toString(), agentUri: e.agentUri, metadataHash: optHex(e.metadataHash), updatedAt: iso(e.updatedAt) };
    case 'ExternalReferenceSet':
      return { tokenId: e.tokenId.toString(), field: 'externalReference', ...externalReference(e.externalReference), updatedAt: iso(e.updatedAt) };
    case 'MetadataSet':
      return { tokenId: e.tokenId.toString(), field: 'metadata', key: e.key, value: toHex(e.value), updatedAt: iso(e.updatedAt) };
    case 'Revoked':
      return { tokenId: e.tokenId.toString(), owner: account(e.ownerAccount), reason: e.reason, revokedAt: iso(e.revokedAt) };
    case 'AgentWalletSet':
      return { tokenId: e.tokenId.toString(), wallet: optAccount(e.newWallet), updatedAt: iso(e.updatedAt) };
    case 'AdminTransferred':
      return { previous: optAccount(e.previous), next: optAccount(e.next), updatedAt: iso(e.updatedAt) };
    case 'ExternalRegistriesUpdated':
      return {
        previousCis8Contract: `<${e.previousCis8Contract.index},${e.previousCis8Contract.subindex}>`,
        newCis8Contract: `<${e.newCis8Contract.index},${e.newCis8Contract.subindex}>`,
      };
    case 'TokenMetadata':
      return { tokenId: e.tokenId.toString(), url: e.url, hash: optHex(e.hash) };
    case 'UpdateOperator':
      return { update: e.update, owner: cis2Address(e.owner), operator: cis2Address(e.operator) };
    case 'Burn':
    case 'Mint':
      return { tokenId: e.tokenId.toString(), amount: e.amount.toString(), owner: cis2Address(e.owner) };
    case 'Transfer':
      return { tokenId: e.tokenId.toString(), amount: e.amount.toString(), from: cis2Address(e.from), to: cis2Address(e.to) };
  }
}

/** The CIS-8004 token an event is about, if any. */
export function cis8004Token(e: Cis8004Event): bigint | null {
  return 'tokenId' in e ? e.tokenId : null;
}

export function cis8Data(e: Cis8Event): EventData {
  switch (e.type) {
    case 'ExternalKeyRegistered':
      return {
        owner: account(e.owner),
        ...keyFields('external', e.externalKey),
        proofScheme: e.proofScheme,
        metadata: JSON.stringify(e.metadata.map((m) => [m.key, m.value])),
      };
    case 'ExternalKeyRevoked':
      return { owner: account(e.owner), ...keyFields('external', e.externalKey) };
    case 'UpdateMetadata':
      return { ...keyFields('external', e.externalKey), metadata: JSON.stringify(e.metadata.map((m) => [m.key, m.value])) };
    case 'Upgraded':
      // Logged by `upgrade` in the CIS-8 modules before the pinned one; it names no key.
      return { newModule: toHex(e.newModule), upgradedAt: iso(e.upgradedAt) };
    case 'AdminTransferred':
      return { previous: optAccount(e.previous), next: optAccount(e.next), updatedAt: iso(e.updatedAt) };
  }
}

/**
 * The ExternalKeyId a CIS-8 event is about, if any, in the form the registry stores it under: the
 * live CIS-8 keeps a secp256k1 key compressed, so a key logged as `secp256k1-uncompressed`
 * (`0x04 || X || Y`) is the `secp256k1-compressed` key `(0x02 | parity of Y) || X`. Its
 * `ownerOfKey` and `view` answer that form, the keys registered uncompressed under earlier modules
 * were converted to it by the migration at 46,650,578 (which logged no event), and the index keys
 * its projections by it. The event's own data keeps the key as logged.
 */
export function cis8Key(e: Cis8Event): ExternalKeyId | null {
  return 'externalKey' in e ? canonicalCis8Key(e.externalKey) : null;
}

/** `k` in the form the live CIS-8 stores it under (see {@link cis8Key}). */
export function canonicalCis8Key(k: ExternalKeyId): ExternalKeyId {
  const p = k.publicKey;
  if (k.keyType !== 'secp256k1-uncompressed' || p.length !== 65 || p[0] !== 0x04) return k;
  const compressed = new Uint8Array(33);
  compressed[0] = 0x02 | ((p[64] as number) & 1);
  compressed.set(p.subarray(1, 33), 1);
  return { namespace: k.namespace, keyType: 'secp256k1-compressed', publicKey: compressed };
}

const WHAT_NAMES = new Map<number, string>(Object.entries(PARAMS_CHANGED_WHAT).map(([name, code]) => [code, name]));

export function bureauData(e: BureauEvent): EventData {
  switch (e.type) {
    case 'SellerRegistered':
      return { sellerToken: e.tokenId.toString(), policyHash: toHex(e.policyHash) };
    case 'LineOpened':
      return { lineId: e.lineId.toString(), commitment: toHex(e.commitment) };
    case 'TabOpened':
      return { tabId: e.tabId.toString(), lineId: e.lineId.toString(), sellerToken: e.sellerToken.toString() };
    case 'TabSettled':
      return { tabId: e.tabId.toString(), cycle: e.cycle.toString(), onTime: String(e.onTime), acked: String(e.acked) };
    case 'CapStepped':
      return { lineId: e.lineId.toString(), k: e.k.toString() };
    case 'DefaultReported':
      return { tabId: e.tabId.toString(), evidenceHash: toHex(e.evidenceHash) };
    case 'DefaultCured':
    case 'TabClosed':
      return { tabId: e.tabId.toString() };
    case 'LineClosed':
      return { lineId: e.lineId.toString() };
    case 'FlagCleared':
      return { evidenceHash: toHex(e.evidenceHash) };
    case 'ParamsChanged':
      return { what: e.what.toString(), whatName: WHAT_NAMES.get(e.what) ?? null };
  }
}

const AGENT_KINDS: Readonly<Record<string, AgentEventKind>> = {
  Registered: 'registered',
  URIUpdated: 'uriChanged',
  AgentWalletSet: 'walletChanged',
  MetadataSet: 'metadataChanged',
  ExternalReferenceSet: 'metadataChanged',
  Transfer: 'transferred',
  Revoked: 'revoked',
};

/** The API kind of a CIS-8004 event, or null for events that are not part of an agent's history. */
export function agentKindOf(codecKind: string): AgentEventKind | null {
  return AGENT_KINDS[codecKind] ?? null;
}

const CIS8_STREAM_KINDS: Readonly<Record<string, 'registered' | 'revoked' | 'metadataUpdated'>> = {
  ExternalKeyRegistered: 'registered',
  ExternalKeyRevoked: 'revoked',
  UpdateMetadata: 'metadataUpdated',
};

export function cis8StreamKindOf(codecKind: string): 'registered' | 'revoked' | 'metadataUpdated' | null {
  return CIS8_STREAM_KINDS[codecKind] ?? null;
}
