/**
 * Logged events of the live CIS-8004 and CIS-8 testnet modules.
 *
 * Layouts come from the modules' embedded event schemas and were checked against real
 * testnet events. They differ from the .rst standards: CIS-8004 events 240-245 end with a
 * timestamp (`registered_at`, `updated_at` or `revoked_at`), and CIS-8 `ExternalKeyRegistered`
 * (231) also carries `proof_scheme` and the metadata, while `UpdateMetadata` (233) has no owner.
 *
 * CIS-8 `Upgraded` (234) is `{ new_module: ModuleRef, upgraded_at: Timestamp }`. Every CIS-8
 * module `<12801,0>` ran before the pinned one (6314d4e8…, 5a01f413…, ee38b9fe…, e003cc21…)
 * declares it, and each of the four upgrades before the tab_bureau init block logged one, from its
 * `upgrade` entrypoint (e.g. tx fe8958103e0b…6eb90b4d at block 46,650,578). The pinned module
 * 3236c12f… no longer declares it; it is decoded for that history.
 *
 * tab-gate's watcher needs: CIS-8 ExternalKeyRevoked (232), CIS-8004 Revoked (244),
 * AgentWalletSet (245) and the CIS-2 Transfer (255).
 */
import type { ContractAddress } from './address.js';
import { CodecError, Reader, Writer } from './bytes.js';
import {
  accountAddress,
  agentTokenId,
  bytestring,
  contractAddressCodec,
  type ExternalKeyId,
  externalKeyId,
  type FieldCodec,
  hash,
  moduleRef,
  option,
  type StructFields,
  string,
  string16,
  struct,
  timestamp,
  u8Enum,
  vec,
} from './codec.js';
import { type Cis8MetadataEntry, cis8MetadataEntry, type ExternalReference, externalReference } from './registry.js';

/** A CIS-2 `Address`: `(0) AccountAddress | (1) ContractAddress`. */
export type Cis2Address =
  | { readonly kind: 'account'; readonly address: Uint8Array }
  | { readonly kind: 'contract'; readonly address: ContractAddress };

export const cis2Address: FieldCodec<Cis2Address> = {
  desc: {
    kind: 'enum',
    name: 'Address',
    variants: [
      { tag: 0, name: 'account', payload: accountAddress },
      { tag: 1, name: 'contract', payload: contractAddressCodec },
    ],
  },
  size: null,
  write: (w, v, what) => {
    if (v.kind === 'account') {
      w.u8(0);
      accountAddress.write(w, v.address, what);
    } else {
      w.u8(1);
      contractAddressCodec.write(w, v.address, what);
    }
  },
  read: (r, what) => {
    const tag = r.u8(`${what} tag`);
    if (tag === 0) return { kind: 'account', address: accountAddress.read(r, what) };
    if (tag === 1) return { kind: 'contract', address: contractAddressCodec.read(r, what) };
    throw new CodecError(`${what}: unknown Address tag ${tag}`);
  },
};

/** CIS-2 token amount: ULEB128, at most 37 bytes. */
export const cis2Amount: FieldCodec<bigint> = {
  desc: { kind: 'u64' },
  size: null,
  write: (w, v, what) => {
    if (typeof v !== 'bigint' || v < 0n || v >= 1n << 256n) throw new CodecError(`${what} out of range`);
    let x = v;
    do {
      let byte = Number(x & 0x7fn);
      x >>= 7n;
      if (x !== 0n) byte |= 0x80;
      w.u8(byte);
    } while (x !== 0n);
  },
  read: (r, what) => {
    let value = 0n;
    for (let i = 0; i < 37; i++) {
      const byte = r.u8(what);
      value |= BigInt(byte & 0x7f) << BigInt(7 * i);
      if ((byte & 0x80) === 0) {
        if (byte === 0 && i > 0) throw new CodecError(`${what}: overlong ULEB128`);
        return value;
      }
    }
    throw new CodecError(`${what}: ULEB128 longer than 37 bytes`);
  },
};

// ---------------------------------------------------------------------------
// Tagged-event helper

interface EventDef {
  tag: number;
  type: string;
  body: FieldCodec<Record<string, unknown>>;
}

function ev<P extends object>(tag: number, type: string, fields: StructFields<P>): EventDef {
  return { tag, type, body: struct<P>(type, fields) as unknown as FieldCodec<Record<string, unknown>> };
}

function encodeTagged(defs: readonly EventDef[], event: { type: string }, standard: string): Uint8Array {
  const d = defs.find((x) => x.type === event.type);
  if (!d) throw new CodecError(`unknown ${standard} event type ${event.type}`);
  const w = new Writer();
  w.u8(d.tag);
  const { type: _type, ...payload } = event as Record<string, unknown>;
  d.body.write(w, payload, d.type);
  return w.toBytes();
}

function decodeTagged<E>(defs: readonly EventDef[], bytes: Uint8Array, standard: string): E {
  const r = new Reader(bytes);
  const tag = r.u8('event tag');
  const d = defs.find((x) => x.tag === tag);
  if (!d) throw new CodecError(`unknown ${standard} event tag ${tag}`);
  const payload = d.body.read(r, d.type);
  r.end(d.type);
  return { type: d.type, ...payload } as E;
}

// ---------------------------------------------------------------------------
// CIS-8 events (231-235)

export type Cis8Event =
  | {
      type: 'ExternalKeyRegistered';
      owner: Uint8Array;
      externalKey: ExternalKeyId;
      proofScheme: string;
      metadata: Cis8MetadataEntry[];
    }
  | { type: 'ExternalKeyRevoked'; owner: Uint8Array; externalKey: ExternalKeyId }
  | { type: 'UpdateMetadata'; externalKey: ExternalKeyId; metadata: Cis8MetadataEntry[] }
  /** Logged by `upgrade` in the modules before the pinned one: the module upgraded to, and the block time. */
  | { type: 'Upgraded'; newModule: Uint8Array; upgradedAt: bigint }
  | { type: 'AdminTransferred'; previous: Uint8Array | null; next: Uint8Array | null; updatedAt: bigint };

export const CIS8_EVENT_TAGS = Object.freeze({
  ExternalKeyRegistered: 231,
  ExternalKeyRevoked: 232,
  UpdateMetadata: 233,
  Upgraded: 234,
  AdminTransferred: 235,
} as const);

const adminTransferred = [
  ['previous', option(accountAddress)],
  ['next', option(accountAddress)],
  ['updatedAt', timestamp],
] as const;

const CIS8_EVENTS: readonly EventDef[] = [
  ev(231, 'ExternalKeyRegistered', [
    ['owner', accountAddress],
    ['externalKey', externalKeyId],
    ['proofScheme', string],
    ['metadata', vec(cis8MetadataEntry, 4)],
  ]),
  ev(232, 'ExternalKeyRevoked', [
    ['owner', accountAddress],
    ['externalKey', externalKeyId],
  ]),
  ev(233, 'UpdateMetadata', [
    ['externalKey', externalKeyId],
    ['metadata', vec(cis8MetadataEntry, 4)],
  ]),
  ev<{ newModule: Uint8Array; upgradedAt: bigint }>(234, 'Upgraded', [
    ['newModule', moduleRef],
    ['upgradedAt', timestamp],
  ]),
  ev<{ previous: Uint8Array | null; next: Uint8Array | null; updatedAt: bigint }>(235, 'AdminTransferred', adminTransferred),
];

/** Decodes one CIS-8 logged event strictly. */
export function decodeCis8Event(bytes: Uint8Array): Cis8Event {
  return decodeTagged<Cis8Event>(CIS8_EVENTS, bytes, 'CIS-8');
}

export function encodeCis8Event(event: Cis8Event): Uint8Array {
  return encodeTagged(CIS8_EVENTS, event, 'CIS-8');
}

// ---------------------------------------------------------------------------
// CIS-8004 events (240-248) and the CIS-2 events it logs (251-255)

export type Cis8004Event =
  | {
      type: 'Registered';
      tokenId: bigint;
      ownerAccount: Uint8Array;
      agentUri: string | null;
      metadataHash: Uint8Array | null;
      externalReference: ExternalReference | null;
      registeredAt: bigint;
    }
  | { type: 'URIUpdated'; tokenId: bigint; agentUri: string | null; metadataHash: Uint8Array | null; updatedAt: bigint }
  | { type: 'ExternalReferenceSet'; tokenId: bigint; externalReference: ExternalReference | null; updatedAt: bigint }
  | { type: 'MetadataSet'; tokenId: bigint; key: string; value: Uint8Array; updatedAt: bigint }
  | { type: 'Revoked'; tokenId: bigint; ownerAccount: Uint8Array; reason: string | null; revokedAt: bigint }
  | { type: 'AgentWalletSet'; tokenId: bigint; newWallet: Uint8Array | null; updatedAt: bigint }
  | { type: 'AdminTransferred'; previous: Uint8Array | null; next: Uint8Array | null; updatedAt: bigint }
  | { type: 'ExternalRegistriesUpdated'; previousCis8Contract: ContractAddress; newCis8Contract: ContractAddress }
  | { type: 'TokenMetadata'; tokenId: bigint; url: string; hash: Uint8Array | null }
  | { type: 'UpdateOperator'; update: 'Remove' | 'Add'; owner: Cis2Address; operator: Cis2Address }
  | { type: 'Burn'; tokenId: bigint; amount: bigint; owner: Cis2Address }
  | { type: 'Mint'; tokenId: bigint; amount: bigint; owner: Cis2Address }
  | { type: 'Transfer'; tokenId: bigint; amount: bigint; from: Cis2Address; to: Cis2Address };

export const CIS8004_EVENT_TAGS = Object.freeze({
  Registered: 240,
  URIUpdated: 241,
  ExternalReferenceSet: 242,
  MetadataSet: 243,
  Revoked: 244,
  AgentWalletSet: 245,
  AdminTransferred: 247,
  ExternalRegistriesUpdated: 248,
  TokenMetadata: 251,
  UpdateOperator: 252,
  Burn: 253,
  Mint: 254,
  Transfer: 255,
} as const);

const CIS8004_EVENTS: readonly EventDef[] = [
  ev(240, 'Registered', [
    ['tokenId', agentTokenId],
    ['ownerAccount', accountAddress],
    ['agentUri', option(string)],
    ['metadataHash', option(hash)],
    ['externalReference', option(externalReference)],
    ['registeredAt', timestamp],
  ]),
  ev(241, 'URIUpdated', [
    ['tokenId', agentTokenId],
    ['agentUri', option(string)],
    ['metadataHash', option(hash)],
    ['updatedAt', timestamp],
  ]),
  ev(242, 'ExternalReferenceSet', [
    ['tokenId', agentTokenId],
    ['externalReference', option(externalReference)],
    ['updatedAt', timestamp],
  ]),
  ev(243, 'MetadataSet', [
    ['tokenId', agentTokenId],
    ['key', string],
    ['value', bytestring],
    ['updatedAt', timestamp],
  ]),
  ev(244, 'Revoked', [
    ['tokenId', agentTokenId],
    ['ownerAccount', accountAddress],
    ['reason', option(string)],
    ['revokedAt', timestamp],
  ]),
  ev(245, 'AgentWalletSet', [
    ['tokenId', agentTokenId],
    ['newWallet', option(accountAddress)],
    ['updatedAt', timestamp],
  ]),
  ev<{ previous: Uint8Array | null; next: Uint8Array | null; updatedAt: bigint }>(247, 'AdminTransferred', adminTransferred),
  ev(248, 'ExternalRegistriesUpdated', [
    ['previousCis8Contract', contractAddressCodec],
    ['newCis8Contract', contractAddressCodec],
  ]),
  ev(251, 'TokenMetadata', [
    ['tokenId', agentTokenId],
    ['url', string16],
    ['hash', option(hash)],
  ]),
  ev(252, 'UpdateOperator', [
    ['update', u8Enum('OperatorUpdate', ['Remove', 'Add'] as const)],
    ['owner', cis2Address],
    ['operator', cis2Address],
  ]),
  ev(253, 'Burn', [
    ['tokenId', agentTokenId],
    ['amount', cis2Amount],
    ['owner', cis2Address],
  ]),
  ev(254, 'Mint', [
    ['tokenId', agentTokenId],
    ['amount', cis2Amount],
    ['owner', cis2Address],
  ]),
  ev(255, 'Transfer', [
    ['tokenId', agentTokenId],
    ['amount', cis2Amount],
    ['from', cis2Address],
    ['to', cis2Address],
  ]),
];

/** Decodes one CIS-8004 (or CIS-2) logged event of the live registry strictly. */
export function decodeCis8004Event(bytes: Uint8Array): Cis8004Event {
  return decodeTagged<Cis8004Event>(CIS8004_EVENTS, bytes, 'CIS-8004');
}

export function encodeCis8004Event(event: Cis8004Event): Uint8Array {
  return encodeTagged(CIS8004_EVENTS, event, 'CIS-8004');
}
