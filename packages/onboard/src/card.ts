/**
 * Agent Card builder: an A2A v1.0 AgentCard (a2a.proto v1.0.0, JSON field names) with the
 * Concordium badge extension and the ccd-tab/v1 extension, serialized as RFC 8785 canonical JSON
 * and content-addressed at `<publicBaseUrl>/cards/<sha256>.json`.
 *
 * The card's wallet is the agent wallet W: the ccd-tab/v1 extension names it, and a badge must name
 * the same account (a badge that names the owner, the MCP default, is refused).
 */
import { A2A_JSONRPC_PATH, CCD_TAB_EXTENSION_URI, ccdTabExtension as kitCcdTabExtension } from '@opentab/agent-kit/card';
import { type AgentCardSignatureJson, type ContractAddress, withCardSignature } from '@opentab/codec';
import { accountCaip10, isAccountAddress, TESTNET_CAIP2 } from '@opentab/registry';
import { z } from 'zod';
import { type Badge, badgeExtensionSchema, registrationSchema } from './badge.js';
import { OnboardError } from './errors.js';
import { jcsBytes, sha256Hex } from './jcs.js';

/** URI of the ccd-tab/v1 A2A extension: one definition, owned by @opentab/agent-kit. */
export { A2A_JSONRPC_PATH, CCD_TAB_EXTENSION_URI };
/** The A2A protocol version the cards declare on their interfaces. */
export const A2A_PROTOCOL_VERSION = '1.0';
/** Path of the seller handshake (spec §5) and terms document under the agent's origin. */
export const HANDSHAKE_WELL_KNOWN = '/.well-known/ccd-tab/handshake';
export const TERMS_WELL_KNOWN = '/.well-known/ccd-tab/terms';
/** Largest card this builder emits; the registry's SSRF-safe fetch caps cards at 64 KiB. */
export const MAX_CARD_BYTES = 65_536;

const shortText = z.string().min(1).max(256);
const longText = z.string().min(1).max(4096);
const mediaType = z.string().min(1).max(128);
const httpsUrl = z
  .string()
  .max(2048)
  .refine((s) => {
    try {
      const u = new URL(s);
      return u.protocol === 'https:' && u.username === '' && u.password === '';
    } catch {
      return false;
    }
  }, 'expected an https URL');

export const agentSkillSchema = z
  .object({
    id: shortText,
    name: shortText,
    description: longText,
    tags: z.array(shortText).max(32),
    examples: z.array(longText).max(16).optional(),
    inputModes: z.array(mediaType).max(16).optional(),
    outputModes: z.array(mediaType).max(16).optional(),
  })
  .strict();
export type AgentSkill = z.infer<typeof agentSkillSchema>;

export const agentInterfaceSchema = z
  .object({ url: httpsUrl, protocolBinding: shortText, protocolVersion: shortText, tenant: shortText.optional() })
  .strict();
export type AgentInterface = z.infer<typeof agentInterfaceSchema>;

/** ERC-8004 registration-file style service endpoint (`services[]`). */
export const agentServiceSchema = z.object({ name: shortText, endpoint: httpsUrl, version: shortText.optional() }).strict();
export type AgentService = z.infer<typeof agentServiceSchema>;

const extensionSchema = z
  .object({ uri: z.string().min(1).max(2048), description: z.string().max(4096).optional(), required: z.boolean().optional(), params: z.record(z.string(), z.unknown()).optional() })
  .loose();

/** An A2A v1.0 AgentCard as JSON (unknown extra fields are kept). */
export const agentCardSchema = z
  .object({
    name: shortText,
    description: longText,
    supportedInterfaces: z.array(agentInterfaceSchema).min(1).max(16),
    provider: z.object({ url: httpsUrl, organization: shortText }).strict().optional(),
    version: shortText,
    documentationUrl: httpsUrl.optional(),
    capabilities: z
      .object({
        streaming: z.boolean().optional(),
        pushNotifications: z.boolean().optional(),
        extendedAgentCard: z.boolean().optional(),
        extensions: z.array(extensionSchema).max(32).optional(),
      })
      .strict(),
    defaultInputModes: z.array(mediaType).min(1).max(16),
    defaultOutputModes: z.array(mediaType).min(1).max(16),
    skills: z.array(agentSkillSchema).max(64),
    iconUrl: httpsUrl.optional(),
    services: z.array(agentServiceSchema).max(32).optional(),
    registrations: z.array(registrationSchema).max(16).optional(),
  })
  .loose();
export type AgentCard = z.infer<typeof agentCardSchema>;

/** What the ccd-tab/v1 extension says about the agent. */
export interface CcdTabInput {
  /** `buyer` pays with tabs, `seller` accepts them, `operator` runs the bureau's services. */
  readonly role: 'buyer' | 'seller' | 'operator';
  /** The tab_bureau instance. */
  readonly bureau: ContractAddress;
  /** Sellers: where the handshake is served. Default `<publicBaseUrl>/.well-known/ccd-tab/handshake`. */
  readonly handshakeUrl?: string;
  /** Sellers: the terms document. Default `<publicBaseUrl>/.well-known/ccd-tab/terms`. */
  readonly termsUrl?: string;
  /**
   * Sellers: the handshake bindings answered (spec §5.1), e.g. `['http', 'a2a']` for an agent that
   * relays the A2A binding to its tab-gate. Default: not stated, which means HTTP only.
   */
  readonly handshakeBindings?: readonly ('http' | 'a2a')[];
  /** A staged demo agent (the card then says so in the extension and the description). */
  readonly staged?: boolean;
}

export interface AgentCardInput {
  readonly name: string;
  readonly description: string;
  readonly skills: readonly AgentSkill[];
  /** The agent's public origin, e.g. `https://opentab.example/agents/scout`; https only. */
  readonly publicBaseUrl: string;
  /** Base58 agent wallet W. */
  readonly agentWallet: string;
  /** The badge block; its agentWallet must be W. */
  readonly badge?: Badge;
  readonly ccdTab?: CcdTabInput;
  /** Default `1.0.0`. */
  readonly version?: string;
  /** Default: one JSON-RPC interface at `<publicBaseUrl>/a2a/v1` (where agent-kit serves A2A). */
  readonly interfaces?: readonly AgentInterface[];
  readonly services?: readonly AgentService[];
  readonly provider?: { readonly organization: string; readonly url: string };
  readonly documentationUrl?: string;
  readonly iconUrl?: string;
  /** Default `['application/json']`. */
  readonly defaultInputModes?: readonly string[];
  readonly defaultOutputModes?: readonly string[];
}

export interface BuiltCard {
  readonly card: AgentCard;
  /** RFC 8785 canonical bytes: exactly what is served and hashed. */
  readonly bytes: Uint8Array;
  /** Lowercase hex SHA-256 of `bytes` (the CIS-8004 `metadata_hash`). */
  readonly sha256: string;
  /** `<publicBaseUrl>/cards/<sha256>.json`. */
  readonly url: string;
}

/** Normalizes an https origin-with-path (no query, fragment or credentials; no trailing slash). */
export function normalizeBaseUrl(raw: string): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new OnboardError('invalid_input', `publicBaseUrl ${JSON.stringify(raw)} is not a URL`);
  }
  if (u.protocol !== 'https:') throw new OnboardError('invalid_input', 'publicBaseUrl must be https');
  if (u.username !== '' || u.password !== '' || u.search !== '' || u.hash !== '') {
    throw new OnboardError('invalid_input', 'publicBaseUrl must not carry credentials, a query or a fragment');
  }
  return `${u.origin}${u.pathname.replace(/\/+$/, '')}`;
}

/** The content-addressed URL of a card with SHA-256 `sha256`. */
export function cardUrl(publicBaseUrl: string, sha256: string): string {
  if (!/^[0-9a-f]{64}$/.test(sha256)) throw new OnboardError('invalid_input', 'card hash must be 64 lowercase hex digits');
  return `${normalizeBaseUrl(publicBaseUrl)}/cards/${sha256}.json`;
}

/**
 * The ccd-tab/v1 extension: agent-kit's entry (`binding`, `network`, `bureau {index, subindex}`,
 * `sessionKeyNamespace`, `assets`, and for sellers `handshakeUrl` and `termsUrl`), plus what
 * onboarding knows about the agent: its `role`, its agent wallet (CAIP-10) and, for a staged demo
 * agent, `staged: true`. agent-kit's schema keeps unknown params, so every agent reads it the same way.
 */
function ccdTabExtension(input: CcdTabInput, base: string, agentWallet: string): Record<string, unknown> {
  const ext = kitCcdTabExtension({
    bureau: input.bureau,
    ...(input.role === 'seller'
      ? {
          handshakeUrl: input.handshakeUrl ?? `${base}${HANDSHAKE_WELL_KNOWN}`,
          termsUrl: input.termsUrl ?? `${base}${TERMS_WELL_KNOWN}`,
          ...(input.handshakeBindings === undefined ? {} : { handshakeBindings: input.handshakeBindings }),
        }
      : {}),
  });
  const params: Record<string, unknown> = { ...ext.params, role: input.role, agentWallet: accountCaip10(agentWallet, TESTNET_CAIP2) };
  if (input.staged === true) params.staged = true;
  return { uri: ext.uri, description: ext.description, required: false, params };
}

/**
 * Builds the card, checks it against the A2A v1.0 schema and the wallet rule, and returns its
 * canonical bytes, hash and content-addressed URL.
 */
export function buildAgentCard(input: AgentCardInput): BuiltCard {
  const base = normalizeBaseUrl(input.publicBaseUrl);
  if (!isAccountAddress(input.agentWallet)) throw new OnboardError('invalid_input', 'agentWallet is not an account address');
  if (input.ccdTab?.staged === true && !/\bSTAGED\b/.test(input.description)) {
    throw new OnboardError('card_invalid', 'a staged agent must say STAGED in its description');
  }
  const extensions: Record<string, unknown>[] = [];
  const card: Record<string, unknown> = {
    name: input.name,
    description: input.description,
    supportedInterfaces: input.interfaces ?? [{ url: `${base}${A2A_JSONRPC_PATH}`, protocolBinding: 'JSONRPC', protocolVersion: A2A_PROTOCOL_VERSION }],
    version: input.version ?? '1.0.0',
    capabilities: { streaming: false, pushNotifications: false, extensions },
    defaultInputModes: input.defaultInputModes ?? ['application/json'],
    defaultOutputModes: input.defaultOutputModes ?? ['application/json'],
    skills: input.skills,
  };
  if (input.provider !== undefined) card.provider = { organization: input.provider.organization, url: input.provider.url };
  if (input.documentationUrl !== undefined) card.documentationUrl = input.documentationUrl;
  if (input.iconUrl !== undefined) card.iconUrl = input.iconUrl;
  if (input.services !== undefined && input.services.length > 0) card.services = input.services;
  if (input.badge !== undefined) {
    const ext = badgeExtensionSchema.safeParse(input.badge.extension);
    if (!ext.success) throw new OnboardError('badge_invalid', 'the badge extension is malformed');
    if (ext.data.params.agentWallet !== accountCaip10(input.agentWallet, TESTNET_CAIP2)) {
      throw new OnboardError('badge_invalid', 'the badge names another wallet than the agent wallet');
    }
    extensions.push(ext.data);
    card.registrations = input.badge.registrations;
  }
  if (input.ccdTab !== undefined) extensions.push(ccdTabExtension(input.ccdTab, base, input.agentWallet));
  const parsed = agentCardSchema.safeParse(card);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new OnboardError('card_invalid', `card does not match A2A v1.0: ${issue?.path.join('.') ?? ''} ${issue?.message ?? ''}`.trim());
  }
  const bytes = jcsBytes(parsed.data);
  if (bytes.length > MAX_CARD_BYTES) throw new OnboardError('card_invalid', `card is ${bytes.length} bytes, over ${MAX_CARD_BYTES}`);
  const sha256 = sha256Hex(bytes);
  return { card: parsed.data, bytes, sha256, url: `${base}/cards/${sha256}.json` };
}

/**
 * `built` with `signature` appended to its `signatures` (spec §2.12): the signed card's canonical
 * bytes, hash and content-addressed URL. The signature covers the card's A2A members, so the card
 * must not change after it is signed; this only appends.
 */
export function signBuiltCard(built: BuiltCard, signature: AgentCardSignatureJson): BuiltCard {
  const parsed = agentCardSchema.safeParse(withCardSignature(built.card, signature));
  if (!parsed.success) throw new OnboardError('card_invalid', 'the signed card does not match A2A v1.0');
  const bytes = jcsBytes(parsed.data);
  if (bytes.length > MAX_CARD_BYTES) throw new OnboardError('card_invalid', `the signed card is ${bytes.length} bytes, over ${MAX_CARD_BYTES}`);
  const sha256 = sha256Hex(bytes);
  return { card: parsed.data, bytes, sha256, url: `${built.url.slice(0, built.url.lastIndexOf('/cards/'))}/cards/${sha256}.json` };
}
