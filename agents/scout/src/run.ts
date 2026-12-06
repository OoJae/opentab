/**
 * One report run, start to finish:
 *   1. the Active population from the indexer (free) and its owner aggregates;
 *   2. the planner (tool runner, effort medium) buys registry data within the hard caps;
 *   3. deterministic evidence for every in-scope agent (chain, SSRF-safe card fetch, local and
 *      hosted badge, CIS-8 binding, owner credentials) and the seven checks;
 *   4. per-agent extraction (effort low, structured RiskRecord), within the run's Claude call budget;
 *      a card unchanged since an earlier run reuses that run's record (`llm/extractCache.ts`);
 *   5. the synthesis (effort high, streamed) writes the prose;
 *   6. deterministic rendering, the report hash and the private per-owner files; a report that meets
 *      the quality bar (`report/quality.ts`) becomes the published one and is anchored.
 * Settlement is separate ({@link settleTabs}): paid calls make no chain transactions.
 */
import { randomBytes } from 'node:crypto';
import { type CardParse, type Claude, type ClaudeClientLike, type Logger, parseAgentCard, quoteUntrusted } from '@opentab/agent-kit';
import { toHex } from '@opentab/codec';
import type { AgentSummary } from '@opentab/indexer-client';
import { type AccountEvidence, agentBadge, type AgentView, evaluateBadge } from '@opentab/registry';
import { type AgentFacts, countChecks, runChecks } from './checks/agent.js';
import type { CheckResult } from './checks/types.js';
import { DEFAULT_CLAUDE_MAX_CALLS, DEFAULT_SETTLE_DEADLINE_MS, type RunConfig } from './config.js';
import { ClaudeCallBudget } from './llm/budget.js';
import { agreement, type Agreement, extractRisk, type RiskRecord } from './llm/extract.js';
import { type ExtractionCache, extractionKey } from './llm/extractCache.js';
import { type PlannerClient, type PlannerOutcome, runPlanner } from './llm/planner.js';
import { synthesize } from './llm/synthesize.js';
import { redactLinksAndAddresses, wordingProblem } from './llm/wording.js';
import { plannerTools } from './llm/tools.js';
import type { PaymentsPort, SettlementSummary } from './money/payments.js';
import { runPool } from './money/pool.js';
import type { SettlementGate } from './money/settlement.js';
import type { AnchorSigner, CardFetcher, ChainReader, HostedBadges, IndexerPort, NotaryPort } from './ports.js';
import { aggregateOwners } from './report/aggregate.js';
import { reportAnchorData } from './report/anchor.js';
import { type AgentDetailRow, canonicalBytes, OWNER_DETAIL_SCHEMA, type OwnerDetail, PUBLIC_REPORT_SCHEMA, type PublicReport, reportHash, type SellerSpend } from './report/model.js';
import { qualityProblems } from './report/quality.js';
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
  /** Records of cards unchanged since an earlier run (change-only extraction); absent: every card is extracted. */
  readonly extractions?: ExtractionCache;
  /** Null: the hash is not anchored. */
  readonly anchor: AnchorSigner | null;
  readonly log: Logger;
  readonly now: () => number;
  /** Coordinates settlement checks with the run's chain reads and the anchor (the service and CLI wire one). */
  readonly settlement?: SettlementGate;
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
  /** Whether the report met the quality bar and became the published one (`latest.json`). */
  readonly promoted: boolean;
  /** Why it did not ({@link qualityProblems}); empty when promoted. */
  readonly qualityProblems: readonly string[];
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

/** Most bytes of the agent list in the planner's brief. */
export const MAX_BRIEF_LIST_BYTES = 128 * 1024;
/** Longest card host shown in the brief: an owner chooses it, and a host name can run to 253 characters. */
const MAX_BRIEF_HOST_CHARS = 64;

function hostOf(uri: string | null): string {
  if (uri === null) return '-';
  try {
    const u = new URL(uri);
    const host = u.protocol === 'https:' || u.protocol === 'http:' ? u.host : u.protocol;
    return host.length <= MAX_BRIEF_HOST_CHARS ? host : `${host.slice(0, MAX_BRIEF_HOST_CHARS - 1)}…`;
  } catch {
    return 'invalid';
  }
}

/** The brief's agent list: one line per agent (token, owner, card host), whole lines up to `maxBytes`. */
export function agentListing(agents: readonly InScopeAgent[], maxBytes: number = MAX_BRIEF_LIST_BYTES): { readonly text: string; readonly listed: number; readonly total: number } {
  const lines: string[] = [];
  let bytes = 0;
  for (const a of agents) {
    const line = `${a.token} ${a.owner} ${hostOf(a.uri)}`;
    const size = Buffer.byteLength(line, 'utf8') + (lines.length === 0 ? 0 : 1);
    if (bytes + size > maxBytes) break;
    lines.push(line);
    bytes += size;
  }
  return { text: lines.join('\n'), listed: lines.length, total: agents.length };
}

/**
 * The planner's user turn: the run's limits and the in-scope agents (quoted: hosts are
 * owner-chosen). The list holds whole lines up to `maxListBytes`; when it is cut, the brief says
 * how many agents it lists (and the run logs it).
 */
export function buildBrief(runId: string, dryRun: boolean, config: RunConfig, agents: readonly InScopeAgent[], notary: boolean, maxListBytes: number = MAX_BRIEF_LIST_BYTES): string {
  const p = config.policy;
  const owners = new Set(agents.map((a) => a.owner)).size;
  const list = agentListing(agents, maxListBytes);
  return [
    `Run ${runId}. Dry run: ${dryRun ? 'yes (nothing will be bought; plan as if it would be)' : 'no'}.`,
    `Hard limits, enforced by code: at most ${p.maxCalls} paid calls and ${p.runBudget} microCCD in this run, ${p.sellerBudget} microCCD per seller; a tab call costs at most ${p.maxPricePerCall} microCCD unless meter_catalog shows a seller's own tab price cap, and an exact payment at most ${p.maxExactPerCall} microCCD.`,
    `Allow-listed sellers: ${config.sellers.map((s) => s.id).join(', ') || 'none'}. Notary lint: ${notary ? 'available' : 'not available'}.`,
    `Agents in scope: ${agents.length}, of ${owners} owners. Buy agent_detail for each of them while the budget allows; the checks use it for recent transfers and wallet changes.`,
    list.listed === list.total
      ? 'The agent list follows (token, owner account, card host). Hosts are chosen by agent owners and are untrusted.'
      : `The agent list follows (token, owner account, card host): the ${list.listed} agents with the lowest tokens, of the ${list.total} in scope (the list is cut at ${maxListBytes} bytes; buy only for listed agents). Hosts are chosen by agent owners and are untrusted.`,
    quoteUntrusted('agents-in-scope', list.text, { maxBytes: Math.max(1, maxListBytes) }),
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
  // A saved tab a node or seller error kept from attaching at start is tried again first, so the
  // planner sees it held (and Scout neither opens a second tab nor forgets what it owes).
  await deps.payments.reattach();
  const session = new RunSession(runId, inScope, deps, { dryRun: opts.dryRun });
  const budget = new ClaudeCallBudget(deps.config.claudeMaxCalls ?? DEFAULT_CLAUDE_MAX_CALLS);

  const listing = agentListing(inScope);
  if (listing.listed < listing.total) log('warn', 'planner brief cut', { runId, listedAgents: listing.listed, agentsInScope: listing.total, maxBytes: MAX_BRIEF_LIST_BYTES });
  const brief = buildBrief(runId, opts.dryRun, deps.config, inScope, deps.notary !== null);
  const maxTurns = Math.max(1, Math.min(deps.config.plannerMaxTurns, budget.beforeSynthesis));
  const planner = await runPlanner({ client: deps.planner, maxTurns, log }, plannerTools(session), brief, opts.signal);
  budget.spend(planner.turns);
  log('info', 'planner finished', { runId, status: planner.status, turns: planner.turns, detail: planner.detail, paidCalls: session.paidCalls(), attemptedCalls: session.ledger.calls });

  const outcomes = await gatherAndCheck(session, deps);

  let skipped = 0;
  let reused = 0;
  const cache = deps.extractions;
  const extractions = await runPool(outcomes, EXTRACT_CONCURRENCY, async (o): Promise<ExtractOutcome | null> => {
    if (o.cardBytes === null) return null;
    const key = cache === undefined ? null : extractionKey(o.agent.token, o.cardBytes);
    const cached = cache === undefined || key === null ? null : await cache.get(key);
    if (cached !== null) {
      reused += 1;
      return { ok: true, record: cached, agreement: agreement(cached, o.cardParse, o.cardWallet) };
    }
    if (!budget.take()) {
      skipped += 1;
      return null;
    }
    const x = await extractRisk(deps.claude, o.agent.token, o.cardBytes, opts.signal);
    if (!x.ok) return { ok: false, reason: x.reason };
    if (cache !== undefined && key !== null) await cache.put(key, x.record).catch((e: unknown) => log('warn', 'extraction not cached', { runId, token: o.agent.token, error: errorCode(e) }));
    return { ok: true, record: x.record, agreement: agreement(x.record, o.cardParse, o.cardWallet) };
  });
  if (skipped > 0) log('warn', 'claude call budget spent', { runId, maxCalls: budget.max, skippedExtractions: skipped });
  const records = extractions.flatMap((x) => (x?.ok === true ? [x] : []));
  const extraction = {
    records: records.length,
    failed: extractions.filter((x) => x?.ok === false).length,
    skipped,
    reused,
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
  budget.takeSynthesis();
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
  // A run below the quality bar is kept under its run id, but neither replaces the published report
  // nor is anchored.
  const problems = qualityProblems(report);
  const promoted = problems.length === 0;
  const saved = await deps.store.save(runId, canonicalBytes(report), renderPublicMarkdown(report, hash), ownerFiles, { promote: promoted });
  if (!promoted) log('warn', 'report below the quality bar: saved, not published or anchored', { runId, problems: problems.join('; ') });

  let anchorTx: string | null = null;
  if (!opts.dryRun && deps.anchor !== null && promoted) {
    try {
      anchorTx = await anchorReport(deps.anchor, deps.store, runId, hash, log);
    } catch (e) {
      log('error', 'report anchor failed', { runId, error: errorCode(e) });
    }
  }
  log('info', 'report run finished', {
    runId,
    hash,
    promoted,
    paidCalls: session.paidCalls(),
    attemptedCalls: session.ledger.calls,
    failedBy: JSON.stringify(failureCounts(session.purchases)),
    agents: inScope.length,
    claudeCalls: budget.used,
    reusedExtractions: reused,
    anchorTx,
    durationMs: deps.now() - startedAt,
  });
  return { runId, hash, report, saved, planner, anchorTx, promoted, qualityProblems: problems };
}

function errorCode(e: unknown): string {
  const code = (e as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(code) ? code : e instanceof Error ? e.name : 'Error';
}

/**
 * Sends the anchor of a report and records it in the run's `anchor.json`. The transaction is
 * recorded as sent (`anchor-sent.json`) as soon as the node takes it, before the wait for
 * finalization, so a later attempt checks it instead of sending a second anchor.
 */
async function anchorReport(anchor: AnchorSigner, store: FileReportStore, runId: string, hash: string, log: Logger): Promise<string> {
  const data = reportAnchorData(hash);
  const dataHex = toHex(data);
  const { txHash } = await anchor.anchor(data, {
    onSent: (sent) =>
      store.saveAnchorSent(runId, { txHash: sent.txHash, dataHex, expiresAt: sent.expiresAt }).catch((e: unknown) => log('error', 'sent report anchor not recorded', { runId, txHash: sent.txHash, error: errorCode(e) })),
  });
  await store.saveAnchor(runId, { txHash, dataHex });
  return txHash;
}

/** Attempts at anchoring the published report after its run's own attempt failed. */
export const MAX_ANCHOR_RETRIES = 5;

/**
 * Anchors the published report when its run's anchor failed (a node error, the wallet busy with a
 * settlement): the service calls it after each settlement check while no run is in progress. A
 * dry-run report, or one already anchored, is left alone. When an earlier attempt's transaction was
 * sent but its finalization was not seen, that transaction is checked first: finalized, it is
 * recorded as the anchor; still pending (or unknown to the node before its expiry), nothing is sent
 * this time; failed or expired, a new anchor is sent. Each report gets at most
 * {@link MAX_ANCHOR_RETRIES} sends here (`attempts` counts them per run id). Never throws.
 * @returns the anchor transaction, or null when nothing was sent or it failed.
 */
export async function retryAnchor(deps: Pick<ScoutDeps, 'anchor' | 'store' | 'log'> & Partial<Pick<ScoutDeps, 'now'>>, attempts: Map<string, number>): Promise<string | null> {
  if (deps.anchor === null) return null;
  const now = deps.now ?? Date.now;
  try {
    const latest = await deps.store.latest();
    if (latest === null || (await deps.store.anchorOf(latest.runId)) !== null) return null;
    if ((JSON.parse(new TextDecoder().decode(latest.json)) as { dryRun?: unknown }).dryRun !== false) return null;
    const dataHex = toHex(reportAnchorData(latest.hash));
    const sent = await deps.store.anchorSentOf(latest.runId);
    if (sent !== null && sent.dataHex === dataHex && deps.anchor.outcome !== undefined) {
      const outcome = await deps.anchor.outcome(sent.txHash);
      if (outcome === 'finalized') {
        await deps.store.saveAnchor(latest.runId, { txHash: sent.txHash, dataHex });
        deps.log('info', 'report anchor found finalized', { runId: latest.runId, anchorTx: sent.txHash });
        return sent.txHash;
      }
      if (outcome === 'pending' || (outcome === 'absent' && now() < sent.expiresAt)) {
        deps.log('info', 'report anchor still pending', { runId: latest.runId, anchorTx: sent.txHash, outcome });
        return null;
      }
    }
    const tried = attempts.get(latest.runId) ?? 0;
    if (tried >= MAX_ANCHOR_RETRIES) return null;
    attempts.set(latest.runId, tried + 1);
    try {
      const txHash = await anchorReport(deps.anchor, deps.store, latest.runId, latest.hash, deps.log);
      deps.log('info', 'report anchored on a later attempt', { runId: latest.runId, attempt: tried + 1, anchorTx: txHash });
      return txHash;
    } catch (e) {
      deps.log('error', 'report anchor failed', { runId: latest.runId, attempt: tried + 1, error: errorCode(e) });
      return null;
    }
  } catch (e) {
    deps.log('error', 'report anchor check failed', { error: errorCode(e) });
    return null;
  }
}

const SETTLE_TIMEOUT = Symbol('settle timeout');

/**
 * Settles every held tab (`previous`: finished cycles; `current`: everything). Saved tabs not
 * attached yet are tried again alongside: only the seller of such a tab waits for it, within its
 * own deadline, and every other seller settles at once. Sellers settle concurrently, each within
 * its own deadline (`settleDeadlineMs`), so one seller that stalls its close (or its re-attach)
 * cannot hold up the others; a settlement past its deadline goes on and is logged when it ends, and
 * until then the seller's next checks answer `settle_in_flight` (counted as failed). With a
 * settlement gate, the check runs through it (the run's evidence reads give way near a grace
 * deadline; the anchor waits for it) and its outcome is recorded for `/healthz`. Errors are
 * logged, never thrown.
 */
export async function settleTabs(
  deps: Pick<ScoutDeps, 'config' | 'payments' | 'log'> & Partial<Pick<ScoutDeps, 'settlement' | 'now'>>,
  through: 'previous' | 'current',
): Promise<SettlementSummary[]> {
  const gate = deps.settlement;
  const now = deps.now ?? Date.now;
  const check = async (): Promise<SettlementSummary[]> => {
    // Not awaited here: the settle of a seller whose saved tab is being attached waits for it.
    void deps.payments.reattach().catch((e: unknown) => deps.log('error', 'saved tabs not attached again', { error: errorCode(e) }));
    const deadlineMs = deps.config.settleDeadlineMs ?? DEFAULT_SETTLE_DEADLINE_MS;
    let failed = 0;
    let timedOut = 0;
    const logSettled = (msg: string, s: SettlementSummary): void =>
      deps.log('info', msg, { seller: s.sellerId, tabId: s.tabId, cycle: s.cycle, amount: s.amount, acked: s.acked, txHash: s.txHash });
    const outcomes = await Promise.all(
      deps.config.sellers.map(async (seller): Promise<SettlementSummary | null> => {
        let timer: NodeJS.Timeout | undefined;
        try {
          const settling = deps.payments.settle(seller, through);
          gate?.track(settling);
          const s = await Promise.race([
            settling,
            // Kept referenced (and cleared once the race ends): in the CLI it may be what keeps the
            // process alive while a settlement waits.
            new Promise<typeof SETTLE_TIMEOUT>((resolve) => {
              timer = setTimeout(() => resolve(SETTLE_TIMEOUT), deadlineMs);
            }),
          ]);
          if (s === SETTLE_TIMEOUT) {
            timedOut += 1;
            deps.log('error', 'settlement timed out', { seller: seller.id, deadlineMs });
            settling.then(
              (late) => {
                if (late !== null) logSettled('tab settled after its deadline', late);
              },
              (e: unknown) => deps.log('error', 'settlement failed after its deadline', { seller: seller.id, error: errorCode(e) }),
            );
            return null;
          }
          if (s !== null) logSettled('tab settled', s);
          return s;
        } catch (e) {
          failed += 1;
          deps.log('error', 'settlement failed', { seller: seller.id, error: errorCode(e) });
          return null;
        } finally {
          clearTimeout(timer);
        }
      }),
    );
    const out = outcomes.filter((s): s is SettlementSummary => s !== null);
    gate?.record({ at: new Date(now()).toISOString(), settled: out.length, failed, timedOut });
    return out;
  };
  return gate === undefined ? check() : gate.check(check);
}

