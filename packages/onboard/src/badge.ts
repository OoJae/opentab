/**
 * The Concordium badge block of an Agent Card: the A2A extension `concordium-badge/v1` in
 * `capabilities.extensions`, plus the ERC-8004 `registrations` entry the hosted MCP
 * `build_agent_badge` adds next to it.
 *
 * The shape follows what `@opentab/registry`'s `evaluateBadge` checks (and the hosted check-badge
 * verdict it mirrors). {@link localBadgeExtension} builds the same block the hosted MCP returns,
 * field for field, so onboarding can cross-check the two and still work when the MCP is down.
 */
import {
  accountCaip10,
  acceptedVerifyUrls,
  agentBadge,
  BADGE_EXTENSION_URI,
  CIS8,
  CIS8004,
  contractCaip,
  HOSTED_MCP_URL,
  HOSTED_REST_BASE,
  isAccountAddress,
  parseCaip10Account,
  TESTNET_CAIP2,
} from '@opentab/registry';
import { z } from 'zod';
import { OnboardError } from './errors.js';

const MAX_TEXT = 2048;
const text = z.string().min(1).max(MAX_TEXT);

/** `params` of the badge extension. Unknown extra fields (the MCP may carry more) are kept. */
export const badgeParamsSchema = z
  .object({
    tokenAddress: text,
    owner: z.object({ account: text }).loose(),
    agentWallet: text,
    contracts: z.object({ cis8004: text, cis8: text }).loose(),
    verify: text,
    verification: z
      .object({ service: text.optional(), verifyUrl: text, mcp: text.optional(), docs: text.optional() })
      .loose(),
  })
  .loose();

export type BadgeParams = z.infer<typeof badgeParamsSchema>;

/** The A2A extension entry that carries the badge. */
export const badgeExtensionSchema = z
  .object({
    uri: z.literal(BADGE_EXTENSION_URI),
    description: z.string().max(MAX_TEXT),
    required: z.boolean(),
    params: badgeParamsSchema,
  })
  .strict();

export type BadgeExtension = z.infer<typeof badgeExtensionSchema>;

/** ERC-8004 `registrations[]` entry: the agent's id in the CIS-8004 registry. */
export const registrationSchema = z
  .object({ agentId: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER), agentRegistry: text })
  .strict();

export type Registration = z.infer<typeof registrationSchema>;

/** The badge block the card builder inserts: the extension and its registrations entry. */
export interface Badge {
  readonly extension: BadgeExtension;
  readonly registrations: readonly Registration[];
}

export interface BadgeSubject {
  readonly tokenId: bigint;
  /** Base58 owner account. */
  readonly owner: string;
  /** Base58 agent wallet (must differ from the owner). */
  readonly agentWallet: string;
}

const BADGE_DESCRIPTION = 'Verified by Concordium badge — on-chain agent identity in a CIS-8004 registry';
const BADGE_VERIFY = 'Resolve tokenAddress via CIS-8004 agent_of; confirm owner + status=Active + card SHA-256 == metadata_hash.';
const BADGE_DOCS = 'https://docs.concordium.com/en/mainnet/technical-reference/agent-registry/concordium-badge.html';

function assertSubject(s: BadgeSubject): void {
  if (!isAccountAddress(s.owner)) throw new OnboardError('invalid_input', 'owner is not an account address');
  if (!isAccountAddress(s.agentWallet)) throw new OnboardError('invalid_input', 'agentWallet is not an account address');
  if (s.tokenId < 0n || s.tokenId > BigInt(Number.MAX_SAFE_INTEGER)) throw new OnboardError('invalid_input', 'token id out of range');
}

/** The ERC-8004 registrations entry of a testnet CIS-8004 agent. */
export function badgeRegistration(tokenId: bigint): Registration {
  return { agentId: Number(tokenId), agentRegistry: contractCaip(CIS8004.address, TESTNET_CAIP2) };
}

/**
 * The badge block for a testnet agent, exactly as the hosted MCP `build_agent_badge` builds it
 * (`agent_wallet` = the agent wallet, never the owner).
 */
export function localBadge(s: BadgeSubject): Badge {
  assertSubject(s);
  const badge = agentBadge(s.tokenId);
  const extension: BadgeExtension = {
    uri: BADGE_EXTENSION_URI,
    description: BADGE_DESCRIPTION,
    required: false,
    params: {
      tokenAddress: `${TESTNET_CAIP2}/cis-2:${badge}`,
      owner: { account: accountCaip10(s.owner, TESTNET_CAIP2) },
      agentWallet: accountCaip10(s.agentWallet, TESTNET_CAIP2),
      contracts: { cis8004: contractCaip(CIS8004.address, TESTNET_CAIP2), cis8: contractCaip(CIS8.address, TESTNET_CAIP2) },
      verify: BADGE_VERIFY,
      verification: {
        service: 'Concordium Agent Registry',
        verifyUrl: `${HOSTED_REST_BASE}/v1/badge-check/${badge}`,
        mcp: HOSTED_MCP_URL,
        docs: BADGE_DOCS,
      },
    },
  };
  return { extension, registrations: [badgeRegistration(s.tokenId)] };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * Extracts the badge block from the `agent_card_json` that MCP `build_agent_badge` returns
 * (untrusted: parsed strictly, at most 64 KiB).
 */
export function badgeFromMcpCard(cardJson: string): Badge {
  if (cardJson.length > 65_536) throw new OnboardError('badge_invalid', 'MCP card exceeds 64 KiB');
  let card: unknown;
  try {
    card = JSON.parse(cardJson);
  } catch {
    throw new OnboardError('badge_invalid', 'MCP card is not JSON');
  }
  if (!isRecord(card)) throw new OnboardError('badge_invalid', 'MCP card is not an object');
  const caps = card.capabilities;
  const exts = isRecord(caps) && Array.isArray(caps.extensions) ? caps.extensions : [];
  const found = exts.filter((e) => isRecord(e) && e.uri === BADGE_EXTENSION_URI);
  if (found.length !== 1) throw new OnboardError('badge_invalid', `MCP card has ${found.length} badge extensions, expected 1`);
  const extension = badgeExtensionSchema.safeParse(found[0]);
  if (!extension.success) throw new OnboardError('badge_invalid', `MCP badge extension is malformed: ${extension.error.issues[0]?.message ?? ''}`);
  const regs = z.array(registrationSchema).max(16).safeParse(card.registrations ?? []);
  if (!regs.success) throw new OnboardError('badge_invalid', 'MCP card registrations are malformed');
  return { extension: extension.data, registrations: regs.data };
}

/**
 * The problems that would make `badge` fail the registry's badge checks for `s` (empty when it
 * passes): token address, owner, agent wallet, registry contracts, verify text and verify URL.
 */
export function badgeIssues(badge: Badge, s: BadgeSubject): string[] {
  assertSubject(s);
  const p = badge.extension.params;
  const issues: string[] = [];
  const id = agentBadge(s.tokenId);
  if (p.tokenAddress !== `${TESTNET_CAIP2}/cis-2:${id}`) issues.push('tokenAddress does not name this agent');
  if (p.owner.account !== accountCaip10(s.owner, TESTNET_CAIP2)) issues.push('owner does not match');
  if (parseCaip10Account(p.agentWallet, TESTNET_CAIP2) !== s.agentWallet) issues.push('agentWallet does not equal the agent wallet');
  if (p.contracts.cis8004 !== contractCaip(CIS8004.address, TESTNET_CAIP2) || p.contracts.cis8 !== contractCaip(CIS8.address, TESTNET_CAIP2)) {
    issues.push('registry contracts do not match testnet');
  }
  if (!acceptedVerifyUrls(id).has(p.verification.verifyUrl)) issues.push('verifyUrl is not the hosted check-badge URL');
  const reg = badge.registrations.find((r) => r.agentRegistry === contractCaip(CIS8004.address, TESTNET_CAIP2));
  if (reg === undefined || BigInt(reg.agentId) !== s.tokenId) issues.push('registrations entry does not name this agent');
  return issues;
}

/**
 * Field-by-field differences between two badge blocks over the checked fields (what
 * {@link badgeIssues} reads). Used to cross-check the MCP block against {@link localBadge}.
 */
export function badgeDifferences(a: Badge, b: Badge): string[] {
  const pa = a.extension.params;
  const pb = b.extension.params;
  const diffs: string[] = [];
  const pairs: [string, unknown, unknown][] = [
    ['tokenAddress', pa.tokenAddress, pb.tokenAddress],
    ['owner.account', pa.owner.account, pb.owner.account],
    ['agentWallet', pa.agentWallet, pb.agentWallet],
    ['contracts.cis8004', pa.contracts.cis8004, pb.contracts.cis8004],
    ['contracts.cis8', pa.contracts.cis8, pb.contracts.cis8],
    ['verification.verifyUrl', pa.verification.verifyUrl, pb.verification.verifyUrl],
  ];
  for (const [name, x, y] of pairs) if (x !== y) diffs.push(name);
  const ra = JSON.stringify(a.registrations);
  const rb = JSON.stringify(b.registrations);
  if (ra !== rb) diffs.push('registrations');
  return diffs;
}
