/**
 * `GET /agents.json`: the reads about OpenTab's agents that a browser cannot make, for the /agents
 * and /verify pages (src/lib/agentReads.ts has the format). For each agent of
 * docs/deployments/testnet.json, the server reads with the CLI's own `verify agents` reads
 * (`@useopentab/cli/agents`):
 *
 * - `agentOf` on the CIS-8004 registry at the last finalized block (after the genesis check, with
 *   both registries' module refs checked, retried like the CLI's reads);
 * - the card at its on-chain agent_uri, https only, through @opentab/registry's SSRF-safe fetch
 *   (the host resolved once to a public address, at most 64 KiB and 3 redirects), passed on byte
 *   for byte. Only OpenTab's own tokens are read, so a request never names what is fetched;
 * - when those bytes are the pinned card (SHA-256 = metadata_hash): CIS-8 `ownerOfKey` for its
 *   signing keys, the reads `readCardSigners` makes (at most 4 keys, stopping at the first binding
 *   that stands for the owner);
 * - the hosted check-badge's verdict.
 *
 * Bounded: 3 agents at a time and one deadline (45 s) for every read and retry wait of a refresh;
 * a card fetch that deadline cut says so (`outOfTime`), so the page leaves the card unchecked.
 * Cached: one refresh at a time; a complete answer is served for 2 minutes, one with a failed read
 * for 15 s; after that the last answer is still served while the next refresh runs, so a request
 * waits only for the first one. The page re-checks everything it can (lib/agentChecks.ts) and
 * labels what only the server read.
 */
import { base64urlEncode, encodeExternalKeyId, sha256, TESTNET_GENESIS_HEX, toHex } from '@opentab/codec';
import { accountToBase58, checkCardSignatures, readCardSigners, type AgentView, type SignerRegistration } from '@opentab/registry/browser';
import type { AgentRegistryReader, CardResult, HostedBadgeVerdict, ListedAgent } from '@useopentab/cli/agents';
import type { Context, Hono } from 'hono';
import { AGENT_READS_FORMAT, AGENT_READS_PATH, type AgentRead, type AgentReads, MAX_AGENT_URI_CHARS, MAX_REASON_CHARS, type ServerAgentView } from '../src/lib/agentReads.js';
import type { Logger } from './log.js';

/** The reads, as `verify agents` makes them (agentsLive.ts); tests pass fakes. */
export interface AgentReadPorts {
  /**
   * A registry reader whose node reads and retries end by `deadlineAt`. One per refresh: the
   * CLI's reader checks the registries' module refs once and keeps that answer.
   */
  readonly registry: (deadlineAt: number) => AgentRegistryReader;
  /** The card at an on-chain agent_uri (never throws). */
  readonly fetchCard: (url: string, deadlineAt: number) => Promise<CardResult>;
  /** The hosted check-badge's verdict; throws when there is none in time. */
  readonly checkBadge: (tokenId: bigint, deadlineAt: number) => Promise<HostedBadgeVerdict>;
}

export const AGENT_READ_LIMITS = {
  /** Agents read at once (the hosted check-badge rate-limits, as for `verify agents`). */
  concurrency: 3,
  /** Every read and wait of one refresh ends within this. */
  deadlineMs: 45_000,
  /** A complete answer is reused this long. */
  freshMs: 120_000,
  /** An answer with a failed read is reused this long. */
  retryMs: 15_000,
} as const;

const clip = (text: string, max = MAX_REASON_CHARS): string => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);
const messageOf = (e: unknown): string => clip(e instanceof Error ? e.message : String(e));
const failed = (e: unknown): { readonly ok: false; readonly error: string } => ({ ok: false, error: typeof e === 'string' ? clip(e) : messageOf(e) });

function viewJson(view: AgentView): ServerAgentView {
  return {
    ownerAccount: view.ownerAccount,
    agentWallet: view.agentWallet,
    agentUri: view.agentUri,
    metadataHash: view.metadataHash === null ? null : view.metadataHash.toLowerCase(),
    status: view.status,
    registeredAt: view.registeredAt.toString(),
    revokedAt: view.revokedAt === null ? null : view.revokedAt.toString(),
    revocationReason: view.revocationReason === null ? null : clip(view.revocationReason, 1024),
  };
}

function registrationJson(r: SignerRegistration): NonNullable<Extract<NonNullable<AgentRead['signers']>, { ok: true }>['keys'][number]['registration']> {
  return { status: r.status, owner: typeof r.owner === 'string' ? r.owner : accountToBase58(r.owner), externalKey: toHex(r.externalKey) };
}

const UTF8 = new TextDecoder('utf-8', { fatal: true });

/**
 * The CIS-8 reads the signature check of a pinned card needs (null: none, because the card is not
 * JSON or carries no OpenTab signature that verifies). A read that fails is reported as such.
 */
async function readSigners(registry: AgentRegistryReader, owner: string, body: Uint8Array): Promise<AgentRead['signers']> {
  let card: unknown;
  try {
    card = JSON.parse(UTF8.decode(body));
  } catch {
    return null;
  }
  const scan = checkCardSignatures(card);
  if (scan.status !== 'signed' || scan.verified.length === 0) return null;
  try {
    const registrations = await readCardSigners(scan, owner, (key) => registry.ownerOfKey(key));
    const keys: Extract<NonNullable<AgentRead['signers']>, { ok: true }>['keys'][number][] = [];
    for (const entry of scan.verified) {
      if (!registrations.has(entry.kid)) continue;
      const keyId = toHex(encodeExternalKeyId(entry.ref.keyId));
      if (keys.some((k) => k.keyId === keyId)) continue;
      const r = registrations.get(entry.kid) ?? null;
      keys.push({ keyId, registration: r === null ? null : registrationJson(r) });
    }
    return { ok: true, keys };
  } catch (e) {
    return failed(`CIS-8 could not be read: ${messageOf(e)}`);
  }
}

/** Every read about one agent; each failure is kept beside the others. */
async function readAgent(registry: AgentRegistryReader, ports: AgentReadPorts, agent: ListedAgent, deadlineAt: number): Promise<AgentRead> {
  const hostedBadge = ports.checkBadge(agent.tokenId, deadlineAt).then(
    (v): AgentRead['hostedBadge'] => ({ ok: true, url: v.url, badgeValid: v.badgeValid, cardSha256: v.cardSha256, issues: v.issues.slice(0, 50).map((i) => clip(i)) }),
    (e: unknown) => failed(e),
  );
  let view: AgentView | null;
  try {
    view = await registry.agentOf(agent.tokenId);
  } catch (e) {
    return { tokenId: agent.tokenId.toString(), chain: failed(e), card: null, signers: null, hostedBadge: await hostedBadge };
  }
  if (view !== null && view.agentUri !== null && view.agentUri.length > MAX_AGENT_URI_CHARS) {
    return { tokenId: agent.tokenId.toString(), chain: failed(`its agent_uri is longer than ${MAX_AGENT_URI_CHARS} characters`), card: null, signers: null, hostedBadge: await hostedBadge };
  }
  let card: AgentRead['card'] = null;
  let signers: AgentRead['signers'] = null;
  // The CLI's fetch takes https only; any other agent_uri (none, a data: URI) is left to the page's checks.
  if (view?.agentUri?.startsWith('https://') === true) {
    const fetched = await ports.fetchCard(view.agentUri, deadlineAt);
    // A fetch the deadline cut is passed on as such: the page leaves the card "not checked", not failed.
    card = fetched.ok
      ? { ok: true, url: view.agentUri, body: base64urlEncode(fetched.body) }
      : fetched.outOfTime === true
        ? { ...failed(fetched.error), outOfTime: true }
        : failed(fetched.error);
    if (fetched.ok && view.metadataHash !== null && toHex(sha256(fetched.body)) === view.metadataHash.toLowerCase()) {
      signers = await readSigners(registry, view.ownerAccount, fetched.body);
    }
  }
  return { tokenId: agent.tokenId.toString(), chain: { ok: true, view: view === null ? null : viewJson(view) }, card, signers, hostedBadge: await hostedBadge };
}

function notRead(agent: ListedAgent, why: string): AgentRead {
  return { tokenId: agent.tokenId.toString(), chain: failed(why), card: null, signers: null, hostedBadge: failed(why) };
}

export interface ReadAgentsOptions {
  readonly now: () => number;
  readonly concurrency?: number;
  readonly deadlineMs?: number;
}

/** One refresh: the genesis check, then every agent, a few at a time, within one deadline. Never throws. */
export async function readAgents(ports: AgentReadPorts, agents: readonly ListedAgent[], opts: ReadAgentsOptions): Promise<AgentReads> {
  const startedAt = opts.now();
  const deadlineMs = opts.deadlineMs ?? AGENT_READ_LIMITS.deadlineMs;
  const deadlineAt = startedAt + deadlineMs;
  const base = { format: AGENT_READS_FORMAT, network: 'testnet', readAt: new Date(startedAt).toISOString() } as const;
  const registry = ports.registry(deadlineAt);
  try {
    const genesis = await registry.genesis();
    if (genesis !== TESTNET_GENESIS_HEX) return { ...base, error: 'the node the server reads is not on Concordium testnet', agents: [] };
  } catch (e) {
    return { ...base, error: `the node could not be read: ${messageOf(e)}`, agents: [] };
  }
  const results: AgentRead[] = new Array<AgentRead>(agents.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const i = next++;
      const agent = agents[i];
      if (agent === undefined) return;
      if (opts.now() >= deadlineAt) {
        results[i] = notRead(agent, `not read: over the ${deadlineMs / 1000} s limit`);
        continue;
      }
      try {
        results[i] = await readAgent(registry, ports, agent, deadlineAt);
      } catch (e) {
        results[i] = notRead(agent, messageOf(e));
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(opts.concurrency ?? AGENT_READ_LIMITS.concurrency, agents.length)) }, worker));
  return { ...base, error: null, agents: results };
}

/** True when nothing in the answer failed: it is then reused for the longer time. */
export function isComplete(reads: AgentReads): boolean {
  return (
    reads.error === null &&
    reads.agents.every((a) => a.chain.ok && (a.card === null || a.card.ok) && (a.signers === null || a.signers.ok) && a.hostedBadge.ok)
  );
}

export interface AgentReadsCacheOptions {
  readonly now: () => number;
  readonly freshMs?: number;
  readonly retryMs?: number;
  /** Called after each refresh (a log line). */
  readonly onRefresh?: (reads: AgentReads, ms: number) => void;
}

/**
 * `load` behind a cache (see the module comment): one refresh at a time, the last answer served
 * while the next refresh runs. A refresh that throws leaves the last answer in place; with none, the
 * request that waited for it fails.
 */
export function cachedAgentReads(load: () => Promise<AgentReads>, opts: AgentReadsCacheOptions): () => Promise<AgentReads> {
  let last: { readonly reads: AgentReads; readonly at: number } | null = null;
  let running: Promise<AgentReads> | null = null;
  const refresh = (): Promise<AgentReads> => {
    if (running === null) {
      const started = opts.now();
      running = load()
        .then((reads) => {
          last = { reads, at: opts.now() };
          opts.onRefresh?.(reads, opts.now() - started);
          return reads;
        })
        .finally(() => {
          running = null;
        });
    }
    return running;
  };
  return async () => {
    if (last === null) return refresh();
    const ttl = isComplete(last.reads) ? (opts.freshMs ?? AGENT_READ_LIMITS.freshMs) : (opts.retryMs ?? AGENT_READ_LIMITS.retryMs);
    // A failed refresh in the background keeps the last answer; the next request tries again.
    if (opts.now() - last.at >= ttl) refresh().catch(() => undefined);
    return last.reads;
  };
}

/** The log fields of a refresh: counts only, never a URL or an error text. */
export function refreshLogFields(reads: AgentReads, ms: number): Readonly<Record<string, number | boolean>> {
  const count = (f: (a: AgentRead) => boolean): number => reads.agents.filter(f).length;
  return {
    ms,
    agents: reads.agents.length,
    nodeOk: reads.error === null,
    chainFailed: count((a) => !a.chain.ok),
    cardFailed: count((a) => a.card !== null && !a.card.ok),
    signersFailed: count((a) => a.signers !== null && !a.signers.ok),
    badgeFailed: count((a) => !a.hostedBadge.ok),
  };
}

const JSON_TYPE = 'application/json; charset=utf-8';

/** Adds `GET /agents.json` (and HEAD) to `app`. */
export function agentReadRoutes(app: Hono, reads: () => Promise<AgentReads>, logger: Logger): void {
  app.get(AGENT_READS_PATH, async (c: Context) => {
    let body: string;
    try {
      body = JSON.stringify(await reads());
    } catch (e) {
      logger.warn('agent_reads_failed', { name: e instanceof Error ? e.name : 'unknown' });
      return c.json({ error: 'agents_unavailable', message: 'The server could not read the agents. Try again shortly.' }, 503, { 'Cache-Control': 'no-store' });
    }
    // The server keeps its own cache (above); the browser asks it each time.
    return c.body(body, 200, { 'Content-Type': JSON_TYPE, 'Cache-Control': 'no-cache' });
  });
}
