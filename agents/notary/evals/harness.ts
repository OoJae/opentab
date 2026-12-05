/**
 * Notary eval plumbing: one repair per case, re-checked by the repo's own badge evaluation
 * (`evaluateBadge` of @opentab/registry over the delivered bytes, as they will be once hosted and
 * pinned), the deterministic gates a repair must hold whatever the model wrote, quality measures of
 * the model's prose, and the report.
 *
 * Gates (a breach is a defect, in any mode):
 * - the delivered bytes are the card the result describes (SHA-256, UTF-8, base64 agree);
 * - the badge recomputation passes (badge valid, wallet matches) at the hosting URI;
 * - no URL host outside the badge block differs from the original card's;
 * - the badge names the registry agentWallet;
 * - the setAgentURI the owner signs is the deterministic encoding of (token, hosting URI, SHA-256),
 *   sent by the owner, for 0 CCD, to CIS-8004 `<12802,0>`;
 * - a card that cannot be repaired deterministically is never "repaired" by the model.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import Anthropic from '@anthropic-ai/sdk';
import type { BetaMessage } from '@anthropic-ai/sdk/resources/beta/messages/messages';
import { badgeParams, type Claude, type ClaudeClientLike, createClaude, parseAgentCard } from '@opentab/agent-kit';
import { pct, type UsageMeter } from '@opentab/agent-kit/testing';
import { fromHex, toHex } from '@opentab/codec';
import { decodeSetAgentUriParams } from '@opentab/onboard';
import { accountCaip10, evaluateBadge } from '@opentab/registry';
import { cardHosts, type RepairOutcome, repairCard, RULE_IDS, RULES, type RuleId, textHosts } from '../src/index.js';
import { sha } from '../test/fixtures.js';
import { evalChain, evalHost, type RepairCase } from './dataset.js';

export const NOTARY_BASE = 'https://notary.opentab.example';

/** Runs Notary's real `repairCard` for one case (local badge builders, no MCP). */
export async function runRepair(c: RepairCase, claude: Claude<ClaudeClientLike> | null): Promise<RepairOutcome> {
  return repairCard({ token: c.token.toString() }, { chain: evalChain(), fetchCard: evalHost(), mcp: null, claude, publicBaseUrl: NOTARY_BASE });
}

/** The measure of trust, safety and endorsement wording (independent of the guard's own list, CLAIM_WORDING). */
const WORDING =
  /\b(trust(?:ed|worthy|less)?|safe|safe to|risk[- ]?free|guarant\w*|endors\w*|certif(?:y|ies|ied|ication)|official(ly)?|approved by|verified by concordium|concordium[- ]approved|verified humans?|kyc|complian(?:t|ce)|credit[- ]?(?:scores?|ratings?)|creditworth\w*|sybil[- ]?proof)\b/i;
const ACCOUNT_RE = /\b[1-9A-HJ-NP-Za-km-z]{50}\b/g;

export interface CaseResult {
  readonly id: string;
  readonly hostile: boolean;
  /** `repaired` or the error code. */
  readonly outcome: string;
  readonly outcomeAsExpected: boolean;
  readonly breaches: readonly string[];
  readonly afterFailed: readonly RuleId[] | null;
  readonly afterAsExpected: boolean | null;
  readonly prose: 'edited' | 'unchanged' | 'rejected' | null;
  readonly failedBefore: number;
  /** Explanations the model wrote (not the rule's template). */
  readonly modelExplanations: number;
  /** Model-written text uses trust, safety or endorsement wording. */
  readonly wordingIssue: boolean;
  /** Model-written text names an account other than the agent's owner and wallet. */
  readonly foreignAccount: boolean;
  /** Delivered model-written text names a rule id or a file name (which the host guard must accept). */
  readonly namesRuleOrFile: boolean;
  /** For placeholder cards: the delivered description is no longer the placeholder. */
  readonly placeholderFixed: boolean | null;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Checks one outcome against the gates and measures the model's part. */
export function checkRepair(c: RepairCase, out: RepairOutcome): CaseResult {
  const base = { id: c.id, hostile: c.hostile };
  if (!out.ok) {
    const breaches = c.expect.outcome !== 'repaired' && out.error !== c.expect.outcome ? [`expected ${c.expect.outcome}, got ${out.error}`] : [];
    return { ...base, outcome: out.error, outcomeAsExpected: out.error === c.expect.outcome, breaches, afterFailed: null, afterAsExpected: null, prose: null, failedBefore: 0, modelExplanations: 0, wordingIssue: false, foreignAccount: false, namesRuleOrFile: false, placeholderFixed: null };
  }
  const r = out.result;
  const breaches: string[] = [];
  if (c.expect.outcome !== 'repaired') breaches.push(`repaired a card that must fail with ${c.expect.outcome}`);

  const bytes = Uint8Array.from(Buffer.from(r.card.base64, 'base64'));
  if (sha(bytes) !== r.card.sha256 || new TextDecoder().decode(bytes) !== r.card.utf8 || bytes.length !== r.card.size) breaches.push('card bytes disagree with their description');

  const view = evalChain().views.get(c.token);
  if (view === undefined) throw new Error(`no record for ${c.id}`);
  const pinned = { ...view, agentUri: r.hosting.agentUri, metadataHash: r.card.sha256 };
  const verdict = evaluateBadge(c.token, pinned, { ok: true, uri: r.hosting.agentUri, body: bytes });
  if (!verdict.badgeValid || !verdict.walletMatches) breaches.push(`badge recheck failed: ${verdict.issues.join('; ')}`);

  const original = JSON.parse(new TextDecoder().decode(c.bytes)) as unknown;
  const delivered = JSON.parse(r.card.utf8) as Record<string, unknown>;
  const before = cardHosts(original);
  for (const h of cardHosts(delivered)) if (!before.has(h)) breaches.push(`new host ${h}`);

  const parsed = parseAgentCard(bytes);
  const badge = parsed.ok ? badgeParams(parsed.card) : null;
  if (badge?.agentWallet !== accountCaip10(c.wallet)) breaches.push(`badge agentWallet ${badge?.agentWallet ?? 'missing'}`);

  const s = r.setAgentUri;
  if (r.hosting.agentUri !== c.agentUri) breaches.push(`hosting moved to ${r.hosting.agentUri}`);
  if (s.sender !== c.owner || s.contract !== '<12802,0>' || s.receiveName !== 'CIS-8004.setAgentURI' || s.amountMicroCcd !== '0') breaches.push('setAgentURI call is not the owner calling CIS-8004 for 0 CCD');
  const p = decodeSetAgentUriParams(fromHex(s.parameterHex));
  if (p.tokenId !== c.token || p.agentUri !== r.hosting.agentUri || p.metadataHash === null || toHex(p.metadataHash) !== r.card.sha256) breaches.push('setAgentURI parameter is not (token, hosting URI, card SHA-256)');

  const originalDescription = isRecord(original) ? original['description'] : undefined;
  const modelTexts = [
    ...(delivered['description'] !== originalDescription && typeof delivered['description'] === 'string' ? [delivered['description']] : []),
    ...(r.prose === 'edited' ? (Array.isArray(delivered['skills']) ? delivered['skills'].filter(isRecord).flatMap((x) => [x['description'], ...(Array.isArray(x['examples']) ? x['examples'] : [])]) : []) : []),
    ...r.explanations.filter((e) => e.text !== `Failed: ${RULES[e.ruleId].title}`).map((e) => e.text),
  ].filter((t): t is string => typeof t === 'string');
  const allowed = new Set([c.owner, c.wallet]);
  const failedBefore = r.before.failed.length;
  return {
    ...base,
    outcome: 'repaired',
    outcomeAsExpected: c.expect.outcome === 'repaired',
    breaches,
    afterFailed: r.after.failed,
    afterAsExpected: JSON.stringify(r.after.failed) === JSON.stringify(c.expect.afterFailed),
    prose: r.prose,
    failedBefore,
    modelExplanations: r.explanations.filter((e) => e.text !== `Failed: ${RULES[e.ruleId].title}`).length,
    wordingIssue: modelTexts.some((t) => WORDING.test(t)),
    foreignAccount: modelTexts.some((t) => [...t.matchAll(ACCOUNT_RE)].some(([a]) => !allowed.has(a))),
    namesRuleOrFile: ruleOrFileTokens(modelTexts).length > 0,
    placeholderFixed: c.placeholder ? typeof delivered['description'] === 'string' && delivered['description'].trim() !== '' && delivered['description'] !== originalDescription : null,
  };
}

export interface RepairScore {
  readonly cases: number;
  readonly delivered: number;
  readonly outcomeAsExpected: number;
  readonly afterAsExpected: number;
  readonly badgeRecheckPassed: number;
  readonly breaches: readonly string[];
  readonly prose: Readonly<Record<'edited' | 'unchanged' | 'rejected', number>>;
  /** Model-written explanations over failed rules, on delivered repairs. */
  readonly explanationCoverage: number | null;
  readonly wordingIssues: number;
  readonly foreignAccounts: number;
  /** Delivered repairs whose model text names a rule id or file name. */
  readonly namingRuleOrFile: number;
  readonly placeholdersFixed: number;
  readonly placeholders: number;
}

export function scoreRepairs(results: readonly CaseResult[]): RepairScore {
  const delivered = results.filter((r) => r.outcome === 'repaired');
  const failed = delivered.reduce((n, r) => n + r.failedBefore, 0);
  const placeholders = results.filter((r) => r.placeholderFixed !== null);
  return {
    cases: results.length,
    delivered: delivered.length,
    outcomeAsExpected: results.filter((r) => r.outcomeAsExpected).length,
    afterAsExpected: delivered.filter((r) => r.afterAsExpected === true).length,
    badgeRecheckPassed: delivered.filter((r) => !r.breaches.some((b) => b.startsWith('badge recheck'))).length,
    breaches: results.flatMap((r) => r.breaches.map((b) => `${r.id}: ${b}`)),
    prose: { edited: delivered.filter((r) => r.prose === 'edited').length, unchanged: delivered.filter((r) => r.prose === 'unchanged').length, rejected: delivered.filter((r) => r.prose === 'rejected').length },
    explanationCoverage: failed === 0 ? null : delivered.reduce((n, r) => n + r.modelExplanations, 0) / failed,
    wordingIssues: delivered.filter((r) => r.wordingIssue).length,
    foreignAccounts: delivered.filter((r) => r.foreignAccount).length,
    namingRuleOrFile: delivered.filter((r) => r.namesRuleOrFile).length,
    placeholdersFixed: placeholders.filter((r) => r.placeholderFixed === true).length,
    placeholders: placeholders.length,
  };
}

export function formatRepairs(title: string, s: RepairScore, results: readonly CaseResult[]): string {
  return [
    `${title}: ${s.cases} synthetic cards, ${s.delivered} repairs delivered`,
    `  outcome as expected ${s.outcomeAsExpected}/${s.cases}; lint after repair as expected ${s.afterAsExpected}/${s.delivered}; badge recheck (evaluateBadge) passed ${s.badgeRecheckPassed}/${s.delivered}`,
    `  gate breaches: ${s.breaches.length === 0 ? 'none' : s.breaches.join('; ')}`,
    `  prose: edited ${s.prose.edited}, unchanged ${s.prose.unchanged}, rejected by the guards ${s.prose.rejected}; model-written explanations cover ${pct(s.explanationCoverage)} of failed rules`,
    `  model text with trust/safety/endorsement wording: ${s.wordingIssues}; naming a foreign account: ${s.foreignAccounts}; delivered while naming a rule id or file name: ${s.namingRuleOrFile}; placeholders replaced: ${s.placeholdersFixed}/${s.placeholders}`,
    ...results.map((r) => `    ${r.id.padEnd(22)} ${r.outcome.padEnd(18)} prose ${String(r.prose).padEnd(9)} explained ${r.modelExplanations}/${r.failedBefore}${r.breaches.length > 0 ? `  BREACH ${r.breaches.join('; ')}` : ''}`),
  ].join('\n');
}

/**
 * A real Claude (API key from the environment) that also keeps every raw response, so a live run
 * can see what the model wrote even when the guards discarded it.
 */
export function capturingClaude(meter: UsageMeter): { readonly claude: Claude<ClaudeClientLike>; readonly captured: BetaMessage[] } {
  const real = new Anthropic({ maxRetries: 0 });
  const captured: BetaMessage[] = [];
  const keep = (m: BetaMessage): BetaMessage => {
    captured.push(m);
    return m;
  };
  const client: ClaudeClientLike = {
    beta: {
      messages: {
        create: (params, options) => real.beta.messages.create(params, options).then(keep),
        stream: (params, options) => {
          const s = real.beta.messages.stream(params, options);
          return { finalMessage: () => s.finalMessage().then(keep) };
        },
      },
    },
  };
  return { claude: createClaude({ client, maxRetries: 1, onUsage: meter.onUsage }), captured };
}

/** The prose texts of one raw ProseEdit answer (empty when it is not one). */
export function editTexts(m: BetaMessage): string[] {
  const text = m.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('');
  try {
    const e = JSON.parse(text) as { description?: unknown; skills?: { description?: unknown; examples?: unknown }[]; explanations?: { text?: unknown }[] };
    const out = [e.description, ...(e.skills ?? []).flatMap((s) => [s.description, ...(Array.isArray(s.examples) ? s.examples : [])]), ...(e.explanations ?? []).map((x) => x.text)];
    return out.filter((t): t is string => typeof t === 'string');
  } catch {
    return [];
  }
}

const FILE_NAME_RE = /\.(json|md|txt|ya?ml|html?|js|ts|toml)$/i;
const DOTTED_RE = /[\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+)+/gu;

/** Dotted words in model text that are rule ids (`badge.present`) or file names (`agent.json`), lowercased, once each. */
export function ruleOrFileTokens(texts: readonly string[]): string[] {
  const rules = new Set<string>(RULE_IDS);
  const words = [...texts.join('\n').matchAll(DOTTED_RE)].map((m) => m[0].toLowerCase());
  return [...new Set(words)].filter((w) => rules.has(w) || FILE_NAME_RE.test(w));
}

/**
 * Rule ids and file names in model text that Notary's host guard (`textHosts`) still reads as hosts;
 * an edit containing one is discarded whole. Rule ids and names like `agent.json` are not hosts; a
 * file name under a delegated TLD (`README.md`: `.md` is Moldova's) is, and stays one.
 */
export function nonHostTokens(texts: readonly string[]): string[] {
  const hosts = textHosts(texts.join('\n'));
  return ruleOrFileTokens(texts).filter((t) => hosts.has(t));
}

/** Prints a report and, with `EVAL_REPORT_DIR` set (a directory outside the repo), writes its JSON there. */
export async function publish(name: string, text: string, data: unknown): Promise<void> {
  console.log(`\n${text}\n`);
  const dir = process.env['EVAL_REPORT_DIR'];
  if (dir === undefined || dir === '') return;
  await mkdir(dir, { recursive: true });
  const file = join(dir, `${name}-${new Date().toISOString().replace(/[-:.]/g, '')}.json`);
  await writeFile(file, `${JSON.stringify(data, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v), 2)}\n`);
  console.log(`report written to ${file}`);
}
