/**
 * A2A Agent Card signatures (spec §2.12, spec/cis8-namespace-ccdtab.md §9): the JWS payload of an
 * A2A v1.0 AgentCard, the `kid` that names an OpenTab key in CIS-8, the fixed protected header and
 * the JWS signing input. keyd builds the signing input from these and signs it (`signCard`);
 * @opentab/registry verifies it.
 *
 * The payload is the card as A2A v1.0.1 §8.4 canonicalizes it, read the way both first-party SDKs
 * read it (a2a-js 1.3.0 `canonicalizeAgentCard`, a2a-python 1.3.1 `_canonicalize_agent_card`): the
 * card is taken as the protobuf `AgentCard` of a2a.proto v1.0.1 in its ProtoJSON form, so members
 * outside the v1.0 schema are dropped and proto3 default values are omitted; `signatures` is
 * removed; empty strings, lists and objects are removed recursively; the result is RFC 8785 (JCS).
 * A stock A2A SDK verifies our signatures with nothing but a key for the `kid`. Members outside the
 * schema (OpenTab cards carry `registrations` and `services`) are therefore not covered by the
 * signature; the on-chain `metadata_hash` covers every byte of a pinned card.
 */
import { type ContractAddress, contractAddress } from './address.js';
import { ascii, CodecError, fromHex, fromUtf8, toHex, utf8 } from './bytes.js';
import { decodeExternalKeyId, encodeExternalKeyId, type ExternalKeyId } from './codec.js';
import { type JsonObject, type JsonValue, jcs, jcsString } from './handshake.js';

/** JWS `alg` of every card signature: ed25519 (RFC 8037). */
export const CARD_JWS_ALG = 'EdDSA';
/** JWS `typ` (A2A v1.0 §8.4.2: SHOULD be `JOSE`). */
export const CARD_JWS_TYP = 'JOSE';
/** Prefix of a `kid` that names a key in a CIS-8 registry. */
export const CARD_KID_PREFIX = 'urn:ccd-tab:cis8:';
/** At most this many entries in a card's `signatures`. */
export const MAX_CARD_SIGNATURES = 16;

/** A2A `AgentCardSignature` in JSON: base64url protected header and signature, optional unprotected header. */
export interface AgentCardSignatureJson {
  readonly protected: string;
  readonly signature: string;
  readonly header?: Readonly<Record<string, unknown>>;
}

// ---------------------------------------------------------------------------
// base64url (RFC 4648 §5, no padding), strict

const B64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const B64URL_INDEX: ReadonlyMap<string, number> = new Map([...B64URL].map((c, i) => [c, i]));

export function base64urlEncode(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const n = ((bytes[i] ?? 0) << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
    const chars = Math.min(4, Math.ceil(((bytes.length - i) * 8) / 6));
    for (let k = 0; k < chars; k++) out += B64URL[(n >> (18 - 6 * k)) & 63];
  }
  return out;
}

/**
 * Decodes unpadded base64url. Refuses padding, any other character, an impossible length and
 * non-zero trailing bits, so each byte string has exactly one accepted encoding.
 */
export function base64urlDecode(text: string): Uint8Array {
  if (text.length % 4 === 1) throw new CodecError('invalid base64url length');
  const out = new Uint8Array(Math.floor((text.length * 6) / 8));
  let acc = 0;
  let bits = 0;
  let o = 0;
  for (const c of text) {
    const v = B64URL_INDEX.get(c);
    if (v === undefined) throw new CodecError('invalid base64url character');
    acc = (acc << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[o++] = (acc >> bits) & 0xff;
    }
  }
  if ((acc & ((1 << bits) - 1)) !== 0) throw new CodecError('base64url has non-zero trailing bits');
  return out;
}

// ---------------------------------------------------------------------------
// The A2A v1.0.1 AgentCard as ProtoJSON (a2a.proto, specification/a2a.proto at tag v1.0.1)

/**
 * - `string`, `bool`: proto3 scalars without presence (`""` and `false` are their defaults);
 * - `opt-string`, `opt-bool`: `optional` scalars (an explicit default is kept);
 * - `strings`: repeated string; `struct`: google.protobuf.Struct; `string-map`: map<string, string>;
 * - `skip`: removed before signing (`AgentCard.signatures`).
 */
type FieldKind =
  | 'string'
  | 'bool'
  | 'opt-string'
  | 'opt-bool'
  | 'strings'
  | 'struct'
  | 'string-map'
  | 'skip'
  | { readonly message: MessageName }
  | { readonly repeated: MessageName }
  | { readonly map: MessageName };

type MessageName =
  | 'AgentCard'
  | 'AgentInterface'
  | 'AgentProvider'
  | 'AgentCapabilities'
  | 'AgentExtension'
  | 'AgentSkill'
  | 'SecurityRequirement'
  | 'StringList'
  | 'SecurityScheme'
  | 'APIKeySecurityScheme'
  | 'HTTPAuthSecurityScheme'
  | 'OAuth2SecurityScheme'
  | 'OpenIdConnectSecurityScheme'
  | 'MutualTlsSecurityScheme'
  | 'OAuthFlows'
  | 'AuthorizationCodeOAuthFlow'
  | 'ClientCredentialsOAuthFlow'
  | 'ImplicitOAuthFlow'
  | 'PasswordOAuthFlow'
  | 'DeviceCodeOAuthFlow';

interface MessageSchema {
  /** Proto field name (snake_case) to kind, in field-number order. */
  readonly fields: Readonly<Record<string, FieldKind>>;
  /** The fields of the message's one `oneof`, if it has one: at most one may be set. */
  readonly oneof?: readonly string[];
}

const SCHEMAS: Readonly<Record<MessageName, MessageSchema>> = {
  AgentCard: {
    fields: {
      name: 'string',
      description: 'string',
      supported_interfaces: { repeated: 'AgentInterface' },
      provider: { message: 'AgentProvider' },
      version: 'string',
      documentation_url: 'opt-string',
      capabilities: { message: 'AgentCapabilities' },
      security_schemes: { map: 'SecurityScheme' },
      security_requirements: { repeated: 'SecurityRequirement' },
      default_input_modes: 'strings',
      default_output_modes: 'strings',
      skills: { repeated: 'AgentSkill' },
      signatures: 'skip',
      icon_url: 'opt-string',
    },
  },
  AgentInterface: { fields: { url: 'string', protocol_binding: 'string', tenant: 'string', protocol_version: 'string' } },
  AgentProvider: { fields: { url: 'string', organization: 'string' } },
  AgentCapabilities: {
    fields: { streaming: 'opt-bool', push_notifications: 'opt-bool', extensions: { repeated: 'AgentExtension' }, extended_agent_card: 'opt-bool' },
  },
  AgentExtension: { fields: { uri: 'string', description: 'string', required: 'bool', params: 'struct' } },
  AgentSkill: {
    fields: {
      id: 'string',
      name: 'string',
      description: 'string',
      tags: 'strings',
      examples: 'strings',
      input_modes: 'strings',
      output_modes: 'strings',
      security_requirements: { repeated: 'SecurityRequirement' },
    },
  },
  SecurityRequirement: { fields: { schemes: { map: 'StringList' } } },
  StringList: { fields: { list: 'strings' } },
  SecurityScheme: {
    fields: {
      api_key_security_scheme: { message: 'APIKeySecurityScheme' },
      http_auth_security_scheme: { message: 'HTTPAuthSecurityScheme' },
      oauth2_security_scheme: { message: 'OAuth2SecurityScheme' },
      open_id_connect_security_scheme: { message: 'OpenIdConnectSecurityScheme' },
      mtls_security_scheme: { message: 'MutualTlsSecurityScheme' },
    },
    oneof: ['api_key_security_scheme', 'http_auth_security_scheme', 'oauth2_security_scheme', 'open_id_connect_security_scheme', 'mtls_security_scheme'],
  },
  APIKeySecurityScheme: { fields: { description: 'string', location: 'string', name: 'string' } },
  HTTPAuthSecurityScheme: { fields: { description: 'string', scheme: 'string', bearer_format: 'string' } },
  OAuth2SecurityScheme: { fields: { description: 'string', flows: { message: 'OAuthFlows' }, oauth2_metadata_url: 'string' } },
  OpenIdConnectSecurityScheme: { fields: { description: 'string', open_id_connect_url: 'string' } },
  MutualTlsSecurityScheme: { fields: { description: 'string' } },
  OAuthFlows: {
    fields: {
      authorization_code: { message: 'AuthorizationCodeOAuthFlow' },
      client_credentials: { message: 'ClientCredentialsOAuthFlow' },
      implicit: { message: 'ImplicitOAuthFlow' },
      password: { message: 'PasswordOAuthFlow' },
      device_code: { message: 'DeviceCodeOAuthFlow' },
    },
    oneof: ['authorization_code', 'client_credentials', 'implicit', 'password', 'device_code'],
  },
  AuthorizationCodeOAuthFlow: { fields: { authorization_url: 'string', token_url: 'string', refresh_url: 'string', scopes: 'string-map', pkce_required: 'bool' } },
  ClientCredentialsOAuthFlow: { fields: { token_url: 'string', refresh_url: 'string', scopes: 'string-map' } },
  ImplicitOAuthFlow: { fields: { authorization_url: 'string', refresh_url: 'string', scopes: 'string-map' } },
  PasswordOAuthFlow: { fields: { token_url: 'string', refresh_url: 'string', scopes: 'string-map' } },
  DeviceCodeOAuthFlow: { fields: { device_authorization_url: 'string', token_url: 'string', refresh_url: 'string', scopes: 'string-map' } },
};

/** protoc's JSON name: `supported_interfaces` → `supportedInterfaces`, `oauth2_metadata_url` → `oauth2MetadataUrl`. */
const jsonName = (proto: string): string => proto.replace(/_([a-z0-9])/g, (_m, c: string) => c.toUpperCase());

interface FieldEntry {
  readonly proto: string;
  readonly json: string;
  readonly kind: FieldKind;
}

/** Each message's fields by every name a ProtoJSON parser accepts (the JSON name and the proto name). */
const LOOKUP: ReadonlyMap<MessageName, ReadonlyMap<string, FieldEntry>> = new Map(
  (Object.entries(SCHEMAS) as [MessageName, MessageSchema][]).map(([name, schema]) => {
    const byName = new Map<string, FieldEntry>();
    for (const [proto, kind] of Object.entries(schema.fields)) {
      const entry = { proto, json: jsonName(proto), kind };
      byName.set(entry.json, entry);
      byName.set(proto, entry);
    }
    return [name, byName];
  }),
);

/** Deepest nesting of a Struct value (a2a-python bounds the same recursion). */
const MAX_DEPTH = 32;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/**
 * A fresh object without a prototype: a member named `__proto__` (JSON allows it) stays a member
 * and is signed like any other, instead of setting the prototype and dropping out of the payload.
 */
const record = (): JsonObject => Object.create(null) as JsonObject;

function fail(path: string, what: string): never {
  throw new CodecError(`${path || 'card'}: ${what}`);
}

/** A google.protobuf.Struct value (any JSON), copied; numbers must be finite. */
function structValue(v: unknown, path: string, depth: number): JsonValue {
  if (depth > MAX_DEPTH) fail(path, `nesting exceeds ${MAX_DEPTH} levels`);
  if (v === null || typeof v === 'string' || typeof v === 'boolean') return v;
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) fail(path, 'a number must be finite');
    return v;
  }
  if (Array.isArray(v)) return v.map((x, i) => structValue(x, `${path}.${i}`, depth + 1));
  if (isPlainObject(v)) {
    const out = record();
    for (const [k, x] of Object.entries(v)) if (x !== undefined) out[k] = structValue(x, `${path}.${k}`, depth + 1);
    return out;
  }
  return fail(path, `${typeof v} is not JSON`);
}

function field(kind: FieldKind, v: unknown, path: string, unknown: string[], depth: number): JsonValue | undefined {
  if (typeof kind === 'object') {
    if ('message' in kind) return message(kind.message, v, path, unknown, depth + 1);
    if ('repeated' in kind) {
      if (!Array.isArray(v)) fail(path, 'expected a list');
      return v.map((x, i) => message(kind.repeated, x, `${path}.${i}`, unknown, depth + 1));
    }
    if (!isPlainObject(v)) fail(path, 'expected a map (object)');
    const out = record();
    for (const [k, x] of Object.entries(v)) out[k] = message(kind.map, x, `${path}.${k}`, unknown, depth + 1);
    return out;
  }
  switch (kind) {
    case 'string':
    case 'opt-string':
      if (typeof v !== 'string') fail(path, 'expected a string');
      return v;
    case 'bool':
      if (typeof v !== 'boolean') fail(path, 'expected a boolean');
      // A proto3 bool without presence: false is its default and is never written.
      return v ? true : undefined;
    case 'opt-bool':
      if (typeof v !== 'boolean') fail(path, 'expected a boolean');
      return v;
    case 'strings':
      if (!Array.isArray(v) || !v.every((x) => typeof x === 'string')) fail(path, 'expected a list of strings');
      return [...v];
    case 'string-map': {
      if (!isPlainObject(v) || !Object.values(v).every((x) => typeof x === 'string')) fail(path, 'expected a map of strings');
      return Object.assign(record(), v) as JsonObject;
    }
    case 'struct':
      if (!isPlainObject(v)) fail(path, 'expected an object');
      return structValue(v, path, depth);
    case 'skip':
      return undefined;
  }
}

function message(name: MessageName, v: unknown, path: string, unknown: string[], depth: number): JsonObject {
  if (depth > MAX_DEPTH) fail(path, `nesting exceeds ${MAX_DEPTH} levels`);
  if (!isPlainObject(v)) fail(path, `expected an object (${name})`);
  const fields = LOOKUP.get(name) as ReadonlyMap<string, FieldEntry>;
  const out = record();
  const seen = new Set<string>();
  for (const [key, x] of Object.entries(v)) {
    const at = path === '' ? key : `${path}.${key}`;
    const entry = fields.get(key);
    if (entry === undefined) {
      unknown.push(at);
      continue;
    }
    if (seen.has(entry.proto)) fail(at, `${entry.json} is given twice`);
    seen.add(entry.proto);
    // ProtoJSON reads null as "not set".
    if (x === null || x === undefined) continue;
    const value = field(entry.kind, x, at, unknown, depth);
    if (value !== undefined) out[entry.json] = value;
  }
  const oneof = SCHEMAS[name].oneof;
  if (oneof !== undefined && oneof.filter((p) => seen.has(p) && out[jsonName(p)] !== undefined).length > 1) {
    fail(path, `${name} sets more than one of ${oneof.map(jsonName).join(', ')}`);
  }
  return out;
}

/** Removes empty strings, nulls, empty lists and empty objects, recursively (both SDKs' `cleanEmpty`). */
function cleanEmpty(v: JsonValue): JsonValue | undefined {
  if (v === '' || v === null) return undefined;
  if (Array.isArray(v)) {
    const list = v.map(cleanEmpty).filter((x): x is JsonValue => x !== undefined);
    return list.length === 0 ? undefined : list;
  }
  if (typeof v === 'object') {
    const out = record();
    for (const [k, x] of Object.entries(v)) {
      const c = cleanEmpty(x);
      if (c !== undefined) out[k] = c;
    }
    return Object.keys(out).length === 0 ? undefined : out;
  }
  return v;
}

export interface A2aCardProjection {
  /** The members a signature covers, in ProtoJSON form, empty values removed (before JCS). */
  readonly value: JsonObject;
  /** Paths of the members dropped as outside the A2A v1.0 schema (`registrations`, `skills.0.x`). */
  readonly unknownMembers: readonly string[];
}

/**
 * The card as A2A v1.0 signs it (module comment). Throws {@link CodecError} when the card is not an
 * object, a known member has the wrong JSON type, or a `oneof` is set twice: a protobuf reader
 * refuses such a card, so it has no canonical form.
 */
export function a2aCardProjection(card: unknown): A2aCardProjection {
  const unknownMembers: string[] = [];
  const projected = message('AgentCard', card, '', unknownMembers, 0);
  const value = cleanEmpty(projected);
  return { value: value === undefined ? {} : (value as JsonObject), unknownMembers };
}

/** The JWS payload of a card signature: `JCS(projection)`, UTF-8. */
export function a2aCardPayload(card: unknown): Uint8Array {
  return jcs(a2aCardProjection(card).value);
}

// ---------------------------------------------------------------------------
// kid: a key in a CIS-8 registry

/** Where a card's signing key is bound: a CIS-8 instance on a chain, and the exact key id. */
export interface CardKeyRef {
  /** CAIP-2 chain id, `ccd:` + the first 16 bytes of the genesis hash in hex. */
  readonly chain: string;
  /** The CIS-8 registry instance. */
  readonly cis8: ContractAddress;
  readonly keyId: ExternalKeyId;
}

const CHAIN_RE = /^ccd:[0-9a-f]{32}$/;
const U64 = '(0|[1-9][0-9]{0,19})';
const KID_RE = new RegExp(`^urn:ccd-tab:cis8:(ccd:[0-9a-f]{32}):${U64}\\.${U64}:((?:[0-9a-f]{2}){1,512})$`);

/** The CAIP-2 id of the chain with genesis hash `genesis` (32 bytes). */
export function chainIdOfGenesis(genesis: Uint8Array): string {
  if (genesis.length !== 32) throw new CodecError('a genesis hash is 32 bytes');
  return `ccd:${toHex(genesis.subarray(0, 16))}`;
}

/**
 * `urn:ccd-tab:cis8:<chain>:<index>.<subindex>:<hex(ExternalKeyId)>`: the chain, the CIS-8 instance
 * (written as the badge's `contracts.cis8` writes it) and the exact key id `ownerOfKey` takes.
 */
export function cardKid(ref: CardKeyRef): string {
  if (!CHAIN_RE.test(ref.chain)) throw new CodecError(`not a Concordium CAIP-2 chain id: ${ref.chain}`);
  const index = contractAddress(ref.cis8.index, ref.cis8.subindex);
  return `${CARD_KID_PREFIX}${ref.chain}:${index.index}.${index.subindex}:${toHex(encodeExternalKeyId(ref.keyId))}`;
}

/** Parses a {@link cardKid}; throws {@link CodecError} for anything else. */
export function parseCardKid(kid: string): CardKeyRef {
  const m = KID_RE.exec(kid);
  if (m === null) throw new CodecError('kid is not a urn:ccd-tab:cis8 key id');
  const [, chain, index, subindex, hex] = m as unknown as [string, string, string, string, string];
  const idx = BigInt(index);
  const sub = BigInt(subindex);
  if (idx >= 1n << 64n || sub >= 1n << 64n) throw new CodecError('kid names a contract address out of u64 range');
  return { chain, cis8: contractAddress(idx, sub), keyId: decodeExternalKeyId(fromHex(hex)) };
}

// ---------------------------------------------------------------------------
// Protected header and signing input

/** The protected header keyd signs under: `{"alg":"EdDSA","kid":<kid>,"typ":"JOSE"}`, as JCS text. */
export function cardProtectedHeader(kid: string): string {
  return jcsString({ alg: CARD_JWS_ALG, kid, typ: CARD_JWS_TYP });
}

/** `BASE64URL(UTF8(protected header))`, the `protected` member of the signature. */
export function cardProtected(kid: string): string {
  return base64urlEncode(utf8(cardProtectedHeader(kid)));
}

/** The decoded protected header: a JSON object, or a {@link CodecError}. */
export function decodeCardProtected(protectedB64: string): JsonObject {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fromUtf8(base64urlDecode(protectedB64)));
  } catch (err) {
    throw err instanceof CodecError ? err : new CodecError('the protected header is not JSON');
  }
  if (!isPlainObject(parsed)) throw new CodecError('the protected header is not a JSON object');
  return parsed as JsonObject;
}

/**
 * The JWS Signing Input (RFC 7515 §5.1) of a card signature:
 * `ASCII(protected ‖ "." ‖ BASE64URL(JCS(projection of the card)))`.
 */
export function cardSigningInput(protectedB64: string, card: unknown): Uint8Array {
  return ascii(`${protectedB64}.${base64urlEncode(a2aCardPayload(card))}`);
}

/** The card with `signature` appended to its `signatures` (a new object; the input is not changed). */
export function withCardSignature(card: Readonly<Record<string, unknown>>, signature: AgentCardSignatureJson): Record<string, unknown> {
  const existing = Array.isArray(card['signatures']) ? (card['signatures'] as unknown[]) : [];
  if (existing.length >= MAX_CARD_SIGNATURES) throw new CodecError(`a card carries at most ${MAX_CARD_SIGNATURES} signatures`);
  const entry: Record<string, unknown> = { protected: signature.protected, signature: signature.signature };
  if (signature.header !== undefined) entry['header'] = { ...signature.header };
  return { ...card, signatures: [...existing, entry] };
}
