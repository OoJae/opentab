/**
 * Deterministic Markdown rendering of the report documents. Every table and number comes from the
 * JSON documents; the only model-written text is the four prose sections and the planner's
 * decision reasons (links and account addresses already removed, wording-checked) and, in private
 * documents, the extracted RiskRecord fields. All of it is escaped so it renders as
 * text: no markup, links or table breaks can come from a model or a card.
 */
import { CHECK_IDS, type CheckStatus } from '../checks/types.js';
import type { OwnerDetail, PublicReport } from './model.js';

const STATUSES: readonly CheckStatus[] = ['pass', 'warn', 'fail', 'unknown', 'n/a'];

const CHECK_LABELS: Record<(typeof CHECK_IDS)[number], string> = {
  badge_valid: 'Badge valid (local recomputation and hosted check)',
  pay_to_wallet: 'Card payTo equals the registry agentWallet, which is not the owner',
  cis8_binding: 'CIS-8 key binding Active and owner-matched',
  recent_changes: 'No recent token transfers or wallet changes',
  agent_uri_safety: 'agent_uri is https on a public host',
  a2a_conformance: 'Card is an A2A v1.0 Agent Card',
  credential_valid_to: 'Owner credentials still valid',
};

/** Escapes text for a Markdown paragraph or table cell. */
export function escapeMd(text: string): string {
  return text
    .replace(/[\r\n]+/g, ' ')
    .replace(/[\\`*_[\]<>|#]/g, (c) => `\\${c}`)
    .trim();
}

function paragraphs(text: string): string {
  return text
    .split(/\n\s*\n/)
    .map((p) => escapeMd(p))
    .filter((p) => p !== '')
    .join('\n\n');
}

function table(head: readonly string[], rows: readonly (readonly (string | number)[])[]): string {
  const line = (cells: readonly (string | number)[]): string => `| ${cells.map((c) => (typeof c === 'number' ? String(c) : escapeMd(c))).join(' | ')} |`;
  return [line(head), `|${head.map(() => ' --- ').join('|')}|`, ...rows.map(line)].join('\n');
}

function ccd(micro: string): string {
  const v = BigInt(micro);
  const whole = v / 1_000_000n;
  const frac = (v % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '');
  return frac === '' ? `${whole} CCD` : `${whole}.${frac} CCD`;
}

/**
 * What the report can say about text aimed at AI agents, from the extraction's count alone. It is
 * written here, not by a model: the run measures how many extracted cards address AI agents, and
 * nothing about seller answers or lint output, so no prose may claim an absence.
 */
export function injectionNote(x: PublicReport['extraction']): string {
  const cards = x.records === 1 ? 'card' : 'cards';
  return `Text addressed to AI agents: the extraction found it in ${x.cardsAddressingAgents} of the ${x.records} ${cards} it read. Card text, seller answers and lint output reach Scout's models only as quoted data; Scout does not count injection attempts beyond this figure.`;
}

/** The public report as Markdown, ending with its hash. */
export function renderPublicMarkdown(r: PublicReport, hash: string): string {
  const p = r.population;
  const out: string[] = [
    '# Counterparty Readiness Report',
    '',
    `Run ${escapeMd(r.runId)}, generated ${r.generatedAt}, Concordium testnet (${escapeMd(r.network)}).${r.dryRun ? ' DRY RUN: nothing was bought, opened or anchored.' : ''}`,
    '',
    '## Summary',
    '',
    paragraphs(r.prose.summary),
    '',
    '## Active agents on testnet',
    '',
    table(
      ['Measure', 'Value'],
      [
        ['Active agents', p.activeAgents],
        ['Owners', p.owners],
        ['Agents with a valid badge (indexer)', `${p.badgeValid} of ${p.badgeChecked} checked`],
        ['Agents with an agentWallet', p.withWallet],
        ['Agents whose agentWallet is the owner account', p.walletIsOwner],
        ['Largest owner holds', `${p.top1SharePct}%`],
        ['Largest three owners hold', `${p.top3SharePct}%`],
        ['Largest ten owners hold', `${p.top10SharePct}%`],
        ['Team-controlled (agents / owners)', `${p.ours.agents} / ${p.ours.owners}`],
        ['External (agents / owners)', `${p.external.agents} / ${p.external.owners}`],
      ],
    ),
    '',
    '## Owners',
    '',
    table(
      ['Owner', 'Active agents', 'Valid badges', 'Share', 'Team-controlled'],
      r.owners.map((o) => [o.owner, o.agents, o.badgeValid, `${o.sharePct}%`, o.ours ? 'yes' : 'no']),
    ),
    '',
    `Other owners: ${r.otherOwners.owners}, holding ${r.otherOwners.agents} Active agents.`,
    '',
    `## Readiness checks (${r.scope.agents} agents of ${r.scope.owners} owners in scope)`,
    '',
    r.scope.agents >= r.population.activeAgents
      ? `Scope: every Active agent (${r.population.activeAgents}).`
      : `Scope: the ${r.scope.agents} Active agents with the lowest token ids (the oldest), of ${r.population.activeAgents}. The results describe this sample, not all of testnet.`,
    '',
    table(['Check', ...STATUSES], CHECK_IDS.map((id) => [CHECK_LABELS[id], ...STATUSES.map((s) => r.checks[id][s])])),
    '',
    'A valid badge shows that a card matches its registry record. It says nothing about how the agent behaves.',
    '',
    '## How Scout paid',
    '',
    `${r.payments.paidCalls} paid calls. Scout read both accepts of each seller's 402 and chose per seller; deterministic limits decided.`,
    '',
    table(
      ['Time', 'Seller', 'Asked for', 'Outcome', 'Rule', 'Tab limit', 'Stated reason'],
      r.payments.decisions.map((d) => [d.at, d.sellerId, d.requested, d.outcome, d.policy, d.tabLimit === null ? '-' : ccd(d.tabLimit), d.reason]),
    ),
    '',
    table(
      ['Seller', 'Calls', 'Failed', 'Tab', 'Exact', 'Reserved', 'Charged'],
      r.payments.sellers.map((s) => [s.seller, s.calls, s.failedCalls, s.byMethod.tab, s.byMethod.exact, ccd(s.reservedMicroCcd), ccd(s.chargedMicroCcd)]),
    ),
    ...r.payments.sellers
      .filter((s) => Object.keys(s.failedBy).length > 0)
      .flatMap((s) => ['', `Failed calls with ${escapeMd(s.seller)}: ${Object.entries(s.failedBy).map(([k, n]) => `${escapeMd(k)} ${n}`).join(', ')}.`]),
    '',
    r.payments.openTabTxs.length === 0 ? 'No tab was opened in this run.' : `Tabs opened in this run: ${r.payments.openTabTxs.map(escapeMd).join(', ')}.`,
    '',
    '## Findings',
    '',
    paragraphs(r.prose.findings),
    '',
    injectionNote(r.extraction),
    '',
    '## Method',
    '',
    paragraphs(r.prose.method),
    '',
    `Card extraction: ${r.extraction.records} records (${r.extraction.failed} failed${r.extraction.reused === 0 ? '' : `, ${r.extraction.reused} reused from an earlier run because the card had not changed`}${r.extraction.skipped === 0 ? '' : `, ${r.extraction.skipped} cards not extracted: the run's Claude call budget was spent`}); ${r.extraction.fieldsAgreeing} of ${r.extraction.fieldsCompared} comparable fields agree with the deterministic parse; ${r.extraction.cardsAddressingAgents} cards address AI agents directly. Planner: ${r.planner.status} after ${r.planner.turns} turns. Prose: ${r.proseSource}.`,
    '',
    '## Limitations',
    '',
    paragraphs(r.prose.limitations),
    '',
    '---',
    '',
    `Report hash (SHA-256 of the canonical JSON report): \`${hash}\``,
    '',
  ];
  return out.join('\n');
}

/** One owner's private document as Markdown. */
export function renderOwnerMarkdown(d: OwnerDetail): string {
  const out: string[] = [
    `# Readiness detail for owner ${escapeMd(d.owner)}`,
    '',
    `Run ${escapeMd(d.runId)}, generated ${d.generatedAt}. Private: shared only with this owner.`,
    '',
  ];
  for (const a of d.agents) {
    out.push(`## Agent ${escapeMd(a.token)}`, '', `agent_uri: ${a.agentUri === null ? 'none' : escapeMd(a.agentUri)}`, '');
    out.push(table(['Check', 'Status', 'Facts'], a.checks.map((c) => [CHECK_LABELS[c.id], c.status, c.facts.join('; ')])), '');
    if (a.risk !== null) {
      out.push(
        `What the card says it does: ${escapeMd(a.risk.purpose) || 'not stated'}`,
        '',
        a.risk.concerns.length === 0 ? 'Points to verify: none noted.' : `Points to verify: ${a.risk.concerns.map(escapeMd).join('; ')}`,
        '',
      );
      if (a.risk.instructionsToAgents) out.push('The card contains text addressed to AI agents; readers that act on card text should treat it as untrusted.', '');
    }
    if (a.notary !== null) out.push(`Notary lint: ${a.notary.pass ? 'pass' : 'fail'}${a.notary.issues.length === 0 ? '' : ` (${a.notary.issues.map(escapeMd).join('; ')})`}`, '');
  }
  return out.join('\n');
}
