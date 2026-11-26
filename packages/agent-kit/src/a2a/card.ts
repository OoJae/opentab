/**
 * A2A v1.0 Agent Card (a2a-protocol.org specification §4.4) as zod schemas, with the Concordium
 * badge extension (the CIS-8004 badge block, validated as an opaque object) and the optional
 * ccd-tab/v1 extension.
 *
 * Objects are loose: unknown fields (ERC-8004 `registrations`, `services`, vendor fields) are kept,
 * known fields are type-checked and size-bounded. Cards are untrusted input; parse them with
 * {@link parseAgentCard}, which caps the size before decoding.
 */
import { jcs, SESSION_KEY_NAMESPACE, TESTNET_CAIP2 } from '@opentab/codec';
import { z } from 'zod';

/** The A2A protocol version this kit speaks (Major.Minor). */
export const A2A_PROTOCOL_VERSION = '1.0';
/** Well-known Agent Card path (A2A §14.3, RFC 8615). */
export const AGENT_CARD_WELL_KNOWN_PATH = '/.well-known/agent-card.json';
/** Where the JSON-RPC binding is served. */
export const A2A_JSONRPC_PATH = '/a2a/v1';
/**
 * A2A extension URI of the Concordium badge block. Same value as `BADGE_EXTENSION_URI` in
 * @opentab/registry, which recomputes the badge (a test pins the two together).
 */
export const BADGE_EXTENSION_URI = 'https://docs.concordium.com/a2a-extensions/concordium-badge/v1';
/** A2A extension URI of the ccd-tab/v1 binding (terms, handshake, bureau, session-key namespace). */
export const CCD_TAB_EXTENSION_URI = 'urn:ccd-tab:v1';
/** Cards larger than this are refused; badge recomputation fetches at most 64 KiB. */
export const MAX_CARD_BYTES = 65_536;

const MAX_LIST = 256;
const text = (max = 8192) => z.string().max(max);
const nonEmpty = (max = 8192) => z.string().min(1).max(max);
const list = <T extends z.ZodType>(item: T, max = MAX_LIST) => z.array(item).max(max);

function isHttpUrl(s: string): boolean {
  try {
    const u = new URL(s);
    return (u.protocol === 'https:' || u.protocol === 'http:') && u.username === '' && u.password === '';
  } catch {
    return false;
  }
}

/** An absolute http(s) URL without credentials, at most 2048 characters. */
export const HttpUrlSchema = z.string().max(2048).refine(isHttpUrl, 'expected an absolute http(s) URL without credentials');
const u64String = z.string().regex(/^(0|[1-9][0-9]{0,19})$/, 'expected a u64 decimal string').refine((s) => BigInt(s) < 1n << 64n, 'out of u64 range');

export const AgentProviderSchema = z.looseObject({ url: nonEmpty(2048), organization: nonEmpty(512) });

export const AgentExtensionSchema = z.looseObject({
  uri: text(2048).optional(),
  description: text().optional(),
  required: z.boolean().optional(),
  params: z.record(z.string(), z.unknown()).optional(),
});

export const AgentCapabilitiesSchema = z.looseObject({
  streaming: z.boolean().optional(),
  pushNotifications: z.boolean().optional(),
  extensions: list(AgentExtensionSchema, 64).optional(),
  extendedAgentCard: z.boolean().optional(),
});

const SecurityRequirementSchema = z.record(z.string(), z.unknown());

export const AgentSkillSchema = z.looseObject({
  id: nonEmpty(128),
  name: nonEmpty(256),
  description: nonEmpty(),
  tags: list(text(128), 64),
  examples: list(text(), 64).optional(),
  inputModes: list(nonEmpty(128), 32).optional(),
  outputModes: list(nonEmpty(128), 32).optional(),
  securityRequirements: list(SecurityRequirementSchema, 32).optional(),
});

/** `protocolBinding` is open-form; the core values are JSONRPC, GRPC and HTTP+JSON. */
export const AgentInterfaceSchema = z
  .looseObject({
    url: nonEmpty(2048),
    protocolBinding: nonEmpty(64),
    protocolVersion: z.string().regex(/^\d{1,3}\.\d{1,3}(\.\d{1,3})?$/, 'expected Major.Minor'),
    tenant: text(256).optional(),
  })
  .superRefine((v, ctx) => {
    if ((v.protocolBinding === 'JSONRPC' || v.protocolBinding === 'HTTP+JSON') && !isHttpUrl(v.url)) {
      ctx.addIssue({ code: 'custom', path: ['url'], message: `${v.protocolBinding} interfaces need an http(s) URL` });
    }
  });

export const AgentCardSignatureSchema = z.looseObject({
  protected: nonEmpty(8192),
  signature: nonEmpty(8192),
  header: z.record(z.string(), z.unknown()).optional(),
});

/**
 * The Concordium badge block (`params` of the badge extension). Validated for shape only: whether
 * it matches the chain is decided by badge recomputation in @opentab/registry.
 */
export const BadgeParamsSchema = z.looseObject({
  tokenAddress: nonEmpty(512),
  owner: z.looseObject({ account: nonEmpty(512) }),
  agentWallet: nonEmpty(512).optional(),
  contracts: z.looseObject({ cis8004: nonEmpty(512), cis8: nonEmpty(512) }),
  verify: nonEmpty(),
  verification: z.looseObject({ verifyUrl: HttpUrlSchema }),
});
export type BadgeParams = z.infer<typeof BadgeParamsSchema>;

/** `params` of the ccd-tab/v1 extension. */
export const CcdTabParamsSchema = z.looseObject({
  binding: z.literal('ccd-tab/v1'),
  network: z.string().regex(/^ccd:[0-9a-f]{32}$/, 'expected a Concordium CAIP-2 id'),
  bureau: z.looseObject({ index: u64String, subindex: u64String }),
  sessionKeyNamespace: nonEmpty(128),
  assets: list(nonEmpty(32), 8).min(1),
  termsUrl: HttpUrlSchema.optional(),
  handshakeUrl: HttpUrlSchema.optional(),
  /**
   * The handshake bindings the seller answers (spec §5.1), e.g. `["http", "a2a"]`; absent means
   * `["http"]`. Readers skip names they do not know, so a later binding does not make a card invalid.
   */
  handshakeBindings: list(nonEmpty(32), 8).min(1).optional(),
});
export type CcdTabParams = z.infer<typeof CcdTabParamsSchema>;

function checkExtensions(extensions: readonly z.infer<typeof AgentExtensionSchema>[] | undefined, ctx: z.RefinementCtx): void {
  const seen = new Set<string>();
  (extensions ?? []).forEach((ext, i) => {
    const path = ['capabilities', 'extensions', i];
    if (ext.uri === undefined) return;
    if (seen.has(ext.uri)) ctx.addIssue({ code: 'custom', path: [...path, 'uri'], message: 'duplicate extension uri' });
    seen.add(ext.uri);
    const schema = ext.uri === BADGE_EXTENSION_URI ? BadgeParamsSchema : ext.uri === CCD_TAB_EXTENSION_URI ? CcdTabParamsSchema : null;
    if (schema === null) return;
    const parsed = schema.safeParse(ext.params);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        ctx.addIssue({ code: 'custom', path: [...path, 'params', ...issue.path.map((p) => (typeof p === 'symbol' ? String(p) : p))], message: issue.message });
      }
    }
  });
}

/** A2A v1.0 AgentCard (§4.4.1), with the badge and ccd-tab/v1 extension params validated. */
export const AgentCardSchema = z
  .looseObject({
    name: nonEmpty(256),
    description: nonEmpty(),
    supportedInterfaces: list(AgentInterfaceSchema, 16).min(1),
    provider: AgentProviderSchema.optional(),
    version: nonEmpty(64),
    documentationUrl: text(2048).optional(),
    capabilities: AgentCapabilitiesSchema,
    securitySchemes: z.record(z.string(), z.unknown()).optional(),
    securityRequirements: list(SecurityRequirementSchema, 32).optional(),
    defaultInputModes: list(nonEmpty(128), 32),
    defaultOutputModes: list(nonEmpty(128), 32),
    skills: list(AgentSkillSchema, 128),
    signatures: list(AgentCardSignatureSchema, 16).optional(),
    iconUrl: text(2048).optional(),
  })
  .superRefine((card, ctx) => {
    checkExtensions(card.capabilities.extensions, ctx);
    const ids = new Set<string>();
    card.skills.forEach((s, i) => {
      if (ids.has(s.id)) ctx.addIssue({ code: 'custom', path: ['skills', i, 'id'], message: 'duplicate skill id' });
      ids.add(s.id);
    });
  });
export type AgentCard = z.infer<typeof AgentCardSchema>;
export type AgentInterface = z.infer<typeof AgentInterfaceSchema>;
export type AgentSkill = z.infer<typeof AgentSkillSchema>;
export type AgentExtension = z.infer<typeof AgentExtensionSchema>;

export type CardParse = { readonly ok: true; readonly card: AgentCard } | { readonly ok: false; readonly issues: readonly string[] };

const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });
const MAX_ISSUES = 20;

/**
 * Parses an untrusted Agent Card: bytes (or a string) are size-capped, decoded as strict UTF-8 and
 * JSON-parsed; any other value is validated as already-parsed JSON. Never throws.
 */
export function parseAgentCard(input: Uint8Array | string | unknown, opts: { readonly maxBytes?: number } = {}): CardParse {
  const maxBytes = opts.maxBytes ?? MAX_CARD_BYTES;
  let json: unknown = input;
  if (input instanceof Uint8Array || typeof input === 'string') {
    const bytes = typeof input === 'string' ? Buffer.from(input, 'utf8') : input;
    if (bytes.length > maxBytes) return { ok: false, issues: [`card exceeds ${maxBytes} bytes`] };
    try {
      json = JSON.parse(UTF8.decode(bytes));
    } catch {
      return { ok: false, issues: ['card is not valid UTF-8 JSON'] };
    }
  }
  const parsed = AgentCardSchema.safeParse(json);
  if (parsed.success) return { ok: true, card: parsed.data };
  const issues = parsed.error.issues.slice(0, MAX_ISSUES).map((i) => `${i.path.map(String).join('.') || '(root)'}: ${i.message}`);
  if (parsed.error.issues.length > MAX_ISSUES) issues.push(`… ${parsed.error.issues.length - MAX_ISSUES} more`);
  return { ok: false, issues };
}

/** The canonical (RFC 8785) bytes of a valid card; these are what gets hashed and served. */
export function encodeAgentCard(card: unknown): Uint8Array {
  const parsed = parseAgentCard(card);
  if (!parsed.ok) throw new TypeError(`invalid agent card: ${parsed.issues.join('; ')}`);
  const bytes = jcs(parsed.card);
  if (bytes.length > MAX_CARD_BYTES) throw new TypeError(`agent card exceeds ${MAX_CARD_BYTES} bytes`);
  return bytes;
}

/** The extension with `uri`, if the card declares it. */
export function findExtension(card: AgentCard, uri: string): AgentExtension | undefined {
  return card.capabilities.extensions?.find((e) => e.uri === uri);
}

/** The badge block, or null when the card has no badge extension. */
export function badgeParams(card: AgentCard): BadgeParams | null {
  const ext = findExtension(card, BADGE_EXTENSION_URI);
  const parsed = ext === undefined ? undefined : BadgeParamsSchema.safeParse(ext.params);
  return parsed?.success === true ? parsed.data : null;
}

/** The ccd-tab/v1 params, or null when the card has no ccd-tab/v1 extension. */
export function ccdTabParams(card: AgentCard): CcdTabParams | null {
  const ext = findExtension(card, CCD_TAB_EXTENSION_URI);
  const parsed = ext === undefined ? undefined : CcdTabParamsSchema.safeParse(ext.params);
  return parsed?.success === true ? parsed.data : null;
}

/** The first JSON-RPC interface speaking A2A major version 1, if any. */
export function jsonRpcInterface(card: AgentCard): AgentInterface | undefined {
  return card.supportedInterfaces.find((i) => i.protocolBinding === 'JSONRPC' && i.protocolVersion.split('.')[0] === '1');
}

export interface CcdTabExtensionInput {
  /** tab_bureau instance, e.g. `{ index: 13064n, subindex: 0n }`. */
  readonly bureau: { readonly index: bigint; readonly subindex: bigint };
  /** Seller terms document URL (sellers only). */
  readonly termsUrl?: string;
  /** Handshake URL (sellers only). */
  readonly handshakeUrl?: string;
  /** The handshake bindings the seller answers (sellers only; spec §5.1). Default: not stated, i.e. HTTP. */
  readonly handshakeBindings?: readonly ('http' | 'a2a')[];
  /** CAIP-2 network; default testnet. */
  readonly network?: string;
}

/** Builds the ccd-tab/v1 extension entry for a card (not required by clients). */
export function ccdTabExtension(input: CcdTabExtensionInput): AgentExtension {
  const params: CcdTabParams = CcdTabParamsSchema.parse({
    binding: 'ccd-tab/v1',
    network: input.network ?? TESTNET_CAIP2,
    bureau: { index: input.bureau.index.toString(), subindex: input.bureau.subindex.toString() },
    sessionKeyNamespace: SESSION_KEY_NAMESPACE,
    assets: ['CCD'],
    ...(input.termsUrl === undefined ? {} : { termsUrl: input.termsUrl }),
    ...(input.handshakeUrl === undefined ? {} : { handshakeUrl: input.handshakeUrl }),
    ...(input.handshakeBindings === undefined ? {} : { handshakeBindings: [...input.handshakeBindings] }),
  });
  return {
    uri: CCD_TAB_EXTENSION_URI,
    description: 'Pays and accepts metered calls on ccd-tab/v1 tabs (Concordium testnet)',
    required: false,
    params,
  };
}
