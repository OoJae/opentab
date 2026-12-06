/**
 * Registers OpenTab's own agents on testnet, wallet-first, per docs/provenance.md, through
 * @opentab/onboard: CIS-8004 register, setAgentWallet with the raw proof, the CIS-8 key binding,
 * the badge (content-addressed card + setAgentURI), then registerSeller for sellers or the openLine
 * consent URL for buyers.
 *
 *   pnpm exec tsx scripts/testnet/register-agents.ts --domain <domain>             dry run (default)
 *   pnpm exec tsx scripts/testnet/register-agents.ts --domain <domain> --execute   sends
 *     [--only scout,meter] [--agent-url meter=https://meter.<domain>] [--plan-dir D] [--cards-dir D]
 *     [--unsigned]
 *
 * Each agent lives on its Railway subdomain (infra/railway/topology.ts): `https://<role>.<domain>`
 * (scout, meter, notary, bureau; both Lapse agents on `lapse`), and the web app's consent page on
 * `https://app.<domain>`. The dry run needs no keys and no network: it prints each plan and the URL
 * its first card will be served at. `--execute` refuses `.example`/`.invalid` hosts: the cards' URLs
 * are pinned on chain, so they must be the real domain. Copy each agent's cards directory to
 * `infra/cards/<role>/` (Lapse-1 and Lapse-2 both into `infra/cards/lapse/`) and set its
 * CARD_SHA256 so the deployed agent serves the pinned bytes.
 *
 * Keys: <OPENTAB_KEYS_DIR or ~/opentab-keys>/<NAME>.export (owners and wallets) are loaded by path
 * inside this script and never printed. Session keys live in KEYD_KEY_DIR (default ~/.opentab/keyd);
 * the Bureau's attestor key, the keyd key named `bureau-attestor` (`bureau-attestor.key.json`, the
 * verifier's KEYD_ATTESTOR_KEY in infra/railway/topology.ts), must already be there and equal the
 * allow-listed attestor in docs/deployments/testnet.json; --execute checks it before sending anything.
 * Plans (no secrets) go to --plan-dir, built cards to --cards-dir/<agent>/<sha256>.json; serve each
 * agent's directory at <agent URL>/cards/.
 *
 * Every agent's badged card is signed by its session key (the Bureau's by its attestor key) through
 * keyd's typed `signCard` (spec §2.12). A plan saved before that has no `signCard`: --execute
 * rebuilds its card signed and pins it again with setAgentURI for the same token, but only once the
 * signed card is already served at its URL (render it with scripts/testnet/render-cards.ts, commit
 * it under infra/cards and deploy first), so a live agent's pinned card never points at a missing file.
 * Each card signature is audited in OPENTAB_CARD_AUDIT_LOG (default ~/.opentab/card-audit/audit.jsonl,
 * keyd's hash-chained format, `opentab-keyd audit-verify --log <file>` checks it), not in a daemon's log.
 *
 * `--unsigned` is the way back: the agents named build their card unsigned again, which for a card
 * that changed only by its signature is the card pinned before (still committed and served), and
 * --execute pins it with setAgentURI for the same token. Run it with --only for the agent whose
 * signed card the hosted check-badge refused; a later run without it signs and re-pins again.
 *
 * Importing this module runs nothing: scripts/deploy/domain-day.ts reads AGENTS and the default
 * directories from it.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { METER_PRICES } from '../../agents/meter/src/prices.js';
import { NOTARY_PRICES } from '../../agents/notary/src/prices.js';
import { BUREAU_SKILLS, cardSkills as bureauCardSkills } from '../../agents/bureau/src/skillCatalog.js';
import { cardSkills as lapseCardSkills, LAPSE_SKILLS } from '../../agents/lapse/src/skillCatalog.js';
import { type AgentSlug, agentBaseUrl, ATTESTOR_KEY_NAME, publicUrl } from '../../infra/railway/topology.js';
import { parseContractAddress } from '../../packages/codec/src/index.js';
import { createTestnetGrpcClient, HostedRegistry, RegistryReader } from '../../packages/registry/src/index.js';
import {
  type AgentSpecInput,
  type BuiltCard,
  buildAgentCard,
  checkFunding,
  createPlan,
  DirCardStore,
  explorerTx,
  FAUCET_HINT,
  FilePlanStore,
  GrpcOnboardChain,
  HostedRegistryMcp,
  KeydSessionKeys,
  KeyFileOwnerSigner,
  KeyFileWalletProver,
  localBadge,
  normalizeBaseUrl,
  Onboarder,
  type Plan,
  planBadgedCard,
  planBureau,
  planCardInput,
  planSummary,
  priceScheduleHash,
  SafeCardFetcher,
  type SellerPolicyJson,
} from '../../packages/onboard/src/index.js';

const CCD = 1_000_000n;
const DEPLOYMENT = JSON.parse(readFileSync(join(import.meta.dirname, '..', '..', 'docs', 'deployments', 'testnet.json'), 'utf8')) as {
  instance: { index: string; subindex: string };
  config: { attestors: string[] };
  agents?: { slug: string; tokenId: string }[];
};
export const BUREAU = parseContractAddress(`${DEPLOYMENT.instance.index},${DEPLOYMENT.instance.subindex}`);
/** The attestor allow-listed in the bureau (docs/deployments/testnet.json `config.attestors[0]`). */
export const ATTESTOR_PUBLIC_KEY: string | null = DEPLOYMENT.config.attestors[0] ?? null;

/** The token id docs/deployments/testnet.json `agents` records for an agent, or null before it is registered. */
export function registeredToken(slug: string): bigint | null {
  const t = DEPLOYMENT.agents?.find((a) => a.slug === slug)?.tokenId;
  return t === undefined ? null : BigInt(t);
}

/** Accounts from docs/provenance.md (addresses only). */
export const ACCOUNTS = {
  O1: '3dEYKfpWvasEeGJyfeRPvu28exxzWgn6jiXh98QaEYPZ6CDNBG',
  W_meter: '3Wpy6RiSnkqdFnQxwNQKGa4gxwP7Yy5QsYnnChYzYN3ggHirsE',
  W_notary: '3hC6uLjLrh2SZ95XrjykJWdxAKpnAnbEGka8vbAgPcwbuCZDo1',
  O2: '4s68H3GkZLJmAGUvjpc6oN7soAMqBTmkcxFcxPQDd5yNUXiS2X',
  W_scout: '4Mv2yhiDpfZYvUvmUU8VPtXtXFuc1hPA8ErcLew8t34LFWTPgj',
  O3: '3Fw584tp3KzMeNfpRwbzc9aMoURZfmCzghpXwgYb9fmptLMFbE',
  O3p: '4AEsdu1FdQ266L8M7YDjiniSg6ExizA3tFDCvViMKtkzJEhn3A',
  W_lapse1: '3zMY9CET3YZ2hRPsLKBCCybG84JzRAhJCBTQYMDNXWBD4Gq84E',
  W_lapse2: '3rPE6ZCtJV4TUaUYjwgYG2e27qnNBSdUDM2yaMqJNEMebCqZbD',
  W_lapse3: '4EZu1ALA9xScEXbtmbqgo6K3CBzgSED1jxpvv2pezqVxyXQrzi',
  O4: '397n9BYoUymavXEc3oVQVRAdUkcCt3MiLwfHkfBXap7XY8oo5x',
  W_bureau: '33UQzkVBXBuG59brmjv3uA2uJCMj4QnNn97t5FPSig7GjgALj5',
} as const;
export type AccountName = keyof typeof ACCOUNTS;

/**
 * The seller policy. Its `price_schedule_hash` is computed from the seller's exported price table,
 * the same table infra/railway/topology.ts gives that seller's tab-gate as `PRICES`.
 */
function sellerPolicy(maxTabCcd: bigint, prices: Readonly<Record<string, string>>, admitBadgeInvalid: boolean): SellerPolicyJson {
  return {
    maxTabLimit: (maxTabCcd * CCD).toString(),
    minBuyerTier: 0,
    minBuyerK: 0,
    // One minute lets the staged Lapse tab run its compressed two-minute cycle.
    minCycleMs: '60000',
    maxCycleMs: '86400000',
    // The bureau counts new tabs per seller and UTC day, not per buyer, so a low budget lets a few
    // owner accounts use it up for everyone (audit SEC-5). With tab-gate's 3 new tabs per owner a
    // day, 200 takes about 67 owner accounts to exhaust; each tab's credit stays bounded by its line.
    maxNewTabsPerDay: 200,
    priceScheduleHash: priceScheduleHash(prices),
    admitBadgeInvalid,
  };
}

export interface AgentDef {
  readonly slug: AgentSlug;
  readonly owner: AccountName;
  readonly wallet: AccountName;
  readonly spec: (agentUrl: string, webBaseUrl: string) => Omit<AgentSpecInput, 'owner' | 'agentWallet'>;
}

/** Our agents, in the order they are onboarded. */
export const AGENTS: readonly AgentDef[] = [
  {
    slug: 'scout',
    owner: 'O2',
    wallet: 'W_scout',
    spec: (url, web) => ({
      name: 'Scout',
      description: 'Due-diligence research agent. Reads Concordium Agent Registry data, pays sellers per call on OpenTab tabs and writes a Counterparty Readiness Report.',
      skills: [{ id: 'readiness-report', name: 'Counterparty Readiness Report', description: 'Checks badges, agent wallets, CIS-8 bindings and card conformance of testnet agents.', tags: ['due-diligence', 'registry'] }],
      role: 'buyer',
      publicBaseUrl: url,
      webBaseUrl: web,
      sessionKey: { name: 'scout', role: 'buyer' },
    }),
  },
  {
    slug: 'meter',
    owner: 'O1',
    wallet: 'W_meter',
    spec: (url, web) => ({
      name: 'Meter',
      description: 'Decoded Concordium Agent Registry data per call on OpenTab tabs: CIS-8004 histories, agentWallet history, CIS-8 key lookups and badge results.',
      skills: [
        { id: 'agent-history', name: 'Agent history', description: 'Decoded CIS-8004 and CIS-2 events of an agent.', tags: ['registry', 'data'] },
        { id: 'ask', name: 'Ask', description: 'A question about registry data, answered from a validated query over the index.', tags: ['registry', 'query'] },
      ],
      role: 'seller',
      publicBaseUrl: url,
      webBaseUrl: web,
      sessionKey: { name: 'meter', role: 'seller' },
      seller: { policy: sellerPolicy(500n, METER_PRICES, false) },
      // MCP: tab-gate's POST /mcp behind Meter's edge (spec §4.1); the MCP SDK's latest protocol version.
      services: [
        { name: 'api', endpoint: `${url}/v1` },
        { name: 'MCP', endpoint: `${url}/mcp`, version: '2025-11-25' },
      ],
      // Meter relays the A2A binding to its tab-gate (spec §5.1; HANDSHAKE_A2A_URL on the gate).
      handshakeBindings: ['http', 'a2a'],
    }),
  },
  {
    slug: 'notary',
    owner: 'O1',
    wallet: 'W_notary',
    spec: (url, web) => ({
      name: 'Notary',
      description: 'Badge clinic: lints Agent Cards for the Concordium badge and A2A v1.0, and prepares repairs for the owner to review and sign.',
      skills: [
        { id: 'lint', name: 'Card lint', description: 'Pass/fail and detailed checks of an Agent Card and its badge.', tags: ['badge', 'a2a'] },
        { id: 'repair', name: 'Card repair', description: 'A repaired card and the setAgentURI payload for the owner to sign.', tags: ['badge', 'repair'] },
      ],
      role: 'seller',
      publicBaseUrl: url,
      webBaseUrl: web,
      sessionKey: { name: 'notary', role: 'seller' },
      seller: { policy: sellerPolicy(200n, NOTARY_PRICES, true) },
      services: [{ name: 'api', endpoint: `${url}/v1` }],
      handshakeBindings: ['http', 'a2a'],
    }),
  },
  {
    slug: 'bureau',
    owner: 'O4',
    wallet: 'W_bureau',
    spec: (url, web) => ({
      name: 'Bureau',
      description: "OpenTab operator agent: explains payment standing from public facts, takes requests for human review and builds DRP-1 complaint packs. Its key is the attestor key with which OpenTab's verifier signs eligibility attestations for credit lines.",
      // The skills the Bureau serves: agent-kit refuses to serve a skill its pinned card does not declare.
      skills: bureauCardSkills(BUREAU_SKILLS),
      role: 'operator',
      publicBaseUrl: url,
      webBaseUrl: web,
      // The allow-listed attestor key: keyd's `bureau-attestor`, the one the verifier loads on Railway.
      sessionKey: { name: ATTESTOR_KEY_NAME, role: 'attestor', mustExist: true, expectedPublicKey: ATTESTOR_PUBLIC_KEY },
    }),
  },
  {
    slug: 'lapse-1',
    owner: 'O3',
    wallet: 'W_lapse1',
    spec: (url, web) => ({
      name: 'Lapse-1 (STAGED)',
      description: 'STAGED demo agent: a labelled defaulter that stops paying its tab, to show a default on OpenTab. Not a customer.',
      skills: lapseCardSkills(LAPSE_SKILLS),
      role: 'buyer',
      publicBaseUrl: url,
      webBaseUrl: web,
      staged: true,
      sessionKey: { name: 'lapse1', role: 'buyer' },
    }),
  },
  {
    slug: 'lapse-2',
    owner: 'O3p',
    wallet: 'W_lapse2',
    spec: (url, web) => ({
      name: 'Lapse-2 (STAGED)',
      description: "STAGED demo agent on a second account of Lapse-1's owner. Under T0, standing is kept per owner account, so Lapse-1's default does not follow to this account: it shows that limit. Not a customer.",
      skills: lapseCardSkills(LAPSE_SKILLS),
      role: 'buyer',
      publicBaseUrl: url,
      webBaseUrl: web,
      staged: true,
      sessionKey: { name: 'lapse2', role: 'buyer' },
    }),
  },
  {
    slug: 'lapse-3',
    owner: 'O3',
    wallet: 'W_lapse3',
    spec: (url, web) => ({
      name: 'Lapse-3 (STAGED)',
      description: "STAGED demo agent: the defaulted Lapse-1's owner's second agent, to show that a default follows the owner account to its other agents. Not a customer.",
      skills: lapseCardSkills(LAPSE_SKILLS),
      role: 'buyer',
      publicBaseUrl: url,
      webBaseUrl: web,
      staged: true,
      sessionKey: { name: 'lapse3', role: 'buyer' },
    }),
  },
];

/** Where plans are kept unless --plan-dir says otherwise. */
export const defaultPlanDir = (): string => join(homedir(), '.opentab', 'onboard', 'plans');
/** Where built cards are written unless --cards-dir says otherwise (`<dir>/<slug>/<sha256>.json`). */
export const defaultCardsDir = (): string => join(homedir(), '.opentab', 'onboard', 'cards');
/** The keyd key directory unless KEYD_KEY_DIR says otherwise. */
export const defaultKeydDir = (): string => process.env.KEYD_KEY_DIR ?? join(homedir(), '.opentab', 'keyd');
/**
 * Where keyd's audit entries for card signatures go unless OPENTAB_CARD_AUDIT_LOG says otherwise: a
 * log of its own (its directory is kept at 0700), so the re-pin's signatures leave a durable record
 * beside the committed cards and the on-chain URIUpdated events.
 */
export const defaultCardAuditLog = (): string => process.env.OPENTAB_CARD_AUDIT_LOG ?? join(homedir(), '.opentab', 'card-audit', 'audit.jsonl');

/** The web app (consent page) on `domain`, as the deployment serves it. */
export const webBaseUrl = (domain: string): string => normalizeBaseUrl(publicUrl('app').replace('${{shared.PUBLIC_DOMAIN}}', domain));

/**
 * A fresh plan for agent `a` on `domain` (its subdomain unless `overrides` names another URL). Every
 * agent's badged card is signed by its session key (spec §2.12), unless `signCard` is false
 * (`--unsigned`, the way back from a signed card).
 */
export function agentPlan(a: AgentDef, domain: string, overrides: ReadonlyMap<string, string> = new Map(), signCard = true): Plan {
  const url = overrides.get(a.slug) ?? agentBaseUrl(a.slug, domain);
  return createPlan({ ...a.spec(url, webBaseUrl(domain)), owner: ACCOUNTS[a.owner], agentWallet: ACCOUNTS[a.wallet], signCard }, { bureau: BUREAU });
}

/**
 * The signed card a registered agent's plan pins, built exactly as the onboarder's badge step builds
 * it (the local badge block, keyd's deterministic signature): `plan` must carry its token id and
 * bound session key. Reads the session key file through keyd; sends nothing.
 */
export async function expectedBadgedCard(plan: Plan, keys: KeydSessionKeys): Promise<BuiltCard> {
  if (plan.tokenId === null || plan.sessionKey === null) throw new Error('the plan has no token id or no bound session key yet');
  const badge = localBadge({ tokenId: BigInt(plan.tokenId), owner: plan.spec.owner, agentWallet: plan.spec.agentWallet });
  return planBadgedCard(plan, badge, keys);
}

/**
 * Before anything is sent: the Bureau's attestor key must be in keyd's directory under its keyd
 * name and be the allow-listed key, so its register and setAgentWallet are not sent for an agent
 * whose sessionKey step cannot finish. Reads the public key only; the secret is wiped at once.
 */
async function checkAttestorKey(keydDir: string): Promise<string | null> {
  try {
    const info = await new KeydSessionKeys(keydDir).ensure(ATTESTOR_KEY_NAME, 'attestor', { mustExist: true });
    const hex = Buffer.from(info.publicKey).toString('hex');
    return hex === ATTESTOR_PUBLIC_KEY ? null : `keyd key ${ATTESTOR_KEY_NAME} is ${hex.slice(0, 8)}…, not the allow-listed attestor ${(ATTESTOR_PUBLIC_KEY ?? '').slice(0, 8)}…`;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

/**
 * The parts of a spec that go into the agent's card (`signCard`: whether it is signed, spec §2.12;
 * `handshakeBindings`: the handshake bindings a seller states, spec §5.1).
 */
const CARD_FIELDS = ['name', 'description', 'skills', 'services', 'signCard', 'handshakeBindings'] as const;

/**
 * A saved plan whose card no longer matches the agent's definition (for example a skill renamed in
 * the agent's code): the plan takes the new card fields, forgets its badged card and runs its badge
 * step again, which builds the new card and pins it with setAgentURI for the same token. The
 * registration, agent wallet and session key steps are kept. Refused while a badge transaction is
 * in flight, so that nothing is sent twice.
 */
/**
 * A stored seller plan whose seller policy differs from the one this script builds now (for example
 * after a price change, which changes `price_schedule_hash`) takes the new policy and runs `role`
 * again: onboarding compares the on-chain policy hash and re-sends `registerSeller`, which replaces
 * the seller record. Refuses while a `registerSeller` is in flight.
 */
export function refreshSellerPolicy(
  stored: Plan,
  fresh: Plan,
  now: Date = new Date(),
): { readonly ok: true; readonly plan: Plan; readonly changed: boolean } | { readonly ok: false; readonly reason: string } {
  if (stored.spec.role !== 'seller' || fresh.spec.seller === null) return { ok: true, plan: stored, changed: false };
  if (JSON.stringify(stored.spec.seller) === JSON.stringify(fresh.spec.seller)) return { ok: true, plan: stored, changed: false };
  const role = stored.steps.role;
  if (role.status === 'submitted' || role.status === 'awaiting_signature' || role.pending !== null) {
    return { ok: false, reason: 'its seller policy changed while a registerSeller transaction is in flight; run again once it has finalized' };
  }
  const at = now.toISOString();
  return {
    ok: true,
    changed: true,
    plan: {
      ...stored,
      updatedAt: at,
      spec: { ...stored.spec, seller: fresh.spec.seller },
      steps: {
        ...stored.steps,
        role: {
          status: 'pending',
          attempts: 0,
          txHash: null,
          explorer: null,
          blockHash: null,
          pending: null,
          unsigned: null,
          error: null,
          data: {},
          notes: [`seller policy changed at ${at}: registerSeller runs again`],
          updatedAt: at,
        },
      },
    },
  };
}

/**
 * A spec's value for a card field; a plan saved before card signing has no `signCard`, which means
 * unsigned, and one saved before the A2A binding has no `handshakeBindings`, which means not stated.
 */
const cardField = (spec: Plan['spec'], f: (typeof CARD_FIELDS)[number]): string | undefined =>
  JSON.stringify(f === 'signCard' ? (spec.signCard ?? false) : f === 'handshakeBindings' ? (spec.handshakeBindings ?? null) : spec[f]);

export function refreshCard(
  stored: Plan,
  fresh: Plan,
  now: Date = new Date(),
): { readonly ok: true; readonly plan: Plan; readonly changed: readonly string[] } | { readonly ok: false; readonly reason: string } {
  const changed = CARD_FIELDS.filter((f) => cardField(stored.spec, f) !== cardField(fresh.spec, f));
  if (changed.length === 0) return { ok: true, plan: stored, changed };
  const badge = stored.steps.badge;
  if (badge.status === 'submitted' || badge.status === 'awaiting_signature' || badge.pending !== null) {
    return { ok: false, reason: `its card changed (${changed.join(', ')}) while a badge transaction is in flight; run again once it has finalized` };
  }
  const at = now.toISOString();
  // Bindings not stated in the fresh spec are not stated in the refreshed plan either.
  const kept: Plan['spec'] = { ...stored.spec };
  delete kept.handshakeBindings;
  const spec = {
    ...kept,
    name: fresh.spec.name,
    description: fresh.spec.description,
    skills: fresh.spec.skills,
    services: fresh.spec.services,
    ...(fresh.spec.signCard === undefined ? {} : { signCard: fresh.spec.signCard }),
    ...(fresh.spec.handshakeBindings === undefined ? {} : { handshakeBindings: fresh.spec.handshakeBindings }),
  };
  return {
    ok: true,
    changed,
    plan: {
      ...stored,
      updatedAt: at,
      spec,
      cards: { initial: stored.cards.initial, badged: null },
      steps: {
        ...stored.steps,
        badge: {
          status: badge.status === 'skipped' ? 'skipped' : 'pending',
          attempts: 0,
          txHash: null,
          explorer: null,
          blockHash: null,
          pending: null,
          unsigned: null,
          error: null,
          // A live agent's pin is being replaced: the mark survives a run that saves this plan and
          // then stops, so the next run still checks the new card is served before pinning it.
          data: { [REPIN]: hasPin(stored) || isRepin(stored) ? 'true' : 'false' },
          notes: [`card rebuilt at ${at}: ${changed.join(', ')} changed`],
          updatedAt: at,
        },
      },
    },
  };
}

/** Whether the plan's badge step already pinned a card on chain (setAgentURI sent and finalized). */
export const hasPin = (plan: Plan): boolean => plan.steps.badge.status === 'done' || plan.steps.badge.status === 'pending_hosting';

/** The badge step's mark (in its public `data`) that it replaces the pin of an agent already badged. */
const REPIN = 'repin';
/**
 * Whether the badge step re-pins an agent that already had a pin. A plan an earlier version rebuilt
 * carries no mark, only refreshCard's note; every agent was badged before any card was rebuilt, so
 * there the note means the same.
 */
const isRepin = (plan: Plan): boolean => {
  const { data, notes } = plan.steps.badge;
  return data[REPIN] === 'true' || (data[REPIN] === undefined && notes.some((n) => n.startsWith('card rebuilt at ')));
};

/**
 * Whether the next badge step will pin a new card for an agent that is already pinned on chain
 * (setAgentURI not yet sent: the step is pending, or failed before sending). Then the new card must
 * be served first, on every run until the pin is sent: not only on the run that rebuilt the card,
 * since that run may have saved the plan and stopped (an unfunded owner, a missing key file)
 * before sending anything.
 */
export const repinPending = (plan: Plan): boolean => {
  const badge = plan.steps.badge;
  // A setAgentURI already in flight is resumed, not gated: the pin changes whatever this run does.
  return (badge.status === 'pending' || badge.status === 'failed') && badge.pending === null && isRepin(plan);
};

/** Null when the card `plan` will pin (signed unless --unsigned) is served at its URL; otherwise why not. */
async function servedProblem(plan: Plan, keys: KeydSessionKeys, fetcher: SafeCardFetcher): Promise<string | null> {
  const card = await expectedBadgedCard(plan, keys);
  const got = await fetcher.fetch(card.url);
  if (!got.ok) return `the new card ${card.url} is not served (${got.error})`;
  const sha = createHash('sha256').update(got.body).digest('hex');
  return sha === card.sha256 ? null : `${card.url} serves bytes hashing to ${sha}, not the new card`;
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      domain: { type: 'string' },
      execute: { type: 'boolean', default: false },
      only: { type: 'string' },
      'agent-url': { type: 'string', multiple: true },
      'plan-dir': { type: 'string' },
      'cards-dir': { type: 'string' },
      unsigned: { type: 'boolean', default: false },
    },
    strict: true,
  });
  const domainArg = values.domain;
  if (domainArg === undefined || !/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(domainArg)) {
    console.error('usage: register-agents.ts --domain <domain> [--execute] [--only a,b] [--agent-url slug=url] [--unsigned]');
    return 2;
  }
  const domain: string = domainArg;
  const overrides = new Map((values['agent-url'] ?? []).map((kv) => {
    const at = kv.indexOf('=');
    return [kv.slice(0, at), normalizeBaseUrl(kv.slice(at + 1))] as const;
  }));
  const only = values.only === undefined ? null : new Set(values.only.split(','));
  const selected = AGENTS.filter((a) => only === null || only.has(a.slug));
  if (only !== null && selected.length !== only.size) {
    console.error(`unknown agent in --only; known: ${AGENTS.map((a) => a.slug).join(', ')}`);
    return 2;
  }
  const keysDir = process.env.OPENTAB_KEYS_DIR ?? join(homedir(), 'opentab-keys');
  const planDir = values['plan-dir'] ?? defaultPlanDir();
  const cardsDir = values['cards-dir'] ?? defaultCardsDir();
  const keydDir = defaultKeydDir();

  if (values.execute) {
    for (const a of selected) {
      const host = new URL(overrides.get(a.slug) ?? agentBaseUrl(a.slug, domain)).hostname;
      if (/\.(example|invalid|test|localhost)$/.test(host) || host === 'localhost') {
        console.error(`refusing --execute: ${host} is not a real domain, and card URLs are pinned on chain`);
        return 2;
      }
    }
  }

  const planFor = (a: AgentDef): Plan => agentPlan(a, domain, overrides, !values.unsigned);

  if (!values.execute) {
    for (const a of selected) {
      const plan = planFor(a);
      const card = buildAgentCard(planCardInput(plan));
      console.log(`${planSummary(plan).join('\n')}\n  owner key ${a.owner}.export, wallet key ${a.wallet}.export`);
      const signing = plan.spec.signCard === true ? `is signed by session key ${plan.spec.sessionKey.name} (spec §2.12)` : 'is unsigned (--unsigned)';
      console.log(`  first card ${card.url} (${card.bytes.length} bytes); the badged card ${signing}\n`);
    }
    console.log('dry run: nothing loaded or sent. Re-run with --execute once the domain serves the cards.');
    return 0;
  }

  if (selected.some((a) => a.slug === 'bureau')) {
    const problem = await checkAttestorKey(keydDir);
    if (problem !== null) {
      console.error(`refusing --execute: the Bureau's attestor key: ${problem} (${join(keydDir, `${ATTESTOR_KEY_NAME}.key.json`)})`);
      return 2;
    }
  }

  const grpc = createTestnetGrpcClient({ timeoutMs: 30_000 });
  const reader = new RegistryReader(grpc);
  const chain = new GrpcOnboardChain(grpc, reader);
  const hosted = new HostedRegistry();
  const keys = new KeydSessionKeys(keydDir, { bureau: BUREAU, auditLog: defaultCardAuditLog() });
  const cardFetcher = new SafeCardFetcher();
  let failures = 0;
  // One agent at a time: Meter and Notary share the owner O1, so their transactions share its nonce.
  for (const a of selected) {
    const store = new FilePlanStore(join(planDir, `${a.slug}.plan.json`));
    const fresh = planFor(a);
    const stored = await store.load();
    // A plan saved before a change to the agent's session key would bind the old key name.
    if (stored !== null && stored.spec.sessionKey.name !== fresh.spec.sessionKey.name) {
      console.error(`${a.slug}: the saved plan ${store.file} names session key ${stored.spec.sessionKey.name}, expected ${fresh.spec.sessionKey.name}; check the chain and move the plan aside`);
      failures++;
      continue;
    }
    // A registered agent without its saved plan would be registered again as a new token.
    const recorded = registeredToken(a.slug);
    if (stored === null && recorded !== null) {
      console.error(`${a.slug}: agent ${recorded} is registered (docs/deployments/testnet.json) but ${store.file} is missing; running on would register a new agent. Restore the plan first.`);
      failures++;
      continue;
    }
    let plan = stored ?? fresh;
    if (stored !== null) {
      const refreshed = refreshCard(stored, fresh);
      if (!refreshed.ok) {
        console.error(`${a.slug}: ${refreshed.reason}`);
        failures++;
        continue;
      }
      if (refreshed.changed.length > 0) {
        console.log(`[${a.slug}:card] the card's ${refreshed.changed.join(', ')} changed since the plan was saved: it is rebuilt and pinned again (setAgentURI) for the same token`);
      }
      // A live agent's new card must be served before it is pinned: until then its pin would point
      // at a missing file, and buyers' handshakes would find no card. The agent has a pin once its
      // badge step sent setAgentURI (done, or waiting on hosting, also after --unsigned); the check
      // runs on every run until the new pin is sent, including a rerun after a run that saved the
      // rebuilt plan and then stopped.
      if (repinPending(refreshed.plan)) {
        const problem = await servedProblem(refreshed.plan, keys, cardFetcher).catch((e: unknown) => `its new card could not be built (${e instanceof Error ? e.message : String(e)})`);
        if (problem !== null) {
          const serve = values.unsigned
            ? 'an unsigned card is served only if it is committed under infra/cards (the one pinned before signing is); use a manual setAgentURI to an older served card otherwise'
            : 'render it (scripts/testnet/render-cards.ts), commit infra/cards and deploy, then run again';
          console.error(`${a.slug}: ${problem}; ${serve}`);
          failures++;
          continue;
        }
      }
      plan = refreshed.plan;
      const policy = refreshSellerPolicy(plan, fresh);
      if (!policy.ok) {
        console.error(`${a.slug}: ${policy.reason}`);
        failures++;
        continue;
      }
      if (policy.changed) console.log(`[${a.slug}:role] the seller policy changed since the plan was saved: registerSeller runs again (it replaces the record)`);
      plan = policy.plan;
    }
    await store.save(plan);
    const funding = await checkFunding(chain, plan);
    if (!funding.ok) {
      console.error(`${a.slug}: owner ${funding.address} holds ${funding.balance} microCCD, needs ${funding.required}. ${FAUCET_HINT}`);
      failures++;
      continue;
    }
    const signer = await KeyFileOwnerSigner.fromFile(join(keysDir, `${a.owner}.export`));
    const walletProver = await KeyFileWalletProver.fromFile(join(keysDir, `${a.wallet}.export`));
    try {
      const onboarder = new Onboarder({
        chain,
        mcp: new HostedRegistryMcp(hosted),
        signer,
        walletProver,
        keys,
        cards: new DirCardStore(join(cardsDir, a.slug)),
        fetchCard: cardFetcher,
        store,
        log: (e) => console.log(`[${a.slug}:${e.step}] ${e.message}${e.txHash === undefined ? '' : ` ${explorerTx(e.txHash)}`}`),
      });
      const r = await onboarder.run(plan);
      console.log(`${planSummary(r.plan).join('\n')}\n  state: ${r.state}\n`);
      if (r.state === 'failed') failures++;
      if (r.state === 'pending_hosting') console.log(`  serve ${join(cardsDir, a.slug)}/*.json at ${r.plan.spec.publicBaseUrl}/cards/ and run again`);
    } finally {
      signer.destroy();
      walletProver.destroy();
    }
  }
  await hosted.close();
  return failures === 0 ? 0 : 1;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  process.exit(await main());
}
