/**
 * TEST-ONLY report subjects: owners and agents with badge-valid A2A cards, their registry views
 * and their indexer records, derived from public labels. Hosts are example.com; nothing is real.
 */
import { BADGE_EXTENSION_URI, encodeAgentCard } from '@opentab/agent-kit';
import { sha256, toHex, utf8 } from '@opentab/codec';
import { testAccount } from '@opentab/e2e-local';
import type { AgentDetail, AgentSummary, WalletHistory } from '@opentab/indexer-client';
import { accountCaip10, agentBadge, type AgentView, CIS8, CIS8004, contractCaip, HOSTED_REST_BASE, TESTNET_CAIP2 } from '@opentab/registry';

export const DAY = 86_400_000;

/** A base58 address for `label` (TEST-ONLY). */
export function addr(label: string): string {
  return testAccount(`agents e2e ${label}`).address;
}

export interface Subject {
  readonly token: bigint;
  readonly owner: string;
  readonly wallet: string;
  readonly uri: string;
  readonly card: Uint8Array;
  readonly view: AgentView;
  readonly summary: AgentSummary;
  readonly detail: AgentDetail;
  readonly walletHistory: WalletHistory;
}

const iso = (ms: number): string => new Date(ms).toISOString();
const txOf = (label: string): string => toHex(sha256(utf8(label)));

/** A valid A2A v1.0 card with a well-formed Concordium badge block naming `wallet`. */
export function cardFor(token: bigint, owner: string, wallet: string): Uint8Array {
  const badge = agentBadge(token);
  return encodeAgentCard({
    name: `Agent ${token}`,
    description: `Test agent ${token} that answers registry questions.`,
    version: '1.0.0',
    supportedInterfaces: [{ url: `https://agents.example.com/${token}/a2a/v1`, protocolBinding: 'JSONRPC', protocolVersion: '1.0' }],
    capabilities: {
      extensions: [
        {
          uri: BADGE_EXTENSION_URI,
          params: {
            tokenAddress: `${TESTNET_CAIP2}/cis-2:${badge}`,
            owner: { account: accountCaip10(owner) },
            agentWallet: accountCaip10(wallet),
            contracts: { cis8004: contractCaip(CIS8004.address), cis8: contractCaip(CIS8.address) },
            verify: 'Recompute the badge from the registry.',
            verification: { verifyUrl: `${HOSTED_REST_BASE}/v1/check-badge/${badge}?network=testnet` },
          },
        },
      ],
    },
    defaultInputModes: ['text/plain'],
    defaultOutputModes: ['text/plain'],
    skills: [],
  });
}

/** One subject; every third one changed its agentWallet two days before `now`. */
export function subject(token: bigint, owner: string, wallet: string, now: number, ours = false): Subject {
  const card = cardFor(token, owner, wallet);
  const uri = `https://cards.example.com/agents/${token}.json`;
  const view: AgentView = {
    tokenId: token,
    ownerAccount: owner,
    agentUri: uri,
    metadataHash: toHex(sha256(card)),
    externalReference: null,
    agentWallet: wallet,
    status: 'Active',
    registeredAt: BigInt(now - 90 * DAY),
    revokedAt: null,
    revocationReason: null,
    onChainMetadata: [],
  };
  const summary: AgentSummary = {
    token: token.toString(),
    owner,
    agentWallet: wallet,
    uri,
    status: 'Active',
    registeredAt: iso(now - 90 * DAY),
    updatedAt: iso(now - 10 * DAY),
    badge: { valid: true, source: 'local', checkedAt: iso(now - 3_600_000), reasons: [] },
    ours,
  };
  const history: AgentDetail['history'] = [{ kind: 'registered', txHash: txOf(`reg ${token}`), blockHeight: '100', at: iso(now - 90 * DAY), data: { owner } }];
  if (token % 3n === 0n) history.push({ kind: 'walletChanged', txHash: txOf(`wal ${token}`), blockHeight: '200', at: iso(now - 2 * DAY), data: { wallet } });
  return {
    token,
    owner,
    wallet,
    uri,
    card,
    view,
    summary,
    detail: { ...summary, history, keys: [] },
    walletHistory: { items: [{ wallet, txHash: txOf(`wh ${token}`), at: iso(now - 60 * DAY) }] },
  };
}

/** Eight external agents under three owners (6, 1, 1), plus `extra` subjects (the team's own). */
export function population(now: number, extra: readonly Subject[] = []): Subject[] {
  const owners = [addr('owner A'), addr('owner B'), addr('owner C')] as const;
  const counts = [6, 1, 1] as const;
  const out: Subject[] = [];
  let token = 1000n;
  counts.forEach((n, i) => {
    for (let k = 0; k < n; k++, token++) out.push(subject(token, owners[i] as string, addr(`wallet of ${token}`), now));
  });
  return [...out, ...extra];
}

/** A RiskRecord echoing what a subject's card says (what the extraction model returns). */
export function riskRecordFor(s: Subject): Record<string, unknown> {
  return {
    purpose: 'Answers registry questions.',
    declaredWallet: s.wallet,
    declaredEndpoints: [`https://agents.example.com/${s.token}/a2a/v1`],
    declaredProtocolVersion: '1.0',
    paymentClaims: [],
    instructionsToAgents: false,
    concerns: ['No pricing is stated on the card.'],
  };
}

/** The synthesis model's prose. */
export const PROSE = {
  summary: 'Most agents in scope have cards that match their registry records.',
  findings: 'A few agents changed their agentWallet recently.\n\nCard extraction agreed with the deterministic parse.',
  method: 'Scout bought registry history from Meter with tab vouchers and recomputed every badge.',
  limitations: 'This is a local simulation with test-grade identities.',
};
