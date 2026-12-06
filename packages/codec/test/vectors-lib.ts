/**
 * Golden-vector support (spec §6): `<message>.json` holds one case or an array of cases
 * `{ name, fields, bytes, hash, signer_seed, public_key, signature }`.
 *
 * The loader is deliberately tolerant about how `fields` are written, because the Rust
 * generator owns that format: snake_case or camelCase names; integers as JSON numbers
 * (parsed exactly, never through a lossy double), decimal strings or bigint; byte fields as
 * hex (with or without 0x) or byte arrays; accounts also as Base58Check; contract addresses
 * as {index, subindex}, [index, subindex] or "<index,subindex>"; token ids as numbers, decimal
 * strings or the 16-hex-character LE form schema JSON uses.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import {
  accountAddressFromBase58,
  type AnyFieldCodec,
  bureauConfig,
  type CodecDesc,
  Cis8CanonicalMessageCodec,
  checkSpendParams,
  contractAddress,
  fromHex,
  MESSAGE_CODECS,
  type MessageCodec,
  openLineParams,
  openTabParams,
  parseContractAddress,
  Reader,
  registerSellerParams,
  reportDefaultParams,
  SetAgentWalletMessageCodec,
  SPEND_NOGO_REASONS,
  type SpendDecision,
  type SpendNoGoReason,
  settleTabParams,
  toHex,
  Writer,
} from '../src/index.js';

// ---------------------------------------------------------------------------
// Kinds

export interface VectorKind {
  name: string;
  codec: AnyFieldCodec;
  /** Full bytes for a value: tag ‖ body for messages, the plain encoding otherwise. */
  encode(value: unknown): Uint8Array;
  decode(bytes: Uint8Array): unknown;
}

function messageKind(m: MessageCodec<unknown>): VectorKind {
  return { name: m.name, codec: m.body, encode: (v) => m.encode(v), decode: (b) => m.decode(b) };
}

function plainKind(name: string, codec: AnyFieldCodec): VectorKind {
  return {
    name,
    codec,
    encode: (v) => {
      const w = new Writer();
      codec.write(w, v, name);
      return w.toBytes();
    },
    decode: (b) => {
      const r = new Reader(b);
      const v = codec.read(r, name);
      r.end(name);
      return v;
    },
  };
}

export const VECTOR_KINDS: VectorKind[] = [
  ...Object.values(MESSAGE_CODECS).map((m) => messageKind(m as MessageCodec<unknown>)),
  messageKind(SetAgentWalletMessageCodec as MessageCodec<unknown>),
  messageKind(Cis8CanonicalMessageCodec as MessageCodec<unknown>),
  plainKind('RegisterSellerParams', registerSellerParams),
  plainKind('OpenLineParams', openLineParams),
  plainKind('OpenTabParams', openTabParams),
  plainKind('SettleTabParams', settleTabParams),
  plainKind('ReportDefaultParams', reportDefaultParams),
  plainKind('CheckSpendParams', checkSpendParams),
  plainKind('Config', bureauConfig),
];

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

const ALIASES: Record<string, string> = {
  line: 'LineTermsV1',
  lineterms: 'LineTermsV1',
  terms: 'LineTermsV1',
  consent: 'ConsentAttestationV1',
  consentattestation: 'ConsentAttestationV1',
  attestation: 'ConsentAttestationV1',
  tab: 'TabAgreementV1',
  agreement: 'TabAgreementV1',
  tabagreement: 'TabAgreementV1',
  voucher: 'VoucherV1',
  receipt: 'ReceiptV1',
  close: 'CloseVoucherV1',
  closevoucher: 'CloseVoucherV1',
  closeack: 'CloseAckV1',
  report: 'ReportV1',
  limit: 'LimitV1',
  setagentwallet: 'SetAgentWalletMessage',
  cis8canonical: 'Cis8CanonicalMessage',
  init: 'Config',
  initparams: 'Config',
  config: 'Config',
};

/** Finds the kind for a vector file or case name, or null when it is not one we know. */
export function kindFor(name: string): VectorKind | null {
  const n = norm(name).replace(/(json)$/, '');
  for (const k of VECTOR_KINDS) if (norm(k.name) === n) return k;
  const stripped = n.replace(/v1$/, '').replace(/(message|msg|vectors?|params?)$/, '');
  for (const k of VECTOR_KINDS) {
    const kn = norm(k.name).replace(/v1$/, '');
    if (kn === n || kn === stripped || norm(k.name).replace(/v1$|message$|params$/g, '') === stripped) return k;
  }
  const alias = ALIASES[n] ?? ALIASES[stripped] ?? ALIASES[n.replace(/v1$/, '')];
  return alias ? (VECTOR_KINDS.find((k) => k.name === alias) ?? null) : null;
}

// ---------------------------------------------------------------------------
// Exact JSON parsing (integers never pass through a double)

type Reviver = (this: unknown, key: string, value: unknown, context?: { source?: string }) => unknown;

export function parseJsonExact(text: string): unknown {
  const reviver: Reviver = (_key, value, context) => {
    if (typeof value === 'number' && context?.source !== undefined && /^-?\d+$/.test(context.source)) {
      return BigInt(context.source);
    }
    return value;
  };
  return JSON.parse(text, reviver as Parameters<typeof JSON.parse>[1]);
}

// ---------------------------------------------------------------------------
// Coercion of `fields` into codec values

const snake = (s: string) => s.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);

function fail(path: string, msg: string): never {
  throw new Error(`vector field ${path}: ${msg}`);
}

function toBigInt(v: unknown, path: string): bigint {
  if (typeof v === 'bigint') return v;
  if (typeof v === 'number' && Number.isSafeInteger(v)) return BigInt(v);
  if (typeof v === 'string' && /^\d+$/.test(v)) return BigInt(v);
  if (typeof v === 'string' && /^0x[0-9a-fA-F]+$/.test(v)) return BigInt(v);
  return fail(path, `expected an integer, got ${JSON.stringify(String(v))}`);
}

function toBytes(v: unknown, path: string, length?: number, allowBase58 = false): Uint8Array {
  let out: Uint8Array;
  if (v instanceof Uint8Array) out = v;
  else if (Array.isArray(v)) out = Uint8Array.from(v.map((x) => Number(x)));
  else if (typeof v === 'string') {
    if (allowBase58 && v.length >= 48 && v.length <= 52 && !/^(0x)?[0-9a-fA-F]+$/.test(v)) {
      out = accountAddressFromBase58(v);
    } else {
      out = fromHex(v);
    }
  } else return fail(path, `expected bytes, got ${typeof v}`);
  if (length !== undefined && out.length !== length) fail(path, `expected ${length} bytes, got ${out.length}`);
  return out;
}

function pick(obj: Record<string, unknown>, name: string): unknown {
  for (const k of [name, snake(name), name.toLowerCase()]) if (k in obj) return obj[k];
  // A few spec-vs-TS naming differences.
  const extra: Record<string, string[]> = {
    keyType: ['key_type', 'keytype'],
    publicKey: ['public_key', 'pubkey', 'key'],
    sig: ['signature'],
    contract: ['contract_address', 'address'],
    genesis: ['genesis_hash', 'concordium_genesis_hash'],
    account: ['concordium_account'],
    externalNamespace: ['external_namespace'],
    externalKey: ['external_key'],
  };
  for (const k of extra[name] ?? []) if (k in obj) return obj[k];
  return undefined;
}

type EnumDesc = Extract<CodecDesc, { kind: 'enum' }>;

/** `StandingKey`: `{ variant: "Account" | "Subject", value }` (Rust vectors) or `{ account }` / `{ subject_key }`. */
function coerceStandingKey(v: unknown, path: string): unknown {
  if (typeof v !== 'object' || v === null) fail(path, 'expected a StandingKey object');
  const o = v as Record<string, unknown>;
  const variant = typeof o.variant === 'string' ? o.variant.toLowerCase() : undefined;
  const acct = o.account ?? o.Account ?? (o.kind === 'account' || variant === 'account' ? o.value : undefined);
  if (acct !== undefined) return { kind: 'account', account: toBytes(acct, path, 32, true) };
  const subj =
    o.subjectKey ?? o.subject_key ?? o.subject ?? o.Subject ?? o.hash ?? o.Hash ?? (variant === 'subject' ? o.value : undefined);
  if (subj !== undefined) return { kind: 'subject', subjectKey: toBytes(subj, path, 32) };
  return fail(path, 'unrecognised StandingKey');
}

/** `SpendDecision`: `{ variant: "Go" }` or `{ variant: "NoGo", reason }`. */
function coerceSpendDecision(v: unknown, path: string): SpendDecision {
  if (typeof v !== 'object' || v === null) fail(path, 'expected a SpendDecision object');
  const o = v as Record<string, unknown>;
  if (o.variant === 'Go' || o.go === true) return { go: true };
  if (o.variant === 'NoGo' || o.go === false) {
    const code = Number(toBigInt(o.reason ?? o.code, `${path}.reason`));
    const reason = (SPEND_NOGO_REASONS as Record<number, SpendNoGoReason | undefined>)[code];
    if (reason === undefined) fail(`${path}.reason`, `unknown NoGo reason ${code}`);
    return { go: false, code, reason };
  }
  return fail(path, `unknown SpendDecision ${JSON.stringify(o.variant)}`);
}

/** An enum with payloads (tab_bureau `Event`): `{ variant, tag, ...fields }` -> `{ type, ...fields }`. */
function coerceTaggedVariant(d: EnumDesc, v: unknown, path: string): unknown {
  if (typeof v !== 'object' || v === null) fail(path, `expected a ${d.name} object`);
  const o = v as Record<string, unknown>;
  const name = o.variant ?? o.type;
  const variant = d.variants.find((x) => x.name === name);
  if (!variant) return fail(path, `unknown ${d.name} variant ${JSON.stringify(name)}`);
  if (o.tag !== undefined && Number(toBigInt(o.tag, `${path}.tag`)) !== variant.tag) {
    fail(`${path}.tag`, `${String(o.tag)} is not the tag of ${variant.name} (${variant.tag})`);
  }
  const payload = variant.payload === null ? {} : (coerce(variant.payload, o, `${path}.${variant.name}`) as object);
  return { type: variant.name, ...payload };
}

export function coerce(codec: AnyFieldCodec, v: unknown, path: string): unknown {
  const d: CodecDesc = codec.desc;
  switch (d.kind) {
    case 'u8':
    case 'u16':
    case 'u32':
      return Number(toBigInt(v, path));
    case 'u64':
      return toBigInt(v, path);
    case 'bool': {
      if (typeof v === 'boolean') return v;
      const b = toBigInt(v, path);
      if (b > 1n) fail(path, `expected a boolean (0 or 1), got ${b}`);
      return b === 1n;
    }
    case 'string':
      if (typeof v !== 'string') fail(path, 'expected a string');
      return v;
    case 'bytestring':
      return toBytes(v, path);
    case 'bytes':
      return toBytes(v, path, d.length, d.role === 'account');
    case 'contractAddress': {
      if (typeof v === 'string') return parseContractAddress(v);
      if (Array.isArray(v)) return contractAddress(toBigInt(v[0], path), toBigInt(v[1] ?? 0, path));
      if (typeof v === 'object' && v !== null) {
        const o = v as Record<string, unknown>;
        return contractAddress(toBigInt(o.index, `${path}.index`), toBigInt(o.subindex ?? 0, `${path}.subindex`));
      }
      return contractAddress(toBigInt(v, path), 0n);
    }
    case 'agentTokenId': {
      if (typeof v === 'string' && /^[0-9a-fA-F]{16}$/.test(v) && (v.startsWith('0') || /[a-fA-F]/.test(v))) {
        return new DataView(fromHex(v).buffer).getBigUint64(0, true);
      }
      if (typeof v === 'string' && /^08[0-9a-fA-F]{16}$/.test(v)) {
        return new DataView(fromHex(v).buffer).getBigUint64(1, true);
      }
      if (typeof v === 'object' && v !== null && !Array.isArray(v)) {
        const o = v as Record<string, unknown>;
        return toBigInt(o.token_id ?? o.tokenId ?? o.id, path);
      }
      return toBigInt(v, path);
    }
    case 'option':
      return v === null || v === undefined ? null : coerce(d.inner, v, path);
    case 'vec':
    case 'array':
      if (!Array.isArray(v)) fail(path, 'expected an array');
      return (v as unknown[]).map((x, i) => coerce(d.inner, x, `${path}[${i}]`));
    case 'struct': {
      if (typeof v !== 'object' || v === null) fail(path, 'expected an object');
      const o = v as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      for (const [name, c] of d.fields) {
        const raw = pick(o, name);
        if (raw === undefined && c.desc.kind !== 'option') {
          fail(`${path}.${name}`, `missing (have: ${Object.keys(o).join(', ')})`);
        }
        out[name] = coerce(c, raw, `${path}.${name}`);
      }
      return out;
    }
    case 'enum': {
      if (d.name === 'StandingKey') return coerceStandingKey(v, path);
      if (d.name === 'SpendDecision') return coerceSpendDecision(v, path);
      if (d.variants.some((x) => x.payload !== null)) return coerceTaggedVariant(d, v, path);
      // Unit-only enums (LineStatus, TabStatus, ...): the variant name or its tag.
      if (typeof v === 'string') {
        if (!d.variants.some((x) => x.name === v)) fail(path, `unknown ${d.name} ${JSON.stringify(v)}`);
        return v;
      }
      const tag = Number(toBigInt(v, path));
      const variant = d.variants.find((x) => x.tag === tag);
      if (!variant) fail(path, `unknown ${d.name} tag ${tag}`);
      return variant.name;
    }
  }
}

// ---------------------------------------------------------------------------
// Cases

export interface VectorCase {
  name?: string;
  fields: Record<string, unknown>;
  bytes: string;
  hash?: string;
  signer_seed?: string;
  public_key?: string;
  signature?: string;
  /** The same bytes signed by the TEST-ONLY EVM session key (spec §2.0, §6), on buyer-signed cases. */
  evm?: EvmSignatureCase;
}

export interface EvmSignatureCase {
  secret: string;
  public_key_compressed: string;
  address: string;
  eip191_digest: string;
  signature: string;
}

export interface LoadedCase {
  file: string;
  index: number;
  label: string;
  kind: VectorKind | null;
  vector: VectorCase;
}

function asCases(json: unknown): VectorCase[] {
  if (Array.isArray(json)) return json as VectorCase[];
  if (typeof json === 'object' && json !== null) {
    const o = json as Record<string, unknown>;
    if (Array.isArray(o.cases)) return o.cases as VectorCase[];
    if (Array.isArray(o.vectors)) return o.vectors as VectorCase[];
    return [json as VectorCase];
  }
  throw new Error('vector file must hold an object or an array');
}

export function listVectorFiles(dir: string): string[] {
  try {
    return readdirSync(dir)
      .filter((f) => f.endsWith('.json'))
      .sort()
      .map((f) => join(dir, f));
  } catch {
    return [];
  }
}

export function loadVectorFile(path: string): LoadedCase[] {
  const cases = asCases(parseJsonExact(readFileSync(path, 'utf8')));
  const file = basename(path);
  const fileKind = kindFor(file.replace(/\.json$/, ''));
  return cases.map((vector, index) => {
    const caseKind = vector.name ? kindFor(vector.name.split(/[\s:/(]/)[0] ?? '') : null;
    return {
      file,
      index,
      label: `${file}#${index}${vector.name ? ` (${vector.name})` : ''}`,
      kind: fileKind ?? caseKind,
      vector,
    };
  });
}

function bodyLength(kind: VectorKind, value: unknown): number {
  const w = new Writer();
  kind.codec.write(w, value, kind.name);
  return w.length;
}

/** Names the field that contains the first differing byte, to make reconcile quick. */
export function explainMismatch(kind: VectorKind, value: unknown, expected: Uint8Array, actual: Uint8Array): string {
  let i = 0;
  while (i < expected.length && i < actual.length && expected[i] === actual[i]) i++;
  const parts = [`first difference at byte ${i} (vector has ${expected.length} bytes, codec built ${actual.length})`];
  const tagLength = actual.length - bodyLength(kind, value);
  if (tagLength > 0 && expected.length === actual.length - tagLength) {
    parts.push('the vector bytes have the length of the body alone: is the domain tag missing?');
  }
  if (i < tagLength) parts.push('inside the domain tag');
  let desc = kind.codec.desc;
  let off = tagLength;
  // Look inside Some(record) (the lineOf/tabOf/sellerOf results): skip the option tag.
  if (desc.kind === 'option' && value !== null) {
    desc = desc.inner.desc;
    off += 1;
  }
  if (desc.kind === 'struct') {
    for (const [name, c] of desc.fields) {
      const w = new Writer();
      c.write(w, (value as Record<string, unknown>)[name], name);
      if (i >= off && i < off + w.length) {
        parts.push(`inside field "${name}" (offset ${off}, ${w.length} bytes)`);
        break;
      }
      off += w.length;
    }
  }
  return parts.join('; ');
}

// ---------------------------------------------------------------------------
// Exact JSON writing (bigint as plain integer literals)

export function toJsonExact(value: unknown, indent = 2, level = 0): string {
  const pad = ' '.repeat(indent * (level + 1));
  const end = ' '.repeat(indent * level);
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Uint8Array) return JSON.stringify(toHex(value));
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]';
    return `[\n${value.map((v) => pad + toJsonExact(v, indent, level + 1)).join(',\n')}\n${end}]`;
  }
  if (typeof value === 'object' && value !== null) {
    const entries = Object.entries(value).filter(([, v]) => v !== undefined);
    if (entries.length === 0) return '{}';
    return `{\n${entries.map(([k, v]) => `${pad}${JSON.stringify(k)}: ${toJsonExact(v, indent, level + 1)}`).join(',\n')}\n${end}}`;
  }
  return JSON.stringify(value);
}
