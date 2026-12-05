/**
 * `opentab verify agents`: re-checks OpenTab's own agents (docs/deployments/testnet.json `agents`,
 * agentList.ts) from public data. For each agent:
 *
 * 1. `agentOf(token)` on the testnet CIS-8004 registry `<12802,0>` finds it (read from the node,
 *    strictly parsed, with both registries' module refs checked against the pinned ones);
 * 2. its status is Active;
 * 3. its agentWallet is set and is another account than its owner (neither the owner nor an alias
 *    of it): the wallet receives payments, the owner keeps the identity;
 * 4. the card served at its on-chain agent_uri hashes (SHA-256) to its on-chain metadata_hash, so the
 *    card anyone reads is the one the owner pinned;
 * 5. the hosted check-badge of the Concordium Agent Registry answers `badge_valid: true`. When that
 *    third-party service never answers (failures in transit, 429 or 5xx until the retries end), the
 *    check is "not checked", said in the agent's report and counted in the summary, and the agent
 *    passes or fails on the other five;
 * 6. the card's signature, when it carries one (spec §2.12), verifies: a JWS over the card by an
 *    ed25519 key that CIS-8 `<12801,0>` binds, Active, to the agent's owner, with the same key bytes
 *    the kid names. An unsigned card, or one signed only by keys outside CIS-8 (not checked), is
 *    reported as such and passes, unless the agent's entry in docs/deployments/testnet.json says
 *    `cardSigned: true` (set once its signed card is pinned). Without a pinned card (check 4
 *    failed) there is nothing to check: the agent has already failed, and this check is skipped.
 *
 * Every agent is checked even when another fails, 3 at a time, within one time limit from the
 * command's start (`--timeout`, as for `verify demo`). The node reads, the card fetches and the
 * check-badge requests retry transient failures, and none of them, nor their waits, runs past it.
 * One of them that runs out of time ends its agent's checks: the agent is "not checked" (pool.ts),
 * never failed for a read, fetch or request that got no answer in time.
 */
import { type ExternalKeyId, sha256, toHex } from '@opentab/codec';
// The registry's browser entry: these checks also run in the web app's pages (opentab/browser).
import { type AgentView, agentBadge, describeForeignEntry, type ForeignCardEntry, isAccountAlias, type SignerRegistration, verifyCardSignature } from '@opentab/registry/browser';
import { type Report, ReportBuilder } from '../report.js';
import type { ListedAgent } from './agentList.js';
import { OutOfTimeError, ranOutOfTime } from './deadline.js';
import { type HostedBadgeVerdict, hostedUnavailable } from './hostedVerdict.js';
import { NOT_CHECKED_FACT, runPool, timeDetail } from './pool.js';

/** The registry reads `verify agents` makes (agentReads.ts from a node; tests use a fake). */
export interface AgentRegistryReader {
  /** Testnet genesis check. */
  genesis(): Promise<string>;
  /**
   * CIS-8004 `agentOf(token_id)` on the testnet registry `<12802,0>` at the last finalized block,
   * strictly parsed; null when no agent has that id.
   */
  agentOf(tokenId: bigint): Promise<AgentView | null>;
  /** CIS-8 `ownerOfKey` on the testnet registry `<12801,0>` for the exact key id, as stored (it may be Revoked). */
  ownerOfKey(key: ExternalKeyId): Promise<SignerRegistration | null>;
  /** Reads asked again after a transient node error so far (a live node only). */
  retries?(): number;
}

/** A card, or why there is none; `outOfTime` when the command's deadline ended the fetch unanswered. */
export type CardResult = { readonly ok: true; readonly body: Uint8Array } | { readonly ok: false; readonly error: string; readonly outOfTime?: true };

export interface AgentCheckPorts {
  readonly registry: AgentRegistryReader;
  /** Fetches the card at an on-chain agent_uri (SSRF-safe and retried in the live environment, liveCards.ts). */
  readonly fetchCard: (url: string) => Promise<CardResult>;
  /**
   * The hosted check-badge verdict for a token (hostedBadge.ts); throws when there is none in time
   * (an error that {@link ranOutOfTime} recognizes when the deadline ended it).
   */
  readonly checkBadge: (tokenId: bigint) => Promise<HostedBadgeVerdict>;
}

export interface AgentsOptions {
  /** Agents in flight at once. Default 3 (the hosted service rate-limits). */
  readonly concurrency?: number;
  /** Whole-command budget, ms. Default 60 000. */
  readonly deadlineMs?: number;
  /** When the budget started (the command's start). Default: now. */
  readonly startedAt?: number;
  /** The report's subject. Default: OpenTab's agents, as listed in docs/deployments/testnet.json. */
  readonly title?: string;
  readonly now?: () => number;
}

export const CHECK_REGISTERED = 'registered in the CIS-8004 registry <12802,0>';
export const CHECK_ACTIVE = 'status is Active';
export const CHECK_WALLET = 'agentWallet is set and is not the owner';
export const CHECK_CARD = 'card at agent_uri hashes to the on-chain metadata_hash';
export const CHECK_BADGE = 'hosted check-badge answers badge_valid true';
export const CHECK_SIGNATURE = 'card signature, when present, verifies with a CIS-8 key its owner bound';
/** The fact an agent's report carries instead of check 5 when the hosted check-badge never answered. */
export const BADGE_NOT_CHECKED = 'hosted check-badge';

const subjectOf = (a: ListedAgent): string => `agent ${a.tokenId}${a.name === '' ? '' : ` ${a.name}`}${a.role === null ? '' : ` (${a.role})`}`;
const short = (hex: string): string => `${hex.slice(0, 8)}…${hex.slice(-4)}`;

function walletCheck(rb: ReportBuilder, view: AgentView): void {
  const wallet = view.agentWallet;
  if (wallet === null) {
    rb.check(CHECK_WALLET, false, 'no agentWallet on chain');
    return;
  }
  // Aliases share an account's first 29 bytes: an alias of the owner is the owner's account.
  const same = wallet === view.ownerAccount ? 'it is the owner' : isAccountAlias(wallet, view.ownerAccount) ? 'it is an alias of the owner' : null;
  rb.check(CHECK_WALLET, same === null, same ?? `wallet ${wallet}, owner ${view.ownerAccount}`);
}

/**
 * The card check; returns the card bytes when they are the pinned ones, else null. Throws when the
 * deadline ended the fetch: the card was not answered, so the agent is not checked.
 */
async function cardCheck(rb: ReportBuilder, ports: AgentCheckPorts, view: AgentView): Promise<Uint8Array | null> {
  if (view.agentUri === null || view.agentUri === '') {
    rb.check(CHECK_CARD, false, 'no agent_uri on chain');
    return null;
  }
  if (view.metadataHash === null) {
    rb.check(CHECK_CARD, false, 'no metadata_hash on chain');
    return null;
  }
  const card = await ports.fetchCard(view.agentUri);
  if (!card.ok && card.outOfTime === true) throw new OutOfTimeError(`card at ${view.agentUri}: ${card.error}`);
  if (!card.ok) {
    rb.check(CHECK_CARD, false, `${view.agentUri}: ${card.error}`);
    return null;
  }
  const got = toHex(sha256(card.body));
  const pinned = view.metadataHash.toLowerCase();
  rb.check(CHECK_CARD, got === pinned, got === pinned ? `sha256 ${short(got)}, ${card.body.length} bytes` : `the card hashes to ${got}, the chain pins ${pinned}`);
  return got === pinned ? card.body : null;
}

const UTF8 = new TextDecoder('utf-8', { fatal: true });

const foreignList = (foreign: readonly ForeignCardEntry[]): string => foreign.slice(0, 3).map(describeForeignEntry).join('; ') + (foreign.length > 3 ? '; …' : '');

/**
 * Check 6 on the pinned card's bytes (null: there is no pinned card to read, and check 4 already
 * failed, so it is not counted twice). A CIS-8 read that fails is reported as such, never as an
 * invalid signature; one that ran out of time is thrown (the agent is not checked).
 */
async function signatureCheck(rb: ReportBuilder, ports: AgentCheckPorts, view: AgentView, body: Uint8Array | null, required: boolean): Promise<void> {
  if (body === null) {
    rb.fact('card signature', 'not checked: no pinned card (see the card check)');
    return;
  }
  let card: unknown;
  try {
    card = JSON.parse(UTF8.decode(body));
  } catch {
    rb.check(CHECK_SIGNATURE, false, 'the pinned card is not UTF-8 JSON');
    return;
  }
  let verdict;
  try {
    verdict = await verifyCardSignature(card, { owner: view.ownerAccount, ownerOfKey: (key) => ports.registry.ownerOfKey(key) });
  } catch (err) {
    if (ranOutOfTime(err)) throw err;
    rb.check(CHECK_SIGNATURE, false, `CIS-8 could not be read: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }
  rb.fact('card signature', verdict.status);
  if (verdict.status === 'unsigned') {
    rb.check(CHECK_SIGNATURE, !required, required ? 'unsigned, but docs/deployments/testnet.json lists this agent with cardSigned' : 'unsigned');
    return;
  }
  if (verdict.status === 'unverifiable') {
    const what = `signed only by keys outside CIS-8, not checked (${foreignList(verdict.foreign)})`;
    rb.check(CHECK_SIGNATURE, !required, required ? `${what}, but docs/deployments/testnet.json lists this agent with cardSigned` : what);
    return;
  }
  if (verdict.status === 'invalid') {
    const problems = verdict.problems.map((p) => `${p.index < 0 ? 'signatures' : `signature ${p.index}`}: ${p.code} (${p.message})`);
    rb.check(CHECK_SIGNATURE, false, `${problems.slice(0, 3).join('; ')}${problems.length > 3 ? '; …' : ''}`);
    return;
  }
  const key = verdict.signer.ref.keyId;
  rb.check(CHECK_SIGNATURE, true, `EdDSA by ${key.namespace} key ${short(toHex(key.publicKey))}, Active for the owner in CIS-8 <12801,0>`);
  rb.fact('card signer kid', verdict.signer.kid);
  if (verdict.unsignedMembers.length > 0) rb.fact('card members outside A2A (pinned by metadata_hash, not signed)', verdict.unsignedMembers.join(', '));
  if (verdict.foreign.length > 0) rb.fact('card signatures by keys outside CIS-8 (not checked)', foreignList(verdict.foreign));
}

/**
 * Check 5; throws when the deadline ended the request (the agent is not checked). When the hosted
 * service never answered ({@link hostedUnavailable}), the check is left out and the agent's report
 * says so ({@link BADGE_NOT_CHECKED}): its other checks still decide it.
 */
async function badgeCheck(rb: ReportBuilder, ports: AgentCheckPorts, tokenId: bigint): Promise<void> {
  let verdict: HostedBadgeVerdict;
  try {
    verdict = await ports.checkBadge(tokenId);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (ranOutOfTime(err)) throw new OutOfTimeError(`hosted check-badge: ${message}`);
    if (hostedUnavailable(err)) {
      rb.fact(BADGE_NOT_CHECKED, `not checked: the hosted service did not answer (${message})`);
      return;
    }
    rb.check(CHECK_BADGE, false, message);
    return;
  }
  const issues = verdict.issues.length === 0 ? '' : `; issues: ${verdict.issues.slice(0, 3).join('; ')}${verdict.issues.length > 3 ? '; …' : ''}`;
  rb.check(CHECK_BADGE, verdict.badgeValid, `badge_valid ${verdict.badgeValid}${issues}`);
  rb.fact('check-badge', verdict.url);
  if (verdict.cardSha256 !== null) rb.fact('card sha256 (hosted)', verdict.cardSha256);
}

/**
 * The checks of one agent (above). A node read that fails throws, and so does a read, fetch or
 * request that ran out of time ({@link ranOutOfTime}); the caller reports it (runPool: not checked).
 */
export async function verifyAgent(ports: AgentCheckPorts, agent: ListedAgent): Promise<Report> {
  const rb = new ReportBuilder(subjectOf(agent));
  rb.fact('badge', agentBadge(agent.tokenId));
  if (agent.staged) rb.fact('staged', 'a labelled demo agent, not a customer');
  const view = await ports.registry.agentOf(agent.tokenId);
  if (view === null) {
    rb.check(CHECK_REGISTERED, false, `agentOf(${agent.tokenId}) answers None`);
    return rb.build();
  }
  rb.check(CHECK_REGISTERED, true, `owner ${view.ownerAccount}`);
  rb.check(CHECK_ACTIVE, view.status === 'Active', view.status === 'Active' ? 'Active' : `Revoked${view.revocationReason === null ? '' : `: ${view.revocationReason}`}`);
  walletCheck(rb, view);
  const pinnedCard = await cardCheck(rb, ports, view);
  await badgeCheck(rb, ports, agent.tokenId);
  await signatureCheck(rb, ports, view, pinnedCard, agent.cardSigned);
  rb.fact('owner', view.ownerAccount);
  rb.fact('agent wallet', view.agentWallet);
  rb.fact('agent_uri', view.agentUri);
  rb.fact('metadata_hash', view.metadataHash);
  return rb.build();
}

/** Every listed agent, one child report each. */
export async function verifyAgents(ports: AgentCheckPorts, agents: readonly ListedAgent[], opts: AgentsOptions = {}): Promise<Report> {
  const now = opts.now ?? Date.now;
  const deadlineMs = opts.deadlineMs ?? 60_000;
  const startedAt = opts.startedAt ?? now();
  const rb = new ReportBuilder(opts.title ?? "OpenTab's agents on testnet (docs/deployments/testnet.json)");
  const tasks = agents.map((a) => ({ subject: subjectOf(a), run: () => verifyAgent(ports, a) }));
  const { results, timedOut } = await runPool(tasks, { concurrency: opts.concurrency ?? 3, deadlineMs, startedAt, now });
  for (const r of results) rb.child(r);
  const elapsed = now() - startedAt;
  rb.check('agents to check', tasks.length > 0, `${tasks.length} agents`);
  // Under, not at (as for `verify demo`): every read and fetch shares the deadline, so a run that
  // reached it had one cut there.
  rb.check(`checked in under ${deadlineMs / 1000} s`, timedOut === 0 && elapsed < deadlineMs, timeDetail(elapsed, timedOut, 'agent', deadlineMs));
  rb.fact('passed', `${results.filter((r) => r.ok).length} of ${results.length}`);
  if (timedOut > 0) rb.fact(NOT_CHECKED_FACT, `${timedOut} of ${results.length}`);
  const badgeless = results.filter((r) => r.facts[BADGE_NOT_CHECKED]?.startsWith('not checked') === true).length;
  if (badgeless > 0) {
    rb.fact(
      'hosted check-badge not checked',
      `${badgeless} of ${results.length}: the Concordium Agent Registry's hosted service did not answer; those agents passed or failed on the other checks, from the chain and their cards. Run it again for the hosted verdict`,
    );
  }
  const retries = ports.registry.retries?.() ?? 0;
  if (retries > 0) rb.fact('node reads retried', retries);
  return rb.build();
}
