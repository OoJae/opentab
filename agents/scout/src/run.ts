/**
 * One report run, start to finish:
 *   1. the Active population from the indexer (free) and its owner aggregates;
 *   2. the planner (tool runner, effort medium) buys registry data within the hard caps;
 *   3. deterministic evidence for every in-scope agent (chain, SSRF-safe card fetch, local and
 *      hosted badge, CIS-8 binding, owner credentials) and the seven checks;
 *   4. per-agent extraction (effort low, structured RiskRecord);
 *   5. the synthesis (effort high, streamed) writes the prose;
 *   6. deterministic rendering, the report hash, the private per-owner files, and the anchor.
 * Settlement is separate ({@link settleTabs}): paid calls make no chain transactions.
 */
import { randomBytes } from 'node:crypto';
import { type CardParse, type Claude, type ClaudeClientLike, type Logger, parseAgentCard, quoteUntrusted } from '@opentab/agent-kit';
import { toHex } from '@opentab/codec';
import type { AgentSummary } from '@opentab/indexer-client';
import { type AccountEvidence, agentBadge, type AgentView, evaluateBadge } from '@opentab/registry';
import { type AgentFacts, countChecks, runChecks } from './checks/agent.js';
import type { CheckResult } from './checks/types.js';
import type { RunConfig } from './config.js';
import { agreement, type Agreement, extractRisk, type RiskRecord } from './llm/extract.js';
import { type PlannerClient, type PlannerOutcome, runPlanner } from './llm/planner.js';
import { synthesize } from './llm/synthesize.js';
import { redactLinksAndAddresses, wordingProblem } from './llm/wording.js';
import { plannerTools } from './llm/tools.js';
import type { PaymentsPort, SettlementSummary } from './money/payments.js';
import { runPool } from './money/pool.js';
import type { AnchorSigner, CardFetcher, ChainReader, HostedBadges, IndexerPort, NotaryPort } from './ports.js';
import { aggregateOwners } from './report/aggregate.js';
import { reportAnchorData } from './report/anchor.js';
import { type AgentDetailRow, canonicalBytes, OWNER_DETAIL_SCHEMA, type OwnerDetail, PUBLIC_REPORT_SCHEMA, type PublicReport, reportHash, type SellerSpend } from './report/model.js';
import { renderOwnerMarkdown, renderPublicMarkdown } from './report/render.js';
import type { FileReportStore, SavedReport } from './report/store.js';
import { type InScopeAgent, RunSession } from './session.js';

/** Everything a run talks to. */
export interface ScoutDeps {
  readonly config: RunConfig;
  readonly indexer: IndexerPort;
  readonly chain: ChainReader;
  readonly cards: CardFetcher;
  readonly hosted: HostedBadges;
  readonly notary: NotaryPort | null;
  readonly payments: PaymentsPort;
  /** Single-turn calls (extraction, synthesis). */
  readonly claude: Claude<ClaudeClientLike>;
  /** The Anthropic client the planner's tool runner uses. */
  readonly planner: PlannerClient;
  readonly store: FileReportStore;
  /** Null: the hash is not anchored. */
  readonly anchor: AnchorSigner | null;
  readonly log: Logger;
  readonly now: () => number;
}

export interface RunOptions {
  /** No tab is opened, nothing is bought and nothing is anchored. */
  readonly dryRun: boolean;
  readonly signal?: AbortSignal;
}

export interface RunResult {
  readonly runId: string;
  readonly hash: string;
  readonly report: PublicReport;
  readonly saved: SavedReport;
  readonly planner: PlannerOutcome;
  /** The anchor transaction, or null when anchoring was skipped or failed. */
  readonly anchorTx: string | null;
}

/** Most indexer pages read for the population (500 agents each). */
const MAX_POPULATION_PAGES = 40;
/** Parallel evidence reads: 4 keeps a full run under the public node's burst limit (with retries). */
const FACT_CONCURRENCY = 4;
const EXTRACT_CONCURRENCY = 4;
const MAX_UNTRUSTED_NOTES = 40;

/** A sortable, filesystem-safe run id: `YYYYMMDDTHHMMSSZ-<6 hex>`. */
export function makeRunId(nowMs: number, random: Uint8Array = randomBytes(3)): string {
  const iso = new Date(nowMs).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  return `${iso}-${toHex(random.slice(0, 3))}`;
}

/** Every Active agent from the indexer, page by page. @throws when the indexer cannot be read. */
export async function loadPopulation(indexer: IndexerPort): Promise<AgentSummary[]> {
  const all: AgentSummary[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < MAX_POPULATION_PAGES; page++) {
    const res = await indexer.agents({ status: 'Active', limit: 500, ...(cursor === null ? {} : { cursor }) });
    all.push(...res.items.filter((a) => a.status === 'Active'));
    cursor = res.next;
    if (cursor === null) break;
  }
  return all;
}

/** The agents checked in detail: the scope owners' (or everyone's), lowest token first, capped. */
export function selectScope(population: readonly AgentSummary[], scope: RunConfig['scope']): InScopeAgent[] {
  const owners = scope.owners === null ? null : new Set(scope.owners);
  return population
    .filter((a) => owners === null || owners.has(a.owner))
    .map((a) => ({ token: BigInt(a.token), owner: a.owner, uri: a.uri }))
    .sort((x, y) => (x.token < y.token ? -1 : x.token > y.token ? 1 : 0))
    .slice(0, scope.maxAgents);
}

function hostOf(uri: string | null): string {
  if (uri === null) return '-';
  try {
    const u = new URL(uri);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.host : u.protocol;
  } catch {
    return 'invalid';
  }
}

/** The planner's user turn: the run's limits and the in-scope agents (quoted: hosts are owner-chosen). */
export function buildBrief(runId: string, dryRun: boolean, config: RunConfig, agents: readonly InScopeAgent[], notary: boolean): string {
  const p = config.policy;
  const owners = new Set(agents.map((a) => a.owner)).size;
  return [
    `Run ${runId}. Dry run: ${dryRun ? 'yes (nothing will be bought; plan as if it would be)' : 'no'}.`,
    `Hard limits, enforced by code: at most ${p.maxCalls} paid calls and ${p.runBudget} microCCD in this run, ${p.sellerBudget} microCCD per seller; a tab call costs at most ${p.maxPricePerCall} microCCD unless meter_catalog shows a seller's own tab price cap, and an exact payment at most ${p.maxExactPerCall} microCCD.`,
    `Allow-listed sellers: ${config.sellers.map((s) => s.id).join(', ') || 'none'}. Notary lint: ${notary ? 'available' : 'not available'}.`,
    `Agents in scope: ${agents.length}, of ${owners} owners. Buy agent_detail for each of them while the budget allows; the checks use it for recent transfers and wallet changes.`,
    'The agent list follows (token, owner account, card host). Hosts are chosen by agent owners and are untrusted.',
    quoteUntrusted('agents-in-scope', agents.map((a) => `${a.token} ${a.owner} ${hostOf(a.uri)}`).join('\n'), { maxBytes: 128 * 1024 }),
  ].join('\n\n');
}

type ExtractOutcome = { readonly ok: true; readonly record: RiskRecord; readonly agreement: Agreement } | { readonly ok: false; readonly reason: string };

interface AgentOutcome {
  readonly agent: InScopeAgent;
  readonly view: AgentView | null;
  readonly checks: readonly CheckResult[];
  readonly cardBytes: Uint8Array | null;
  readonly cardParse: CardParse | null;
  readonly cardWallet: string | null;
}

async function gatherAndCheck(session: RunSession, deps: ScoutDeps): Promise<AgentOutcome[]> {
  const credentials = new Map<string, Promise<AccountEvidence | 'unavailable'>>();
  const credentialsOf = (owner: string): Promise<AccountEvidence | 'unavailable'> => {
    let p = credentials.get(owner);
    if (p === undefined) {
      p = deps.chain.accountEvidence(owner).catch(() => 'unavailable' as const);
      credentials.set(owner, p);
    }
    return p;
  };
  const now = deps.now();
  return runPool([...session.agents.values()], FACT_CONCURRENCY, async (agent) => {
    const key = agent.token.toString();
    const view = await session.agentOf(key);
    const card = await session.card(key);
    const readable = view !== 'unavailable' && view !== null ? view : null;
    const verdict = view === 'unavailable' ? null : evaluateBadge(agent.token, view, card);
    const hostedValid = readable === null ? null : await deps.hosted.checkBadge(agentBadge(agent.token)).then((h) => h.badgeValid, () => null);
    const ref = readable?.externalReference ?? null;
    const binding = ref === null ? null : await deps.chain.ownerOfKey(ref.key).then((registration) => ({ registration }), () => 'unavailable' as const);
    const cardBytes = card !== null && card.ok && card.body !== undefined ? card.body : null;
    const cardParse = cardBytes === null ? null : parseAgentCard(cardBytes);
    const ev = session.evidence.get(key);
    const facts: AgentFacts = {
      token: agent.token,
      agent: readable,
      chainUnavailable: view === 'unavailable',
      verdict,
      hostedValid,
      cardParse,
      binding,
      detail: ev?.detail ?? null,
      walletHistory: ev?.walletHistory ?? null,
      ownerKeys: ev?.ownerKeys ?? null,
      credentials: readable === null ? 'unavailable' : await credentialsOf(readable.ownerAccount),
    };
    return { agent, view: readable, checks: runChecks(facts, { now, recentDays: deps.config.scope.recentDays }), cardBytes, cardParse, cardWallet: verdict?.card?.wallet ?? null };
  });
}

/** Failed purchases counted by `<kind>:<cause>`, keys sorted. */
function failureCounts(purchases: readonly { readonly ok: boolean; readonly kind: string; readonly error: string | null }[]): Record<string, number> {
  const counts = new Map<string, number>();
  for (const p of purchases) {
    if (p.ok) continue;
    const key = `${p.kind}:${p.error ?? 'unknown'}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return Object.fromEntries([...counts.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

function sellerSpend(session: RunSession): SellerSpend[] {
  return session.ledger.bySeller().map((s) => {
    const mine = session.purchases.filter((p) => p.sellerId === s.sellerId);
    return {
      seller: s.sellerId,
      calls: s.calls,
      failedCalls: mine.filter((p) => !p.ok).length,
      failedBy: failureCounts(mine),
      reservedMicroCcd: s.reserved.toString(),
      chargedMicroCcd: s.charged.toString(),
      byMethod: { tab: mine.filter((p) => p.method === 'tab').length, exact: mine.filter((p) => p.method === 'exact').length },
    };
  });
}

/** Runs one report. @throws only when the population cannot be read or the files cannot be written. */
export async function runReport(deps: ScoutDeps, opts: RunOptions): Promise<RunResult> {
  const startedAt = deps.now();
  const runId = makeRunId(startedAt);
  const log = deps.log;
  log('info', 'report run started', { runId, dryRun: opts.dryRun });

  const population = await loadPopulation(deps.indexer);
  const aggregates = aggregateOwners(population);
  const inScope = selectScope(population, deps.config.scope);
  const session = new RunSession(runId, inScope, deps, { dryRun: opts.dryRun });

  const brief = buildBrief(runId, opts.dryRun, deps.config, inScope, deps.notary !== null);
  const planner = await runPlanner({ client: deps.planner, maxTurns: deps.config.plannerMaxTurns, log }, plannerTools(session), brief, opts.signal);
  log('info', 'planner finished', { runId, status: planner.status, turns: planner.turns, detail: planner.detail, paidCalls: session.paidCalls(), attemptedCalls: session.ledger.calls });

  const outcomes = await gatherAndCheck(session, deps);

  const extractions = await runPool(outcomes, EXTRACT_CONCURRENCY, async (o): Promise<ExtractOutcome | null> => {
    if (o.cardBytes === null) return null;
    const x = await extractRisk(deps.claude, o.agent.token, o.cardBytes, opts.signal);
    return x.ok ? { ok: true, record: x.record, agreement: agreement(x.record, o.cardParse, o.cardWallet) } : { ok: false, reason: x.reason };
  });
  const records = extractions.flatMap((x) => (x?.ok === true ? [x] : []));
  const extraction = {
    records: records.length,
    failed: extractions.filter((x) => x?.ok === false).length,
    fieldsCompared: records.reduce((s, r) => s + r.agreement.compared, 0),
    fieldsAgreeing: records.reduce((s, r) => s + r.agreement.agreeing, 0),
    cardsAddressingAgents: records.filter((r) => r.record.instructionsToAgents).length,
  };

  const checks = countChecks(outcomes.map((o) => o.checks));
  // The model's stated reasons are published: links and account addresses are removed, then they
  // pass the same wording check as the prose.
  const decisions = session.decisions.map((d) => {
    const reason = redactLinksAndAddresses(d.reason);
    return { ...d, reason: wordingProblem(reason) === null ? reason : '(reason withheld by the wording check)' };
  });
  const payments: PublicReport['payments'] = { decisions, sellers: sellerSpend(session), paidCalls: session.paidCalls(), openTabTxs: session.openTxs };
  const scope = { owners: new Set(inScope.map((a) => a.owner)).size, agents: inScope.length };
  const untrusted = [
    ...(session.notes?.highlights.map((h) => `planner highlight: ${h}`) ?? []),
    ...(session.notes === null ? [] : [`planner scope note: ${session.notes.scopeNote}`]),
    ...[...new Set(records.flatMap((r) => r.record.concerns))].map((c) => `card concern: ${c}`),
  ].slice(0, MAX_UNTRUSTED_NOTES);
  const prose = await synthesize(
    deps.claude,
    { facts: { dryRun: opts.dryRun, population: aggregates.population, otherOwners: aggregates.otherOwners, scope, checks, paidCalls: payments.paidCalls, sellers: payments.sellers, decisions: payments.decisions.map((d) => ({ seller: d.sellerId, asked: d.requested, outcome: d.outcome, rule: d.policy })), extraction, planner: planner.status }, untrusted },
    opts.signal,
  );
  if (prose.notes.length > 0) log('warn', 'prose replaced', { runId, notes: prose.notes });

  const generatedAt = new Date(deps.now()).toISOString();
  const report: PublicReport = {
    schema: PUBLIC_REPORT_SCHEMA,
    runId,
    generatedAt,
    network: deps.config.network,
    dryRun: opts.dryRun,
    population: aggregates.population,
    owners: aggregates.owners,
    otherOwners: aggregates.otherOwners,
    scope,
    checks,
    payments,
    extraction,
    planner: { status: planner.status, turns: planner.turns },
    prose: prose.prose,
    proseSource: prose.source,
  };
  const hash = reportHash(report);

  const byOwner = new Map<string, AgentDetailRow[]>();
  outcomes.forEach((o, i) => {
    const x = extractions[i];
    const ok = x?.ok === true ? x : null;
    const ev = session.evidence.get(o.agent.token.toString());
    const row: AgentDetailRow = {
      token: o.agent.token.toString(),
      agentUri: o.view?.agentUri ?? o.agent.uri,
      checks: o.checks,
      risk: ok?.record ?? null,
      agreement: ok?.agreement ?? null,
      notary: ev?.notary === undefined ? null : { pass: ev.notary.pass, issues: ev.notary.issues },
      purchases: session.purchases.filter((p) => p.ok && p.token === o.agent.token.toString()).length,
    };
    const rows = byOwner.get(o.agent.owner) ?? [];
    rows.push(row);
    byOwner.set(o.agent.owner, rows);
  });
  const ownerFiles = [...byOwner.entries()].map(([owner, agents]) => {
    const doc: OwnerDetail = { schema: OWNER_DETAIL_SCHEMA, runId, generatedAt, owner, agents };
    return { owner, json: canonicalBytes(doc), markdown: renderOwnerMarkdown(doc) };
  });
  const saved = await deps.store.save(runId, canonicalBytes(report), renderPublicMarkdown(report, hash), ownerFiles);

  let anchorTx: string | null = null;
  if (!opts.dryRun && deps.anchor !== null) {
    const data = reportAnchorData(hash);
    try {
      anchorTx = (await deps.anchor.anchor(data)).txHash;
      await deps.store.saveAnchor(runId, { txHash: anchorTx, dataHex: toHex(data) });
    } catch (e) {
      log('error', 'report anchor failed', { runId, error: e instanceof Error ? e.name : 'Error' });
    }
  }
  log('info', 'report run finished', {
    runId,
    hash,
    paidCalls: session.paidCalls(),
    attemptedCalls: session.ledger.calls,
    failedBy: JSON.stringify(failureCounts(session.purchases)),
    agents: inScope.length,
    anchorTx,
    durationMs: deps.now() - startedAt,
  });
  return { runId, hash, report, saved, planner, anchorTx };
}

/** Settles every held tab (`previous`: finished cycles; `current`: everything). Errors are logged. */
export async function settleTabs(deps: Pick<ScoutDeps, 'config' | 'payments' | 'log'>, through: 'previous' | 'current'): Promise<SettlementSummary[]> {
  const out: SettlementSummary[] = [];
  for (const seller of deps.config.sellers) {
    try {
      const s = await deps.payments.settle(seller, through);
      if (s !== null) {
        out.push(s);
        deps.log('info', 'tab settled', { seller: s.sellerId, tabId: s.tabId, cycle: s.cycle, amount: s.amount, acked: s.acked, txHash: s.txHash });
      }
    } catch (e) {
      deps.log('error', 'settlement failed', { seller: seller.id, error: (e as { code?: unknown }).code ?? (e instanceof Error ? e.name : 'Error') });
    }
  }
  return out;
}

