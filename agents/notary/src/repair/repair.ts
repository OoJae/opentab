/**
 * `POST /v1/repair`: a repaired card for a registered agent, for its owner to host and pin.
 *
 * 1. Read the agent (CIS-8004 `agentOf`): it must exist, be Active and have an agentWallet.
 * 2. Take the card inline or fetch it (SSRF-safe) from agent_uri, and lint it.
 * 3. Build the badge block with the hosted MCP `build_agent_badge` (network testnet, agent_wallet =
 *    the registry wallet), cross-checked field by field against the local builder (the local block
 *    is used when the MCP is down; a disagreement fails the repair).
 * 4. Deterministic transforms (field names, A2A v1.0, URLs, interfaces, required fields, badge).
 * 5. Guards: no host outside the badge block may differ from the original card's; the card must
 *    be a valid A2A v1.0 card of at most 64 KiB; and the local badge recomputation over the new bytes
 *    at the new agent_uri must pass (badge valid, wallet matches). They run first on the card with
 *    the least prose a model edit could leave ({@link proseFloor}), so a card that no prose edit can
 *    repair fails before the model is asked.
 * 6. The model edits prose only and explains the failed rules (`editProse`); its explanations may
 *    name no account, badge, contract or hash outside this agent's registry record. The guards of
 *    step 5 then run again on the edited card.
 * 7. Output: the field diff, the exact canonical bytes and their SHA-256, hosting steps, and the
 *    owner-signable setAgentURI parameter (MCP `build_set_agent_uri`, cross-checked against the
 *    local encoder).
 *
 * Every failure is an error status, so the x402 exact payment is never settled for it. Every
 * outcome says whether the model was asked (`modelCalled`), which the repair route passes on to the
 * exact middleware's limit on unsettled model calls. At most `modelSlots` repairs ask the model at
 * once; a repair that finds them all taken is refused `429 repairs_busy` (nothing asked, nothing
 * settled). Only step 6 holds a slot, so a slow card host or a slow request body holds none.
 */
import { type AgentCard, type Claude, type ClaudeClientLike, encodeAgentCard, type Logger, parseAgentCard, silentLogger } from '@opentab/agent-kit';
import { fromHex, toHex } from '@opentab/codec';
import { type Badge, badgeDifferences, badgeFromMcpCard, encodeSetAgentUriParams, localBadge, type McpBuilders, RECEIVE } from '@opentab/onboard';
import { type AgentView, CIS8004, evaluateBadge, formatContractAddress } from '@opentab/registry';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { type LintReport, lintSubject } from '../lint.js';
import { type CardFetcher, inlineBytes, inlineCard, type NotaryChain, readAgent, tokenBodyParam } from '../subject.js';
import { cardHosts, urlProblems } from '../urls.js';
import { type FieldChange, fieldDiff } from './diff.js';
import { editProse, type Explanation } from './prose.js';
import { transformCard } from './transforms.js';

/** The repair request. `hostAt`: where the owner will host the bytes (an https URL, or `data` for a data: URI). */
export const RepairRequest = z.strictObject({
  token: tokenBodyParam,
  card: inlineCard.optional(),
  hostAt: z.string().min(4).max(2048).optional(),
});
export type RepairRequest = z.infer<typeof RepairRequest>;

/** Admission for the model step: at most so many repairs ask the model at once (`Limiter`). */
export interface ModelSlots {
  /** Every slot is taken. */
  readonly busy: boolean;
  /** Runs `fn` if a slot is free; null when all are taken. */
  run<T>(fn: () => Promise<T>): Promise<T | null>;
}

/** Seconds a buyer is asked to wait when every model slot is taken. */
export const REPAIRS_BUSY_RETRY_S = 10;

export interface RepairDeps {
  readonly chain: NotaryChain;
  readonly fetchCard: CardFetcher;
  /** Hosted MCP builders (@opentab/onboard); null to build locally only. */
  readonly mcp: Pick<McpBuilders, 'buildAgentBadge' | 'buildSetAgentUri'> | null;
  /** Null: no prose edit, template explanations. */
  readonly claude: Claude<ClaudeClientLike> | null;
  /** Bounds the repairs asking the model at once; beyond, `429 repairs_busy`. Default: no bound. */
  readonly modelSlots?: ModelSlots;
  /** Notary's public origin, for the recheck URL. */
  readonly publicBaseUrl: string;
  readonly log?: Logger;
}

export interface LintSummary {
  readonly pass: boolean;
  readonly failed: LintReport['failed'];
  readonly warnings: LintReport['warnings'];
}

export interface RepairResult {
  readonly token: string;
  readonly before: LintSummary;
  /** The lint of the repaired card as it will be once hosted at `hosting.agentUri` and pinned. */
  readonly after: LintSummary;
  readonly changes: { readonly notes: readonly string[]; readonly unfixable: readonly string[]; readonly diff: readonly FieldChange[] };
  readonly prose: 'edited' | 'unchanged' | 'rejected';
  readonly explanations: readonly Explanation[];
  readonly explanationsBy: 'llm' | 'template';
  readonly badgeSource: 'mcp' | 'local';
  readonly card: { readonly sha256: string; readonly size: number; readonly utf8: string; readonly base64: string };
  readonly hosting: { readonly agentUri: string; readonly steps: readonly string[] };
  readonly setAgentUri: {
    readonly contract: string;
    readonly receiveName: string;
    readonly sender: string;
    readonly amountMicroCcd: '0';
    readonly parameterHex: string;
    readonly source: 'mcp' | 'local';
  };
  readonly recheckUrl: string;
}

/** `modelCalled`: the prose model was asked (absent: it was not). */
export type RepairOutcome =
  | { readonly ok: true; readonly result: RepairResult; readonly modelCalled?: boolean }
  | { readonly ok: false; readonly status: 404 | 422 | 429 | 502 | 503; readonly error: string; readonly message: string; readonly details?: readonly string[]; readonly modelCalled?: boolean };

const fail = (status: 404 | 422 | 429 | 502 | 503, error: string, message: string, details?: readonly string[]): RepairOutcome => ({
  ok: false,
  status,
  error,
  message,
  ...(details === undefined ? {} : { details: details.slice(0, 32) }),
});

const summary = (r: LintReport): LintSummary => ({ pass: r.pass, failed: r.failed, warnings: r.warnings });
const sha256Hex = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex');
const UTF8 = new TextDecoder('utf-8', { fatal: true });

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * The card with the least prose a model edit could leave (`applyEdit`): a one-character
 * description, and for every skill the edit may name (a string id) a one-character description and
 * no examples where it has some. A card that fails the guards this way cannot be repaired by prose.
 */
export function proseFloor(card: Record<string, unknown>): Record<string, unknown> {
  const out = structuredClone(card);
  out['description'] = '.';
  if (Array.isArray(out['skills'])) {
    for (const s of out['skills']) {
      if (!isRecord(s) || typeof s['id'] !== 'string') continue;
      s['description'] = '.';
      if (s['examples'] !== undefined) s['examples'] = [];
    }
  }
  return out;
}

interface Guarded {
  readonly card: AgentCard;
  readonly bytes: Uint8Array;
  readonly sha: string;
  readonly base64: string;
  readonly agentUri: string;
  readonly pinned: AgentView;
}

type HostingTarget = { kind: 'data' } | { kind: 'url'; url: string };

/** Step 5's guards over `candidate`: the hosts, the A2A v1.0 card of at most 64 KiB, and the badge recomputation. */
function guard(
  token: bigint,
  agent: AgentView,
  original: unknown,
  candidate: Record<string, unknown>,
  target: HostingTarget,
  unfixable: readonly string[],
): { readonly ok: true; readonly value: Guarded } | { readonly ok: false; readonly outcome: RepairOutcome } {
  const originalHosts = cardHosts(original);
  const newHosts = [...cardHosts(candidate)].filter((h) => !originalHosts.has(h));
  if (newHosts.length > 0) return { ok: false, outcome: fail(422, 'repair_rejected', 'the repair would change a host; it was rejected', newHosts) };
  const parsed = parseAgentCard(candidate);
  if (!parsed.ok) return { ok: false, outcome: fail(422, 'repair_incomplete', 'the card still is not a valid A2A v1.0 card; fix these fields first', [...unfixable, ...parsed.issues]) };
  let bytes: Uint8Array;
  try {
    bytes = encodeAgentCard(parsed.card);
  } catch {
    return { ok: false, outcome: fail(422, 'repair_incomplete', 'the repaired card exceeds 64 KiB') };
  }
  const sha = sha256Hex(bytes);
  const base64 = Buffer.from(bytes).toString('base64');
  const agentUri = target.kind === 'data' ? `data:application/json;base64,${base64}` : target.url;
  const pinned = { ...agent, agentUri, metadataHash: sha };
  const verdict = evaluateBadge(token, pinned, { ok: true, uri: agentUri, body: bytes });
  if (!verdict.badgeValid || !verdict.walletMatches) return { ok: false, outcome: fail(422, 'repair_incomplete', 'the badge recomputation over the repaired card does not pass', [...verdict.issues]) };
  return { ok: true, value: { card: parsed.card, bytes, sha, base64, agentUri, pinned } };
}

/** Where the repaired bytes will live: `hostAt`, else the current agent_uri when it is usable. */
function hostingTarget(hostAt: string | undefined, current: string | null): HostingTarget | null {
  if (hostAt === 'data') return { kind: 'data' };
  if (hostAt !== undefined) return urlProblems(hostAt).length === 0 ? { kind: 'url', url: hostAt } : null;
  if (current === null) return null;
  if (current.startsWith('data:')) return { kind: 'data' };
  return urlProblems(current).length === 0 ? { kind: 'url', url: current } : null;
}

function hostingSteps(sha: string, agentUri: string, owner: string, recheckUrl: string, base64: string): string[] {
  if (agentUri.startsWith('data:')) {
    return [
      'The card is embedded in agent_uri as a data: URI; nothing needs hosting.',
      `Sign and send the setAgentURI transaction below from the owner account ${owner}.`,
      `Then POST ${recheckUrl}.`,
    ];
  }
  return [
    `Write the exact bytes, with nothing added: printf '%s' '${base64}' | base64 -d > ${sha}.json`,
    `Host the file at ${agentUri}: on your own GitHub Pages (commit ${sha}.json to the repository that serves that path) or a gist (gh gist create --public ${sha}.json, then use its raw URL pinned to that revision). Hosting it at another URL needs a setAgentURI parameter for that URL.`,
    `Check: curl -s '${agentUri}' | shasum -a 256 prints ${sha}.`,
    `Sign and send the setAgentURI transaction below from the owner account ${owner}.`,
    `Then POST ${recheckUrl}.`,
  ];
}

const repairsBusy = (): RepairOutcome => fail(429, 'repairs_busy', `every repair slot is taken; send the same payment again after ${REPAIRS_BUSY_RETRY_S} s (this answer is not charged)`);

/** Runs one repair. Chain failures throw `ChainUnavailableError` (answered 503). */
export async function repairCard(req: RepairRequest, deps: RepairDeps, signal?: AbortSignal): Promise<RepairOutcome> {
  const log = deps.log ?? silentLogger;
  // Cheap first: a repair that would wait for the model is refused before any read.
  if (deps.claude !== null && deps.modelSlots?.busy === true) return repairsBusy();
  const token = BigInt(req.token);
  const agent = await readAgent(deps.chain, token);
  if (agent === null) return fail(404, 'agent_not_found', `no agent ${token} in the CIS-8004 registry`);
  if (agent.status !== 'Active') return fail(422, 'agent_revoked', 'the agent is revoked');
  if (agent.agentWallet === null) return fail(422, 'no_agent_wallet', 'the agent has no agentWallet; the owner sets it (setAgentWallet) before the badge can name it');

  const target = hostingTarget(req.hostAt, agent.agentUri);
  if (target === null) return fail(422, 'host_at_required', 'send hostAt: the https URL on a public host where you will host the card, or "data" to embed it in agent_uri');

  let originalBytes: Uint8Array;
  if (req.card !== undefined) originalBytes = inlineBytes(req.card);
  else {
    if (agent.agentUri === null) return fail(422, 'card_required', 'the agent has no agent_uri; send the card inline');
    const fetched = await deps.fetchCard(agent.agentUri);
    if (!fetched.ok || fetched.body === undefined) return fail(422, 'card_unavailable', `the card could not be fetched (${fetched.error ?? 'fetch failed'}); send it inline`);
    originalBytes = fetched.body;
  }
  let original: unknown;
  try {
    original = JSON.parse(UTF8.decode(originalBytes));
  } catch {
    return fail(422, 'card_not_json', 'the card is not UTF-8 JSON, so there is nothing to repair; build a new card');
  }
  if (!isRecord(original)) return fail(422, 'card_not_json', 'the card is not a JSON object');
  const before = lintSubject({ mode: req.card === undefined ? 'token' : 'draft', token, agent, bytes: originalBytes });

  const subject = { tokenId: token, owner: agent.ownerAccount, agentWallet: agent.agentWallet };
  const local = localBadge(subject);
  let badge: Badge = local;
  let badgeSource: 'mcp' | 'local' = 'local';
  if (deps.mcp !== null) {
    let fromMcp: Badge | null = null;
    try {
      const minimal = JSON.stringify({ name: original['name'] ?? `Agent ${token}`, capabilities: { extensions: [] } });
      fromMcp = badgeFromMcpCard(await deps.mcp.buildAgentBadge({ cardJson: minimal, owner: agent.ownerAccount, tokenId: token, agentWallet: agent.agentWallet }));
    } catch (e) {
      log('warn', 'build_agent_badge unavailable; using the local badge block', { error: e instanceof Error ? e.name : 'error' });
    }
    if (fromMcp !== null) {
      const diffs = badgeDifferences(local, fromMcp);
      if (diffs.length > 0) return fail(502, 'mcp_mismatch', 'the hosted MCP badge block disagrees with the local one', diffs);
      badge = fromMcp;
      badgeSource = 'mcp';
    }
  }

  const transformed = transformCard(original, badge);
  // Prose cannot fix what fails here, so such a card never reaches the model.
  const floor = guard(token, agent, original, proseFloor(transformed.card), target, transformed.unfixable);
  if (!floor.ok) return floor.outcome;

  const facts = { token, owner: agent.ownerAccount, agentWallet: agent.agentWallet, metadataHash: agent.metadataHash };
  const modelCalled = deps.claude !== null;
  const edit = () => editProse(deps.claude, transformed.card, before.failed, { agent: facts, ...(signal === undefined ? {} : { signal }) });
  // Only the model step holds a slot: a slow card host or a slow request body holds none.
  const prose = deps.claude === null || deps.modelSlots === undefined ? await edit() : await deps.modelSlots.run(edit);
  if (prose === null) return repairsBusy();
  const afterModel = (o: RepairOutcome): RepairOutcome => (modelCalled ? { ...o, modelCalled } : o);

  const guarded = guard(token, agent, original, prose.card, target, transformed.unfixable);
  if (!guarded.ok) return afterModel(guarded.outcome);
  const { card: parsedCard, bytes, sha, base64, agentUri, pinned } = guarded.value;
  const after = lintSubject({ mode: 'token', token, agent: pinned, bytes });

  const localParam = toHex(encodeSetAgentUriParams({ tokenId: token, agentUri, metadataHash: fromHex(sha, 32) }));
  let parameterHex = localParam;
  let paramSource: 'mcp' | 'local' = 'local';
  if (deps.mcp !== null) {
    let fromMcp: string | null = null;
    try {
      fromMcp = await deps.mcp.buildSetAgentUri({ tokenId: token, agentUri, metadataHashHex: sha, sender: agent.ownerAccount });
    } catch (e) {
      log('warn', 'build_set_agent_uri unavailable; using the local encoder', { error: e instanceof Error ? e.name : 'error' });
    }
    if (fromMcp !== null) {
      if (fromMcp.toLowerCase() !== localParam) return afterModel(fail(502, 'mcp_mismatch', 'the hosted MCP setAgentURI parameter disagrees with the local encoding'));
      parameterHex = fromMcp.toLowerCase();
      paramSource = 'mcp';
    }
  }

  const recheckUrl = `${deps.publicBaseUrl.replace(/\/+$/, '')}/v1/recheck/${token}`;
  return afterModel({
    ok: true,
    result: {
      token: token.toString(),
      before: summary(before),
      after: summary(after),
      changes: { notes: transformed.notes, unfixable: transformed.unfixable, diff: fieldDiff(original, parsedCard) },
      prose: prose.prose,
      explanations: prose.explanations,
      explanationsBy: prose.explanationsBy,
      badgeSource,
      card: { sha256: sha, size: bytes.length, utf8: UTF8.decode(bytes), base64 },
      hosting: { agentUri, steps: hostingSteps(sha, agentUri, agent.ownerAccount, recheckUrl, base64) },
      setAgentUri: {
        contract: formatContractAddress(CIS8004.address),
        receiveName: RECEIVE.setAgentURI,
        sender: agent.ownerAccount,
        amountMicroCcd: '0',
        parameterHex,
        source: paramSource,
      },
      recheckUrl,
    },
  });
}
