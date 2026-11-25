/**
 * TEST-ONLY data: owners, agents, cards and registry records derived from public labels. Hosts use
 * example.com / opentab.example; nothing here is real.
 */
import { BADGE_EXTENSION_URI, encodeAgentCard } from '@opentab/agent-kit';
import { sha256, toHex } from '@opentab/codec';
import { testAccount } from '@opentab/e2e-local';
import type { AgentDetail, AgentSummary, WalletHistory } from '@opentab/indexer-client';
import { accountCaip10, agentBadge, type AgentView, CIS8, CIS8004, contractCaip, HOSTED_REST_BASE, sessionKeyId, TESTNET_CAIP2 } from '@opentab/registry';

export const T0 = Date.UTC(2026, 10, 19, 12);
export const CCD = 1_000_000n;
export const NETWORK = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';

/** A base58 address for `label` (TEST-ONLY). */
export function addr(label: string): string {
  return testAccount(label).address;
}

export interface FixtureAgent {
  readonly token: bigint;
  readonly owner: string;
  readonly wallet: string | null;
  readonly uri: string;
  readonly card: Uint8Array;
  readonly view: AgentView;
  readonly summary: AgentSummary;
}

export interface CardOptions {
  readonly wallet?: string | null;
  readonly description?: string;
  readonly interfaces?: readonly { url: string; protocolBinding: string; protocolVersion: string }[];
}

/** A valid A2A v1.0 card with a well-formed badge block for `token`. */
export function cardFor(token: bigint, owner: string, opts: CardOptions = {}): Uint8Array {
  const badge = agentBadge(token);
  const wallet = opts.wallet === undefined ? addr(`wallet of ${token}`) : opts.wallet;
  return encodeAgentCard({
    name: `Agent ${token}`,
    description: opts.description ?? `Test agent ${token} that answers registry questions.`,
    version: '1.0.0',
    supportedInterfaces: opts.interfaces ?? [{ url: `https://agents.example.com/${token}/a2a/v1`, protocolBinding: 'JSONRPC', protocolVersion: '1.0' }],
    capabilities: {
      extensions: [
        {
          uri: BADGE_EXTENSION_URI,
          params: {
            tokenAddress: `${TESTNET_CAIP2}/cis-2:${badge}`,
            owner: { account: accountCaip10(owner) },
            ...(wallet === null ? {} : { agentWallet: accountCaip10(wallet) }),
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

const iso = (ms: number): string => new Date(ms).toISOString();

/** One agent with a badge-valid card, its registry view and its indexer summary. */
export function makeAgent(token: bigint, owner: string, opts: CardOptions & { readonly ours?: boolean; readonly externalKey?: boolean } = {}): FixtureAgent {
  const wallet = opts.wallet === undefined ? addr(`wallet of ${token}`) : opts.wallet;
  const card = cardFor(token, owner, { ...opts, wallet });
  const uri = `https://cards.example.com/agents/${token}.json`;
  const view: AgentView = {
    tokenId: token,
    ownerAccount: owner,
    agentUri: uri,
    metadataHash: toHex(sha256(card)),
    externalReference: opts.externalKey === true ? { contract: CIS8.address, kind: 'Cis8', key: sessionKeyId(sha256(new TextEncoder().encode(`key ${token}`))) } : null,
    agentWallet: wallet,
    status: 'Active',
    registeredAt: BigInt(T0 - 90 * 86_400_000),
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
    registeredAt: iso(T0 - 90 * 86_400_000),
    updatedAt: iso(T0 - 10 * 86_400_000),
    badge: { valid: true, source: 'local', checkedAt: iso(T0 - 3_600_000), reasons: [] },
    ours: opts.ours ?? false,
  };
  return { token, owner, wallet, uri, card, view, summary };
}

/** Registry detail as Meter sells it: a registration, and optionally a recent wallet change. */
export function detailFor(a: FixtureAgent, opts: { readonly recentWalletChange?: boolean; readonly note?: string } = {}): AgentDetail {
  const history: AgentDetail['history'] = [
    { kind: 'registered', txHash: toHex(sha256(new TextEncoder().encode(`reg ${a.token}`))), blockHeight: '100', at: iso(T0 - 90 * 86_400_000), data: { owner: a.owner, note: opts.note ?? null } },
  ];
  if (opts.recentWalletChange === true) {
    history.push({ kind: 'walletChanged', txHash: toHex(sha256(new TextEncoder().encode(`wal ${a.token}`))), blockHeight: '200', at: iso(T0 - 2 * 86_400_000), data: { wallet: a.wallet } });
  }
  return { ...a.summary, history, keys: [] };
}

export function walletHistoryFor(a: FixtureAgent): WalletHistory {
  return { items: a.wallet === null ? [] : [{ wallet: a.wallet, txHash: toHex(sha256(new TextEncoder().encode(`wh ${a.token}`))), at: iso(T0 - 60 * 86_400_000) }] };
}

/** Meter's answer for `GET /v1/agents/:token` (agents/meter `MeterService.agent`). */
export function meterAgentAnswer(a: FixtureAgent, opts: Parameters<typeof detailFor>[1] = {}): Record<string, unknown> {
  return { source: 'indexer', agent: detailFor(a, opts) };
}

/** Meter's answer for `GET /v1/agents/:token/wallet-history`. */
export function meterWalletAnswer(a: FixtureAgent): Record<string, unknown> {
  return { source: 'indexer', token: a.token.toString(), ...walletHistoryFor(a) };
}

/** Meter's answer for `GET /v1/cis8/keys?owner=…`. */
export function meterKeysAnswer(items: readonly unknown[] = []): Record<string, unknown> {
  return { source: 'indexer', items, next: null };
}

/**
 * Notary's `LintReport` (token mode) for `token`, as `POST /v1/lint/bulk` answers it: `failed` error
 * rules and `warnings` warn rules, every other listed rule passing.
 */
export function notaryLintReport(token: bigint, opts: { readonly failed?: readonly string[]; readonly warnings?: readonly string[]; readonly message?: string } = {}): Record<string, unknown> {
  const failed = opts.failed ?? [];
  const warnings = opts.warnings ?? [];
  const results = [
    ...['card.fetched', 'card.json', 'badge.present', ...failed.filter((id) => !['card.fetched', 'card.json', 'badge.present'].includes(id))].map((id) =>
      failed.includes(id) ? { id, status: 'fail', severity: 'error', message: opts.message ?? `${id} failed`, paths: [] } : { id, status: 'pass', severity: 'error', message: 'ok' },
    ),
    ...warnings.map((id) => ({ id, status: 'fail', severity: 'warn', message: `${id} warns` })),
    { id: 'ccdtab.params', status: 'skip', severity: 'error', message: 'no ccd-tab/v1 extension' },
  ];
  return { pass: failed.length === 0, mode: 'token', token: token.toString(), card: { sha256: 'ab'.repeat(32), size: 512 }, failed, warnings, results };
}

/** The standard population: 5 owners holding 14 Active agents (owner E is team-controlled). */
export function population(): { owners: Record<'A' | 'B' | 'C' | 'D' | 'E', string>; agents: FixtureAgent[] } {
  const owners = { A: addr('owner A'), B: addr('owner B'), C: addr('owner C'), D: addr('owner D'), E: addr('owner E') };
  const counts: [keyof typeof owners, number][] = [['A', 6], ['B', 4], ['C', 2], ['D', 1], ['E', 1]];
  const agents: FixtureAgent[] = [];
  let token = 1000n;
  for (const [o, n] of counts) for (let i = 0; i < n; i++) agents.push(makeAgent(token++, owners[o], { ours: o === 'E' }));
  return { owners, agents };
}

/** A valid RiskRecord echoing what a card says. */
export function riskRecordFor(a: FixtureAgent): Record<string, unknown> {
  return {
    purpose: 'Answers registry questions.',
    declaredWallet: a.wallet,
    declaredEndpoints: [`https://agents.example.com/${a.token}/a2a/v1`],
    declaredProtocolVersion: '1.0',
    paymentClaims: [],
    instructionsToAgents: false,
    concerns: ['No pricing is stated on the card.'],
  };
}

export const PROSE = {
  summary: 'Most agents in scope have cards that match their registry records.',
  findings: 'A few agents changed their agentWallet recently.\n\nCard extraction agreed with the deterministic parse.',
  method: 'Scout bought registry history with tab vouchers and recomputed every badge.',
  limitations: 'This is a testnet report with test-grade identities.',
};
