/**
 * The CLI's check of a badge a setAgentURI pinned (`expect.badgeValid`, expectRules.ts): the agent
 * as the registry held it at the end of the transaction's block (`agentOf` at that block: owner,
 * agentWallet, the pinned URI and hash), the card served at that URI now (https only, SSRF-safe and
 * retried, liveCards.ts), and @opentab/registry's `evaluateBadge`, the local recomputation that
 * mirrors the hosted check-badge. Valid means every hosted-equivalent check passes and the card's
 * agentWallet is the registry's.
 *
 * The card is fetched now, not at the block: a pin stays good only while its host keeps serving the
 * bytes it pinned, and a host that stopped is reported as such. A later setAgentURI of the same
 * agent does not change the verdict, which is about the agent as this transaction left it. A fetch
 * that the command's deadline ended unanswered decides nothing: it throws an OutOfTimeError
 * (deadline.ts), and `verify demo` reports the transaction "not checked".
 *
 * pinnedBadge.ts loads this module on first use: it brings in the SSRF-safe fetch (undici), which a
 * `verify demo` of a record without a pinned badge never needs.
 */
import { accountAddressToBase58, type AgentView as CodecAgentView, toHex } from '@opentab/codec';
import { type AgentView, type CardFetch, evaluateBadge } from '@opentab/registry';
import { fetchCard as liveFetch } from '../liveCards.js';
import type { VerifyChain } from './chain.js';
import type { PinnedCard } from './common.js';
import { OutOfTimeError } from './deadline.js';

/** Fetches a card at an https URI: `{ ok, body }` or `{ ok: false, error }`, `outOfTime` when the deadline ended it. */
export type PinnedCardFetch = (uri: string) => Promise<{ ok: true; body: Uint8Array } | { ok: false; error: string; outOfTime?: true }>;

/** The registry package's view of an agent, from the codec's decoding of `agentOf`. */
export function registryAgentView(v: CodecAgentView): AgentView {
  return {
    tokenId: v.tokenId,
    ownerAccount: accountAddressToBase58(v.ownerAccount),
    agentUri: v.agentUri,
    metadataHash: v.metadataHash === null ? null : toHex(v.metadataHash),
    // Not read by the badge rules.
    externalReference: null,
    agentWallet: v.agentWallet === null ? null : accountAddressToBase58(v.agentWallet),
    status: v.status,
    registeredAt: v.registeredAt,
    revokedAt: v.revokedAt,
    revocationReason: v.revocationReason,
    onChainMetadata: [],
  };
}

/** The verdict over the agent at the block and the card fetched now; `pin` names what was pinned. */
export async function pinnedVerdict(chain: VerifyChain, pin: PinnedCard, fetchCard: PinnedCardFetch = (uri) => liveFetch(uri)): Promise<{ valid: boolean; detail: string }> {
  if (chain.registryAgent === undefined) return { valid: false, detail: 'this verifier reads no CIS-8004 registry' };
  const view = await chain.registryAgent(pin.tokenId, pin.blockHash);
  if (view === null) return { valid: false, detail: `no agent ${pin.tokenId} at block ${pin.blockHash}` };
  const agent = registryAgentView(view);
  // The block's own state: a later URIUpdated in the same block would make this another pin.
  if (agent.agentUri !== pin.agentUri || agent.metadataHash !== pin.metadataHash) {
    return { valid: false, detail: `the agent at the end of the block names ${agent.agentUri ?? 'no URI'} and ${agent.metadataHash ?? 'no hash'}, not this pin` };
  }
  const fetched = await fetchCard(pin.agentUri);
  if (!fetched.ok && fetched.outOfTime === true) throw new OutOfTimeError(`card at ${pin.agentUri}: ${fetched.error}`);
  const card: CardFetch = fetched.ok ? { ok: true, uri: pin.agentUri, body: fetched.body } : { ok: false, uri: pin.agentUri, error: fetched.error };
  const verdict = evaluateBadge(pin.tokenId, agent, card);
  const valid = verdict.badgeValid && verdict.walletMatches;
  const detail = valid ? `card ${verdict.card?.sha256 ?? ''} at ${pin.agentUri}, badge ${verdict.badge}` : verdict.issues.join('; ') || 'the card agentWallet is not the registry wallet';
  return { valid, detail };
}
