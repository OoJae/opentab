/**
 * `GET /agents.json` (server/agents.ts): what the web server reads about OpenTab's agents for the
 * /agents and /verify pages, with the CLI's own reads.
 *
 * - the card at each agent's on-chain agent_uri: agent_uri may name any origin, and the page's
 *   Content Security Policy (connect-src) allows only its own services and the node, so the server
 *   fetches it with @opentab/registry's SSRF-safe fetch and passes the exact bytes on;
 * - the CIS-8 registrations of the card's signing keys (`ownerOfKey` on `<12801,0>`), the reads
 *   `verify agents` makes for the signature check (a browser could read them over gRPC-web, but
 *   the CLI's code for them needs Node.js);
 * - the hosted check-badge's verdict (it answers any origin; the CLI's read needs Node.js too);
 * - and its own `agentOf` read, which the page uses only when it cannot read the node itself.
 *
 * The page does not take the server's word for any check: it reads the registry from the node
 * itself, hashes the card bytes, verifies the card's JWS and applies the CIS-8 binding rules to the
 * registrations, with the CLI's own code (lib/agentChecks.ts). Each read is either a value or the
 * reason it failed, so one failed read never hides the others.
 */
import { z } from 'zod';
import { accountAddress, hash32, hexUpTo, isoTime, u64String } from './schemas.js';

export const AGENT_READS_FORMAT = 'opentab-agent-reads/v1';
/** Same-origin path of the server's reads. */
export const AGENT_READS_PATH = '/agents.json';
/** Longest agent_uri passed on (OpenTab's are short https URLs). */
export const MAX_AGENT_URI_CHARS = 4096;
/** Longest reason or issue text passed on. */
export const MAX_REASON_CHARS = 600;
/** The registry's card limit (64 KiB) as unpadded base64url. */
const MAX_CARD_BASE64 = Math.ceil((64 * 1024 * 4) / 3);
/** At most 64 agents of at most one card each, plus the other fields: a bound for the browser's read. */
export const MAX_AGENT_READS_CHARS = 64 * (MAX_CARD_BASE64 + 16_384);

const reason = z.string().max(MAX_REASON_CHARS);
const failed = z.strictObject({ ok: z.literal(false), error: reason });
/**
 * A card fetch that failed; `outOfTime` when the server's refresh deadline (45 s) ended it
 * unanswered (the CLI's `CardResult.outOfTime`): the page then leaves the card "not checked", as
 * `verify agents` does, instead of failing it. Absent from servers that predate it.
 */
const cardFailed = z.strictObject({ ok: z.literal(false), error: reason, outOfTime: z.literal(true).optional() });

/** The server's CIS-8004 `agentOf` answer, as @opentab/registry's AgentView has it. */
export const serverAgentViewSchema = z.strictObject({
  ownerAccount: accountAddress,
  agentWallet: accountAddress.nullable(),
  agentUri: z.string().max(MAX_AGENT_URI_CHARS).nullable(),
  metadataHash: hash32.nullable(),
  status: z.enum(['Active', 'Revoked']),
  /** Milliseconds since the Unix epoch. */
  registeredAt: u64String,
  revokedAt: u64String.nullable(),
  revocationReason: z.string().max(1024).nullable(),
});
export type ServerAgentView = z.infer<typeof serverAgentViewSchema>;

const registrationSchema = z.strictObject({
  status: z.enum(['Active', 'Revoked']),
  owner: accountAddress,
  /** The registration's serialized ExternalKeyId (what `ownerOfKey` takes), lowercase hex. */
  externalKey: hexUpTo(512),
});

export const agentReadSchema = z.strictObject({
  tokenId: u64String,
  /** `agentOf` at the node's last finalized block; `view` is null when no agent has the id. */
  chain: z.union([z.strictObject({ ok: z.literal(true), view: serverAgentViewSchema.nullable() }), failed]),
  /** The card at the agent_uri, as base64url of its exact bytes; null when there was no https agent_uri to fetch. */
  card: z.union([z.strictObject({ ok: z.literal(true), url: z.string().max(MAX_AGENT_URI_CHARS), body: z.string().max(MAX_CARD_BASE64).regex(/^[A-Za-z0-9_-]*$/) }), cardFailed]).nullable(),
  /**
   * `ownerOfKey` for the card's signing keys, by serialized ExternalKeyId (hex), in the order
   * `readCardSigners` read them; null when no read was needed (no pinned card, no OpenTab signature).
   */
  signers: z
    .union([z.strictObject({ ok: z.literal(true), keys: z.array(z.strictObject({ keyId: hexUpTo(512), registration: registrationSchema.nullable() })).max(4) }), failed])
    .nullable(),
  /** The hosted check-badge's verdict, as `verify agents` reads it. */
  hostedBadge: z.union([
    z.strictObject({ ok: z.literal(true), url: z.string().max(512), badgeValid: z.boolean(), cardSha256: hash32.nullable(), issues: z.array(reason).max(50) }),
    failed,
  ]),
});
export type AgentRead = z.infer<typeof agentReadSchema>;

export const agentReadsSchema = z.strictObject({
  format: z.literal(AGENT_READS_FORMAT),
  network: z.literal('testnet'),
  /** When the server started these reads. */
  readAt: isoTime,
  /** Why nothing was read (the node is not on testnet or did not answer); null otherwise. */
  error: reason.nullable(),
  agents: z.array(agentReadSchema).max(64),
});
export type AgentReads = z.infer<typeof agentReadsSchema>;
