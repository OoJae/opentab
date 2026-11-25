/**
 * Local badge recomputation: read the agent on chain, fetch the card bytes from `agent_uri` with the
 * SSRF-safe fetch, compare SHA-256(bytes) with `metadata_hash`, check the badge block in the card,
 * and check that the card's `agentWallet` equals the registry wallet.
 *
 * The check names mirror the hosted check-badge verdict so the two can be compared field by field;
 * `wallet_matches` is OpenTab's extra check. `badgeValid` covers the hosted-equivalent checks only.
 */
import { sha256 } from '@noble/hashes/sha2.js';
import { accountCaip10, agentBadge, contractCaip, isAccountAddress } from './address.js';
import { toHex, toU64 } from './bytes.js';
import type { AgentView } from './cis8004.js';
import { BADGE_EXTENSION_URI, CIS8, CIS8004, HOSTED_REST_BASE, TESTNET_CAIP2 } from './constants.js';
import { safeFetch, SafeFetchError, SAFE_FETCH_DEFAULTS, type SafeFetchOptions } from './safeFetch.js';

export interface CardFetch {
  /** True when the card bytes were obtained (HTTP 200, or a decodable data: URI). */
  readonly ok: boolean;
  readonly uri: string;
  readonly finalUrl?: string;
  readonly status?: number;
  readonly body?: Uint8Array;
  readonly error?: string;
}

export interface BadgeChecks {
  readonly on_chain_agent_found: boolean;
  readonly status_active: boolean;
  readonly has_agent_uri: boolean;
  readonly card_fetched: boolean;
  readonly hash_matches_on_chain: boolean;
  readonly badge_present: boolean;
  readonly badge_embedding: 'extension' | 'legacy' | 'none';
  readonly badge_well_formed: boolean;
  readonly token_address_matches: boolean;
  readonly owner_matches: boolean;
  readonly contracts_match: boolean;
  readonly verify_present: boolean;
  readonly extension_conformant: boolean;
  readonly verification_present: boolean;
  readonly verify_url_matches: boolean;
  /** OpenTab: the card's `agentWallet` equals the registry's `agent_wallet` (both present). */
  readonly wallet_matches: boolean;
}

export interface BadgeVerdict {
  readonly tokenId: bigint;
  readonly badge: string;
  /** Every hosted-equivalent check passed (`wallet_matches` is reported separately). */
  readonly badgeValid: boolean;
  readonly walletMatches: boolean;
  readonly checks: BadgeChecks;
  readonly issues: readonly string[];
  readonly onChain: {
    readonly ownerAccount: string;
    readonly agentWallet: string | null;
    readonly status: 'Active' | 'Revoked';
    readonly agentUri: string | null;
    readonly metadataHash: string | null;
  } | null;
  readonly card: {
    readonly uri: string;
    readonly finalUrl: string | undefined;
    readonly status: number | undefined;
    readonly sha256: string | undefined;
    readonly size: number | undefined;
    readonly wallet: string | null;
  } | null;
}

const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function percentDecodeToBytes(s: string): Uint8Array {
  const out: number[] = [];
  const enc = new TextEncoder();
  let i = 0;
  while (i < s.length) {
    if (s[i] === '%' && /^[0-9a-fA-F]{2}$/.test(s.slice(i + 1, i + 3))) {
      out.push(Number.parseInt(s.slice(i + 1, i + 3), 16));
      i += 3;
      continue;
    }
    const ch = String.fromCodePoint(s.codePointAt(i) as number);
    out.push(...enc.encode(ch));
    i += ch.length;
  }
  return Uint8Array.from(out);
}

/** Decode an RFC 2397 `data:` URI to bytes, or `null` if it is malformed. */
export function decodeDataUri(uri: string): Uint8Array | null {
  const m = /^data:([^,]*),(.*)$/s.exec(uri);
  if (!m) return null;
  const meta = m[1] as string;
  const data = m[2] as string;
  if (/;base64$/i.test(meta)) {
    let clean: string;
    try {
      clean = decodeURIComponent(data).replace(/\s+/g, '');
    } catch {
      return null;
    }
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(clean) || clean.length % 4 === 1) return null;
    return Uint8Array.from(Buffer.from(clean, 'base64'));
  }
  return percentDecodeToBytes(data);
}

/**
 * Fetch an agent card. `https:` goes through {@link safeFetch}; `data:` URIs are decoded locally
 * (same size cap); any other scheme is refused. Never throws.
 */
export async function fetchAgentCard(uri: string, opts: SafeFetchOptions = {}): Promise<CardFetch> {
  const maxBytes = opts.maxBytes ?? SAFE_FETCH_DEFAULTS.maxBytes;
  if (uri.startsWith('data:')) {
    const body = decodeDataUri(uri);
    if (body === null) return { ok: false, uri, error: 'malformed data: URI' };
    if (body.length > maxBytes) return { ok: false, uri, error: `data: URI exceeds ${maxBytes} bytes` };
    return { ok: true, uri, body };
  }
  try {
    const res = await safeFetch(uri, opts);
    if (res.status !== 200) return { ok: false, uri, finalUrl: res.url, status: res.status, body: res.body, error: `HTTP ${res.status}` };
    return { ok: true, uri, finalUrl: res.url, status: res.status, body: res.body };
  } catch (e) {
    const msg = e instanceof SafeFetchError ? e.message : `fetch failed: ${(e as Error)?.message ?? String(e)}`;
    return { ok: false, uri, error: msg };
  }
}

/** Parse a CAIP-10 account (`ccd:<chain>:<base58>`) on `chain`; `null` otherwise. */
export function parseCaip10Account(v: unknown, chain: string = TESTNET_CAIP2): string | null {
  if (typeof v !== 'string' || !v.startsWith(`${chain}:`)) return null;
  const addr = v.slice(chain.length + 1);
  return isAccountAddress(addr) ? addr : null;
}

/** Accepted `verification.verifyUrl` values for a badge on the hosted service. */
export function acceptedVerifyUrls(badge: string): ReadonlySet<string> {
  const urls = new Set<string>();
  for (const path of ['check-badge', 'badge-check']) {
    urls.add(`${HOSTED_REST_BASE}/v1/${path}/${badge}`);
    urls.add(`${HOSTED_REST_BASE}/v1/${path}/${badge}?network=testnet`);
  }
  return urls;
}

/**
 * Pure verdict from an on-chain record and a fetched card. `agent` is `null` when the agent does not
 * exist; `card` is `null` when no fetch was attempted (no agent_uri).
 */
export function evaluateBadge(
  tokenIdInput: bigint | number | string,
  agent: AgentView | null,
  card: CardFetch | null,
  chain: string = TESTNET_CAIP2,
): BadgeVerdict {
  const tokenId = toU64(tokenIdInput, 'token id');
  const badge = agentBadge(tokenId);
  const issues: string[] = [];
  const checks = {
    on_chain_agent_found: agent !== null,
    status_active: agent?.status === 'Active',
    has_agent_uri: typeof agent?.agentUri === 'string' && agent.agentUri.length > 0,
    card_fetched: false,
    hash_matches_on_chain: false,
    badge_present: false,
    badge_embedding: 'none' as 'extension' | 'legacy' | 'none',
    badge_well_formed: false,
    token_address_matches: false,
    owner_matches: false,
    contracts_match: false,
    verify_present: false,
    extension_conformant: false,
    verification_present: false,
    verify_url_matches: false,
    wallet_matches: false,
  };
  if (!agent) issues.push('agent not found on chain');
  else if (agent.status !== 'Active') issues.push('agent is revoked');
  if (agent && !checks.has_agent_uri) issues.push('agent has no agent_uri');

  let cardHash: string | undefined;
  let cardWallet: string | null = null;
  if (card) {
    checks.card_fetched = card.ok && card.body !== undefined;
    if (!checks.card_fetched) issues.push(`card not fetched: ${card.error ?? 'unknown error'}`);
  }
  if (card?.ok && card.body) {
    cardHash = toHex(sha256(card.body));
    if (agent?.metadataHash) {
      checks.hash_matches_on_chain = cardHash === agent.metadataHash.toLowerCase();
      if (!checks.hash_matches_on_chain) issues.push('card SHA-256 differs from on-chain metadata_hash');
    } else issues.push('agent has no metadata_hash');

    let json: unknown;
    try {
      json = JSON.parse(UTF8.decode(card.body));
    } catch {
      issues.push('card is not valid UTF-8 JSON');
    }
    let params: Record<string, unknown> | undefined;
    if (isObject(json)) {
      const caps = json.capabilities;
      const exts = isObject(caps) && Array.isArray(caps.extensions) ? caps.extensions : [];
      const ext = exts.find((e): e is Record<string, unknown> => isObject(e) && e.uri === BADGE_EXTENSION_URI);
      if (ext) {
        checks.badge_present = true;
        checks.badge_embedding = 'extension';
        if (isObject(ext.params)) params = ext.params;
        checks.extension_conformant =
          isObject(ext.params) && (ext.required === undefined || typeof ext.required === 'boolean');
        if (!checks.extension_conformant) issues.push('badge extension is not conformant');
      } else if (isObject(json.concordium)) {
        checks.badge_present = true;
        checks.badge_embedding = 'legacy';
        params = json.concordium;
        issues.push('badge uses the legacy top-level embedding');
      } else issues.push('card has no Concordium badge');
    }
    if (params) {
      const owner = params.owner;
      const contracts = params.contracts;
      checks.badge_well_formed =
        typeof params.tokenAddress === 'string' &&
        isObject(owner) &&
        typeof owner.account === 'string' &&
        isObject(contracts) &&
        typeof contracts.cis8004 === 'string' &&
        typeof contracts.cis8 === 'string';
      if (!checks.badge_well_formed) issues.push('badge block is malformed');
      checks.token_address_matches = params.tokenAddress === `${chain}/cis-2:${badge}`;
      if (!checks.token_address_matches) issues.push('badge tokenAddress does not match');
      checks.owner_matches = agent !== null && isObject(owner) && owner.account === accountCaip10(agent.ownerAccount, chain);
      if (!checks.owner_matches) issues.push('badge owner does not match the on-chain owner');
      checks.contracts_match =
        isObject(contracts) &&
        contracts.cis8004 === contractCaip(CIS8004.address, chain) &&
        contracts.cis8 === contractCaip(CIS8.address, chain);
      if (!checks.contracts_match) issues.push('badge contracts do not match');
      checks.verify_present = typeof params.verify === 'string' && params.verify.length > 0;
      if (!checks.verify_present) issues.push('badge has no verify text');
      const verification = params.verification;
      checks.verification_present = isObject(verification);
      if (!checks.verification_present) issues.push('badge has no verification block');
      checks.verify_url_matches =
        isObject(verification) && typeof verification.verifyUrl === 'string' && acceptedVerifyUrls(badge).has(verification.verifyUrl);
      if (checks.verification_present && !checks.verify_url_matches) issues.push('badge verifyUrl does not match');
      cardWallet = parseCaip10Account(params.agentWallet, chain);
      if (params.agentWallet === undefined) issues.push('badge has no agentWallet');
      else if (cardWallet === null) issues.push('badge agentWallet is not a testnet account');
    }
  }
  checks.wallet_matches = agent !== null && agent.agentWallet !== null && cardWallet !== null && cardWallet === agent.agentWallet;
  if (agent && agent.agentWallet === null) issues.push('registry has no agent_wallet');
  else if (cardWallet !== null && agent && !checks.wallet_matches) issues.push('card agentWallet differs from the registry wallet');

  const { wallet_matches: _w, badge_embedding: embedding, ...hostedEquivalent } = checks;
  const badgeValid = embedding === 'extension' && Object.values(hostedEquivalent).every((v) => v === true);
  return {
    tokenId,
    badge,
    badgeValid,
    walletMatches: checks.wallet_matches,
    checks,
    issues,
    onChain: agent
      ? {
          ownerAccount: agent.ownerAccount,
          agentWallet: agent.agentWallet,
          status: agent.status,
          agentUri: agent.agentUri,
          metadataHash: agent.metadataHash,
        }
      : null,
    card: card
      ? {
          uri: card.uri,
          finalUrl: card.finalUrl,
          status: card.status,
          sha256: cardHash,
          size: card.body?.length,
          wallet: cardWallet,
        }
      : null,
  };
}

export interface RecomputeBadgeOptions {
  /** Options for the card fetch (caps, resolver, test-only allow-list). */
  readonly fetch?: SafeFetchOptions;
  /**
   * Replace the card fetcher: tests, or a caller whose fetcher throws on a failed fetch so that no
   * verdict is evaluated from it (@opentab/handshake's badge verifier, which caches verdicts).
   */
  readonly fetchCard?: (uri: string) => Promise<CardFetch>;
  readonly blockHash?: string;
}

/** Read the agent on chain, fetch its card safely and evaluate the badge. */
export async function recomputeBadge(
  reader: { agentOf(tokenId: bigint, opts?: { blockHash?: string }): Promise<AgentView | null> },
  tokenIdInput: bigint | number | string,
  opts: RecomputeBadgeOptions = {},
): Promise<BadgeVerdict> {
  const tokenId = toU64(tokenIdInput, 'token id');
  const agent = await reader.agentOf(tokenId, opts.blockHash === undefined ? {} : { blockHash: opts.blockHash });
  let card: CardFetch | null = null;
  if (agent?.agentUri) {
    card = await (opts.fetchCard ?? ((u: string) => fetchAgentCard(u, opts.fetch)))(agent.agentUri);
  }
  return evaluateBadge(tokenId, agent, card);
}
