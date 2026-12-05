/**
 * OpenTab's agents, checked on a page (/agents, /verify) with the six checks of
 * `opentab verify agents`: the CLI's own `verifyAgent` (opentab/browser, not a copy), run in this
 * browser over ports that record where each input came from.
 *
 * - The registry record (`agentOf`) is read from the node in this browser, every agent at the node's
 *   last finalized block, after both registries' module refs were checked (api/node.ts). When the
 *   node cannot be read here, the server's read is used, and the three checks that rest on it say
 *   so; the sources line counts the agents that fell back to it. A registry whose module, read here,
 *   is not its pin fails the registry check, and the server's read is not used in its place.
 * - The card bytes come from the server: agent_uri may name any origin, and the page's Content
 *   Security Policy lets it connect only to its own services and the node, so the server fetches the
 *   card with the CLI's SSRF-safe fetch. This browser hashes the bytes against the on-chain
 *   metadata_hash, so a server cannot pass off other bytes.
 *   A fetch the server's deadline cut (`outOfTime`) leaves the card not checked.
 * - The card's JWS is verified in this browser (@opentab/registry/browser, the code the CLI runs). The
 *   CIS-8 registrations of its keys are read by the server; the binding rules (Active, the agent's
 *   owner, the same key bytes) are applied here.
 * - The hosted check-badge's verdict is asked by the server.
 *
 * A browser could make the CIS-8 `ownerOfKey` read (a plain invokeContract over gRPC-web) and the
 * check-badge request (it answers any origin) itself, but the CLI's code for both imports Node-only
 * modules (@opentab/registry's root entry), so the page takes the server's reads, made with that
 * code, and says it takes them on the server's word.
 *
 * What could not be read is "not checked", never failed: a check fails only on what was read. A
 * card that does not hash to its pin fails, and its fields are not shown. Loaded on demand: it
 * pulls in the card and signature code.
 */
import { accountAddressToBase58, base64urlDecode, type AgentView as CodecAgentView, encodeExternalKeyId, type ExternalKeyId, fromHex, sha256, TESTNET_GENESIS_HEX, toHex } from '@opentab/codec';
import { a2aEndpointUrl, declaredHandshakeBindings, statesHandshakeBindings } from '@opentab/handshake/card';
import { type AgentView, type CardSignatureVerdict, checkCardSignatures, type SignerRegistration, verifyCardSignature } from '@opentab/registry/browser';
import {
  type AgentCheckPorts,
  CHECK_ACTIVE,
  CHECK_BADGE,
  CHECK_CARD,
  CHECK_REGISTERED,
  CHECK_SIGNATURE,
  CHECK_WALLET,
  type ListedAgent,
  listedAgents,
  type Report,
  verifyAgent,
} from '@useopentab/cli/browser';
import type { RegistryNode } from '../api/node.js';
import type { AgentRead, AgentReads, ServerAgentView } from './agentReads.js';
import { RegistryChangedError } from './moduleRefs.js';

export type CheckKey = 'registered' | 'active' | 'wallet' | 'card' | 'badge' | 'signature';

/** The six checks of `verify agents`, in its order, by the page's key and the CLI's name. */
export const AGENT_CHECKS: readonly (readonly [CheckKey, string])[] = [
  ['registered', CHECK_REGISTERED],
  ['active', CHECK_ACTIVE],
  ['wallet', CHECK_WALLET],
  ['card', CHECK_CARD],
  ['badge', CHECK_BADGE],
  ['signature', CHECK_SIGNATURE],
];
/** Agents read from the node at once (the public node rate-limits, as for the bundle's node checks). */
export const NODE_AGENT_CONCURRENCY = 2;

export type CheckStatus = 'ok' | 'bad' | 'unchecked';
/** Where an agent's registry record was read: from the node in this browser, or by the server. */
export type ChainSource = 'browser' | 'server';

export interface AgentCheck {
  readonly key: CheckKey;
  /** The CLI's name of the check. */
  readonly name: string;
  readonly status: CheckStatus;
  readonly detail: string;
  /** Who read its inputs and who checked them. */
  readonly where: string;
}

export interface SignerView {
  readonly kid: string;
  readonly namespace: string;
  readonly keyType: string;
  /** The public key, lowercase hex. */
  readonly publicKey: string;
  /** Whether the server read the key's CIS-8 registration. */
  readonly bindingRead: boolean;
  /** CIS-8 `ownerOfKey` for the key (null: no registration), when read. */
  readonly registration: { readonly status: 'Active' | 'Revoked'; readonly owner: string } | null;
}

export interface McpEndpoint {
  readonly url: string;
  /** The MCP protocol version the card names, if any. */
  readonly version: string | null;
}

export interface AgentResult {
  readonly agent: ListedAgent;
  /** Where the registry record came from; null when neither this browser nor the server could read it. */
  readonly chainSource: ChainSource | null;
  /** Why this browser could not read the node for this agent (null when it could). */
  readonly nodeProblem: string | null;
  /** This browser read the registries' modules and one is not its pin: the registry check fails. */
  readonly registryChanged: boolean;
  /** The registry record (null: not read, or no agent has the id). */
  readonly view: AgentView | null;
  /** Always the six checks, in the CLI's order. */
  readonly checks: readonly AgentCheck[];
  readonly verdict: CheckStatus;
  /** SHA-256 of the card bytes the server fetched, computed here; null when there are none. */
  readonly cardSha256: string | null;
  readonly cardBytes: number | null;
  /** The card bytes hash to the on-chain metadata_hash. */
  readonly pinned: boolean;
  /** The card's signature verdict, when the card is the pinned one and CIS-8 was read. */
  readonly signature: CardSignatureVerdict['status'] | null;
  /** The key that signed the card: the valid signer, else the first signature that verifies. */
  readonly signer: SignerView | null;
  /** Card members outside the A2A schema: not signed, covered by the on-chain metadata_hash. */
  readonly unsignedMembers: readonly string[];
  /** The card's fields, from the pinned card only. */
  readonly a2aEndpoint: string | null;
  readonly mcpEndpoints: readonly McpEndpoint[];
  readonly handshakeBindings: readonly string[];
  /** The card lists `handshakeBindings` (otherwise the bindings above are the default, HTTP). */
  readonly bindingsStated: boolean;
  /** The hosted check-badge's verdict as the server read it. */
  readonly hostedBadge: { readonly url: string; readonly badgeValid: boolean; readonly cardSha256: string | null; readonly issues: readonly string[] } | null;
}

/** The server's answer, or why there is none. */
export type ServerReads = { readonly ok: true; readonly reads: AgentReads } | { readonly ok: false; readonly reason: string };

export interface AgentsReport {
  readonly agents: readonly AgentResult[];
  /** This browser's node read: the block every agent was read at, or why the node could not be read here. */
  readonly node: { readonly ok: true; readonly block: string } | { readonly ok: false; readonly reason: string };
  /** The server's reads: when it made them, or why there are none. */
  readonly server: { readonly ok: true; readonly readAt: string } | { readonly ok: false; readonly reason: string };
}

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e)).slice(0, 300);

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** The codec's `agentOf` answer as @opentab/registry's AgentView, which the CLI's checks take (they read neither external references nor metadata). */
export function registryViewOf(v: CodecAgentView): AgentView {
  return {
    tokenId: v.tokenId,
    ownerAccount: accountAddressToBase58(v.ownerAccount),
    agentUri: v.agentUri,
    metadataHash: v.metadataHash === null ? null : toHex(v.metadataHash),
    externalReference: null,
    agentWallet: v.agentWallet === null ? null : accountAddressToBase58(v.agentWallet),
    status: v.status,
    registeredAt: v.registeredAt,
    revokedAt: v.revokedAt,
    revocationReason: v.revocationReason,
    onChainMetadata: [],
  };
}

function serverViewOf(tokenId: bigint, v: ServerAgentView): AgentView {
  return {
    tokenId,
    ownerAccount: v.ownerAccount,
    agentUri: v.agentUri,
    metadataHash: v.metadataHash,
    externalReference: null,
    agentWallet: v.agentWallet,
    status: v.status,
    registeredAt: BigInt(v.registeredAt),
    revokedAt: v.revokedAt === null ? null : BigInt(v.revokedAt),
    revocationReason: v.revocationReason,
    onChainMetadata: [],
  };
}

/** The card's MCP endpoints: `services[]` entries named `MCP` (as OpenTab's cards and ERC-8004 registration files list them). */
export function mcpEndpoints(card: unknown): McpEndpoint[] {
  if (!isRecord(card) || !Array.isArray(card['services'])) return [];
  const out: McpEndpoint[] = [];
  for (const s of card['services'].slice(0, 64)) {
    if (!isRecord(s) || typeof s['name'] !== 'string' || s['name'].toLowerCase() !== 'mcp') continue;
    const raw = typeof s['endpoint'] === 'string' ? s['endpoint'] : s['url'];
    let url: URL;
    try {
      url = new URL(typeof raw === 'string' ? raw : '');
    } catch {
      continue;
    }
    if (url.protocol !== 'https:' || out.some((e) => e.url === url.href)) continue;
    out.push({ url: url.href, version: typeof s['version'] === 'string' ? s['version'].slice(0, 32) : null });
  }
  return out;
}

const UTF8 = new TextDecoder('utf-8', { fatal: true });

function parseCard(body: Uint8Array): unknown {
  try {
    return JSON.parse(UTF8.decode(body));
  } catch {
    return null;
  }
}

/** Runs `task` over `items`, `concurrency` at a time. */
async function pool<T>(items: readonly T[], concurrency: number, task: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) await task(items[next++] as T);
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, worker));
}

/** A registry read: the record, or why there is none (`changed`: the registries' module check read a module other than the pin). */
type NodeRead = { readonly ok: true; readonly view: AgentView | null } | { readonly ok: false; readonly reason: string; readonly changed: boolean };

/** Every agent's `agentOf` from the node, at its last finalized block (after the genesis check). */
async function readNode(node: RegistryNode, nodeUrl: string, tokens: readonly bigint[], concurrency: number): Promise<{ readonly status: AgentsReport['node']; readonly views: ReadonlyMap<bigint, NodeRead> }> {
  let block: string;
  try {
    if ((await node.genesis()) !== TESTNET_GENESIS_HEX) return { status: { ok: false, reason: `the node at ${nodeUrl} is not on Concordium testnet` }, views: new Map() };
    block = await node.lastFinalizedBlock();
  } catch (e) {
    return { status: { ok: false, reason: messageOf(e) }, views: new Map() };
  }
  const views = new Map<bigint, NodeRead>();
  await pool(tokens, concurrency, async (token) => {
    try {
      const v = await node.registryAgent(token, block);
      views.set(token, { ok: true, view: v === null ? null : registryViewOf(v) });
    } catch (e) {
      // A changed registry was read, not missed: its whole message (both module refs) is the finding.
      const changed = e instanceof RegistryChangedError;
      views.set(token, { ok: false, reason: changed ? e.message : messageOf(e), changed });
    }
  });
  return { status: { ok: true, block }, views };
}

const CHAIN_WHERE: Readonly<Record<ChainSource, string>> = {
  browser: 'read from the node in this browser',
  server: 'read by the server (this browser could not read the node)',
};

function whereOf(name: string, source: ChainSource | null): string {
  const chain = CHAIN_WHERE[source ?? 'browser'];
  switch (name) {
    case CHECK_CARD:
      return `card fetched by the server, hashed in this browser; metadata_hash ${chain}`;
    case CHECK_BADGE:
      return 'asked by the server with the CLI’s check-badge read; its verdict is taken on the server’s word';
    case CHECK_SIGNATURE:
      return 'signature verified in this browser; the key’s CIS-8 registration read by the server and checked here';
    default:
      return chain;
  }
}

interface AgentInput {
  readonly agent: ListedAgent;
  /**
   * The registry record and where it was read, or why there is none. `changed`: this browser read the
   * registries' modules and one is not its pin, so no registry record is trusted (and the server's is
   * not used in its place): the registry check fails.
   */
  readonly chain:
    | { readonly source: ChainSource; readonly view: AgentView | null }
    | { readonly source: null; readonly reason: string; readonly changed?: boolean };
  readonly nodeProblem: string | null;
  readonly server: ServerReads;
  readonly read: AgentRead | undefined;
}

/** Why the server's reads cannot be used for this agent, or null. */
function serverProblem(server: ServerReads, read: AgentRead | undefined): string | null {
  if (!server.ok) return `the server did not answer: ${server.reason}`;
  if (server.reads.error !== null) return `the server could not read: ${server.reads.error}`;
  return read === undefined ? 'the server did not read this agent' : null;
}

/** One agent: the CLI's checks over the reads, then what the page shows of it. */
async function checkAgent(input: AgentInput): Promise<AgentResult> {
  const { agent, chain, read } = input;
  const view = chain.source === null ? null : chain.view;
  const fromServer = serverProblem(input.server, read);
  /** Checks left unchecked, with why: what the server could not read. */
  const unchecked = new Map<string, string>();
  const leave = (check: string, why: string): string => {
    unchecked.set(check, why);
    return why;
  };
  // Set by the fetchCard port (a holder: a closure's assignment to a local is invisible to narrowing).
  const fetched: { body: Uint8Array | null } = { body: null };

  const registrationOf = (key: ExternalKeyId): SignerRegistration | null | undefined => {
    if (read?.signers?.ok !== true) return undefined;
    const keyId = toHex(encodeExternalKeyId(key));
    const hit = read.signers.keys.find((k) => k.keyId === keyId);
    if (hit === undefined) return undefined;
    return hit.registration === null ? null : { status: hit.registration.status, owner: hit.registration.owner, externalKey: fromHex(hit.registration.externalKey) };
  };

  const ports: AgentCheckPorts = {
    registry: {
      genesis: async () => TESTNET_GENESIS_HEX,
      agentOf: async () => view,
      ownerOfKey: async (key) => {
        const r = registrationOf(key);
        if (r !== undefined) return r;
        const why =
          fromServer ??
          (read?.signers === null || read?.signers === undefined
            ? 'the server did not read CIS-8 for this card'
            : read.signers.ok
              ? 'the server did not read CIS-8 for this key'
              : read.signers.error);
        throw new Error(leave(CHECK_SIGNATURE, why));
      },
    },
    fetchCard: async (url) => {
      if (!url.startsWith('https://')) return { ok: false, error: 'card URLs must be https' };
      if (fromServer !== null || read === undefined) return { ok: false, error: leave(CHECK_CARD, fromServer ?? 'the server did not read this agent') };
      if (!read.chain.ok) return { ok: false, error: leave(CHECK_CARD, `the server could not read the agent on chain, so it fetched no card: ${read.chain.error}`) };
      const seen = read.chain.view;
      // The server's read may be older than this page's (it caches for a few minutes): a re-pin since.
      if (seen === null || seen.agentUri !== url || seen.metadataHash !== view?.metadataHash) {
        return { ok: false, error: leave(CHECK_CARD, 'the server read an earlier pin of this agent; it reads the card again within a few minutes') };
      }
      if (read.card === null) return { ok: false, error: leave(CHECK_CARD, 'the server fetched no card') };
      // The server's deadline ended the fetch unanswered: nothing was read, so nothing fails.
      if (!read.card.ok && read.card.outOfTime === true) return { ok: false, error: leave(CHECK_CARD, `the server’s fetch ran out of time: ${read.card.error}`) };
      if (!read.card.ok) return { ok: false, error: `the server could not fetch it: ${read.card.error}` };
      const body = base64urlDecode(read.card.body);
      fetched.body = body;
      return { ok: true, body };
    },
    checkBadge: async () => {
      if (fromServer !== null || read === undefined) throw new Error(leave(CHECK_BADGE, fromServer ?? 'the server did not read this agent'));
      if (!read.hostedBadge.ok) throw new Error(leave(CHECK_BADGE, `the server got no verdict: ${read.hostedBadge.error}`));
      return { url: read.hostedBadge.url, badgeValid: read.hostedBadge.badgeValid, cardSha256: read.hostedBadge.cardSha256, issues: read.hostedBadge.issues };
    },
  };

  let report: Report | null = null;
  let failure: string | null = chain.source === null ? chain.reason : null;
  if (chain.source !== null) {
    try {
      report = await verifyAgent(ports, agent);
    } catch (e) {
      failure = messageOf(e);
    }
  }

  const byName = new Map((report?.checks ?? []).map((c) => [c.name, c]));
  const registryChanged = chain.source === null && chain.changed === true;
  const checks: AgentCheck[] = AGENT_CHECKS.map(([key, name]) => {
    const where = whereOf(name, chain.source);
    const c = byName.get(name);
    // What was read fails: the registry runs a module other than its pin. The checks that rest on
    // its record are then not checked.
    if (registryChanged && name === CHECK_REGISTERED) return { key, name, status: 'bad', detail: chain.reason, where: 'module refs read from the node in this browser' };
    if (registryChanged) return { key, name, status: 'unchecked', detail: 'not checked: the registry runs another module than its pin, so its records are not trusted', where };
    if (c === undefined) {
      const detail =
        failure !== null
          ? `not checked: ${failure}`
          : view === null
            ? 'not checked: the agent is not in the registry'
            : name === CHECK_SIGNATURE
              ? String(report?.facts['card signature'] ?? 'not checked')
              : 'not checked';
      return { key, name, status: 'unchecked', detail, where };
    }
    const why = unchecked.get(name);
    if (!c.ok && why !== undefined) return { key, name, status: 'unchecked', detail: `not checked: ${why}`, where };
    return { key, name, status: c.ok ? 'ok' : 'bad', detail: c.detail, where };
  });
  const verdict: CheckStatus = checks.some((c) => c.status === 'bad') ? 'bad' : checks.some((c) => c.status === 'unchecked') ? 'unchecked' : 'ok';

  // What the page shows of the card: only the pinned card's fields.
  const body = fetched.body;
  const cardSha256 = body === null ? null : toHex(sha256(body));
  const pinned = cardSha256 !== null && view?.metadataHash !== null && view?.metadataHash !== undefined && cardSha256 === view.metadataHash.toLowerCase();
  const card = pinned && body !== null ? parseCard(body) : null;
  let signature: CardSignatureVerdict | null = null;
  let signer: SignerView | null = null;
  let unsignedMembers: readonly string[] = [];
  if (card !== null && view !== null) {
    const scan = checkCardSignatures(card);
    if (scan.status === 'signed') unsignedMembers = scan.unsignedMembers;
    try {
      signature = await verifyCardSignature(card, {
        owner: view.ownerAccount,
        ownerOfKey: async (key) => {
          const r = registrationOf(key);
          if (r === undefined) throw new Error('not read');
          return r;
        },
      });
    } catch {
      signature = null;
    }
    const entry = signature?.status === 'valid' ? signature.signer : scan.status === 'signed' ? (scan.verified[0] ?? null) : null;
    if (entry !== null) {
      const r = registrationOf(entry.ref.keyId);
      signer = {
        kid: entry.kid,
        namespace: entry.ref.keyId.namespace,
        keyType: entry.ref.keyId.keyType,
        publicKey: toHex(entry.ref.keyId.publicKey),
        bindingRead: r !== undefined,
        registration: r === undefined || r === null ? null : { status: r.status, owner: typeof r.owner === 'string' ? r.owner : accountAddressToBase58(r.owner) },
      };
    }
  }
  return {
    agent,
    chainSource: chain.source,
    nodeProblem: input.nodeProblem,
    registryChanged,
    view,
    checks,
    verdict,
    cardSha256,
    cardBytes: body === null ? null : body.length,
    pinned,
    signature: signature?.status ?? null,
    signer,
    unsignedMembers,
    a2aEndpoint: card === null ? null : a2aEndpointUrl(card),
    mcpEndpoints: card === null ? [] : mcpEndpoints(card),
    handshakeBindings: card === null ? [] : declaredHandshakeBindings(card),
    bindingsStated: card !== null && statesHandshakeBindings(card),
    hostedBadge: read?.hostedBadge.ok === true ? { url: read.hostedBadge.url, badgeValid: read.hostedBadge.badgeValid, cardSha256: read.hostedBadge.cardSha256, issues: read.hostedBadge.issues } : null,
  };
}

export interface CheckAgentsInput {
  readonly node: RegistryNode;
  /** Named in what the page says about the node. */
  readonly nodeUrl: string;
  /** The server's reads, in flight. */
  readonly server: Promise<ServerReads>;
  /** Default: OpenTab's agents, as docs/deployments/testnet.json lists them. */
  readonly agents?: readonly ListedAgent[];
  readonly concurrency?: number;
}

/** OpenTab's agents, each checked as above. Never throws: what fails to load is "not checked". */
export async function checkOpenTabAgents(input: CheckAgentsInput): Promise<AgentsReport> {
  const agents = input.agents ?? listedAgents();
  const [node, server] = await Promise.all([
    readNode(input.node, input.nodeUrl, agents.map((a) => a.tokenId), input.concurrency ?? NODE_AGENT_CONCURRENCY),
    input.server,
  ]);
  const results = await Promise.all(
    agents.map((agent) => {
      const read = server.ok ? server.reads.agents.find((r) => r.tokenId === agent.tokenId.toString()) : undefined;
      const own = node.views.get(agent.tokenId);
      const nodeProblem = own?.ok === true ? null : own?.ok === false ? own.reason : node.status.ok ? 'not read' : node.status.reason;
      let chain: AgentInput['chain'];
      if (own?.ok === true) chain = { source: 'browser', view: own.view };
      // A changed registry fails here; the server's read of it is not taken instead.
      else if (own?.ok === false && own.changed) chain = { source: null, reason: own.reason, changed: true };
      else if (read?.chain.ok === true && serverProblem(server, read) === null) chain = { source: 'server', view: read.chain.view === null ? null : serverViewOf(agent.tokenId, read.chain.view) };
      else {
        const why = serverProblem(server, read) ?? (read !== undefined && !read.chain.ok ? read.chain.error : 'no answer');
        chain = { source: null, reason: `this browser could not read the node (${nodeProblem}), nor could the server (${why})` };
      }
      return checkAgent({ agent, chain, nodeProblem, server, read });
    }),
  );
  return {
    agents: results,
    node: node.status,
    server: server.ok ? { ok: true, readAt: server.reads.readAt } : { ok: false, reason: server.reason },
  };
}
