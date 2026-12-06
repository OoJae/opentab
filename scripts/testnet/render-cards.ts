/**
 * Renders the signed A2A cards of OpenTab's agents (spec §2.12) into infra/cards/<role>/ and prints
 * the setAgentURI re-pin plan. Sends nothing.
 *
 *   pnpm exec tsx scripts/testnet/render-cards.ts --domain <domain>
 *     [--only scout,meter] [--out infra/cards] [--offline]
 *
 * For each agent of register-agents.ts it builds the card register-agents pins (its plan, the local
 * badge block for the token id in docs/deployments/testnet.json) and has keyd sign it with the
 * agent's session key from the same key directory register-agents uses (KEYD_KEY_DIR, default
 * ~/.opentab/keyd; the Bureau's attestor key `bureau-attestor` must be the allow-listed one). Keys
 * are read by path and never printed; none is generated. Ed25519 is deterministic, so the bytes are
 * exactly those `register-agents.ts --execute` pins later. Each signature is audited in
 * OPENTAB_CARD_AUDIT_LOG (default ~/.opentab/card-audit/audit.jsonl), as register-agents does.
 *
 * Unless --offline it also reads the chain (no transactions): the agent's owner and current pin, the
 * signing key's CIS-8 binding (the signature must verify as `verify agents` will check it), a local
 * badge recomputation over the new card, and whether the new card is already served.
 *
 * To add a card field: change the agent's definition (register-agents.ts) or the card builder
 * (@opentab/onboard), run this again, commit the new files, deploy, then re-pin. Only the signed
 * cards are written; infra/test/renderCards.test.ts checks each agent's definition against the
 * committed signed card without its signature.
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { type AgentSlug, agentRole, type PublicRole } from '../../infra/railway/topology.js';
import { encodeExternalKeyId, toHex } from '../../packages/codec/src/index.js';
import {
  type BuiltCard,
  buildAgentCard,
  KeydSessionKeys,
  localBadge,
  type Plan,
  planCardInput,
  SafeCardFetcher,
} from '../../packages/onboard/src/index.js';
import {
  type AgentView,
  checkCardSignatures,
  createTestnetGrpcClient,
  evaluateBadge,
  externalKeyId,
  fromCis8Registration,
  RegistryReader,
  verifyCardSignature,
} from '../../packages/registry/src/index.js';
import { ACCOUNTS, type AccountName, AGENTS, agentPlan, BUREAU, defaultCardAuditLog, defaultKeydDir, expectedBadgedCard, registeredToken } from './register-agents.js';

const ROOT = resolve(import.meta.dirname, '..', '..');

/** One agent's rendered card. */
export interface RenderedCard {
  readonly slug: AgentSlug;
  /** Its public role: the subdomain, and the `infra/cards/<role>/` directory. */
  readonly role: PublicRole;
  readonly tokenId: bigint;
  readonly ownerName: AccountName;
  readonly owner: string;
  /** The same card without its signature (what the agent pinned before, unless a field changed). */
  readonly unsigned: BuiltCard;
  readonly signed: BuiltCard;
  readonly kid: string;
}

/** What the chain says about one rendered card (absent with --offline). */
export interface LiveFacts {
  /** The current pin: agent_uri and metadata_hash. */
  readonly pinnedUri: string | null;
  readonly pinnedSha: string | null;
  /** Problems that block the re-pin (owner changed, revoked, the signature does not verify, the badge would fail). */
  readonly blockers: readonly string[];
  /** `served`, or why not. */
  readonly served: string;
}

const short = (hex: string): string => `${hex.slice(0, 8)}…`;

/**
 * The plan's lines for one agent, and the Railway variable its service needs after the re-pin. Pure:
 * `live` null means offline.
 */
export function planLines(r: RenderedCard, live: LiveFacts | null, file: string, written: boolean): string[] {
  const lines = [`${r.slug} (token ${r.tokenId}, owner ${r.ownerName} ${r.owner})`];
  if (live !== null) {
    const same = live.pinnedSha === r.unsigned.sha256 ? 'the same content, unsigned' : live.pinnedSha === r.signed.sha256 ? 'already this signed card' : 'other content (a field changed since)';
    lines.push(`  pinned  ${live.pinnedUri ?? 'none'} (sha256 ${live.pinnedSha === null ? 'none' : short(live.pinnedSha)}: ${same})`);
  }
  lines.push(`  signed  ${r.signed.url} (${r.signed.bytes.length} bytes)`);
  lines.push(`  sha256  ${r.signed.sha256}`);
  lines.push(`  kid     ${r.kid}`);
  lines.push(`  file    ${file} (${written ? 'written' : 'unchanged'})`);
  if (live !== null) {
    lines.push(`  served  ${live.served}`);
    for (const b of live.blockers) lines.push(`  BLOCKER ${b}`);
  }
  lines.push(`  re-pin  setAgentURI(token ${r.tokenId}, ${r.signed.url}, ${r.signed.sha256}) from ${r.ownerName}`);
  return lines;
}

/** `CARD_SHA256` per Railway service once the re-pin is done (topology.ts: Lapse-2 has no service of its own). */
export function cardShaVariables(rendered: readonly RenderedCard[]): string[] {
  const service: Partial<Record<AgentSlug, string>> = { scout: 'scout', meter: 'meter', notary: 'notary', bureau: 'bureau', 'lapse-1': 'lapse', 'lapse-3': 'lapse-3' };
  return rendered.flatMap((r) => {
    const s = service[r.slug];
    return s === undefined ? [] : [`${s}: CARD_SHA256=${r.signed.sha256}`];
  });
}

/**
 * The agents whose re-pin is still to send: those whose pinned card is not the signed card rendered
 * now. Without the chain's view (`--offline`, or a card whose pin could not be read) an agent counts
 * as changed, so nothing is left out; an agent already pinned to its signed card is left out, so the
 * re-pin does not load its owner's and wallet's keys or re-send its seller registration.
 */
export function changedAgents(rendered: readonly { readonly r: RenderedCard; readonly live: LiveFacts | null }[]): AgentSlug[] {
  return rendered.filter(({ r, live }) => live === null || live.pinnedSha !== r.signed.sha256).map(({ r }) => r.slug);
}

/** The register-agents command of the re-pin: always with `--only`, naming the changed agents. */
export function repinCommand(domain: string, changed: readonly AgentSlug[]): string | null {
  if (changed.length === 0) return null;
  return `pnpm exec tsx scripts/testnet/register-agents.ts --domain ${domain} --execute --only ${changed.join(',')}`;
}

/** Writes the signed card to `<out>/<role>/<sha256>.json` unless it is there already; refuses other bytes under that name. */
export async function writeCard(out: string, r: RenderedCard): Promise<{ readonly file: string; readonly written: boolean }> {
  const dir = join(out, r.role);
  const file = join(dir, `${r.signed.sha256}.json`);
  const existing = await readFile(file).catch(() => null);
  if (existing !== null) {
    if (Buffer.compare(existing, r.signed.bytes) !== 0) throw new Error(`${file} exists with other bytes`);
    return { file, written: false };
  }
  await mkdir(dir, { recursive: true });
  await writeFile(file, r.signed.bytes, { flag: 'wx', mode: 0o644 });
  return { file, written: true };
}

function agentDef(slug: AgentSlug) {
  const a = AGENTS.find((x) => x.slug === slug);
  if (a === undefined) throw new Error(`unknown agent ${slug}`);
  const tokenId = registeredToken(slug);
  if (tokenId === null) throw new Error(`${slug} has no token id in docs/deployments/testnet.json agents`);
  return { a, tokenId };
}

/** The agent's card without a signature: what it pinned before, unless a field changed since. Pure. */
export function unsignedAgentCard(slug: AgentSlug, domain: string): BuiltCard {
  const { a, tokenId } = agentDef(slug);
  const plan = agentPlan(a, domain);
  return buildAgentCard({ ...planCardInput(plan), badge: localBadge({ tokenId, owner: plan.spec.owner, agentWallet: plan.spec.agentWallet }) });
}

/** The agent's signed card, signed through keyd by its session key in `keys`' directory. Sends nothing. */
export async function renderAgentCard(slug: AgentSlug, domain: string, keys: KeydSessionKeys): Promise<RenderedCard> {
  const { a, tokenId } = agentDef(slug);
  const fresh = agentPlan(a, domain);
  const sk = fresh.spec.sessionKey;
  // mustExist: rendering never generates a key; the agent's bound key must be there.
  const key = await keys.ensure(sk.name, sk.role, { mustExist: true });
  if (sk.expectedPublicKey !== null && toHex(key.publicKey) !== sk.expectedPublicKey) {
    throw new Error(`keyd key ${sk.name} is ${short(toHex(key.publicKey))}, not the expected ${short(sk.expectedPublicKey)}`);
  }
  const plan: Plan = { ...fresh, tokenId: tokenId.toString(), sessionKey: { publicKey: toHex(key.publicKey), keyIdHex: toHex(encodeExternalKeyId(key.keyId)) } };
  const signed = await expectedBadgedCard(plan, keys);
  const scan = checkCardSignatures(signed.card);
  const kid = scan.status === 'signed' ? scan.verified[0]?.kid : undefined;
  if (kid === undefined) throw new Error(`${slug}: the rendered card's signature does not verify`);
  return { slug, role: agentRole(slug), tokenId, ownerName: a.owner, owner: ACCOUNTS[a.owner], unsigned: unsignedAgentCard(slug, domain), signed, kid };
}

/** The chain's view of one rendered card. Reads only. */
async function liveFacts(r: RenderedCard, reader: RegistryReader, fetcher: SafeCardFetcher): Promise<LiveFacts> {
  const blockers: string[] = [];
  const view: AgentView | null = await reader.agentOf(r.tokenId);
  if (view === null) return { pinnedUri: null, pinnedSha: null, blockers: [`agentOf(${r.tokenId}) answers None`], served: 'unchecked' };
  if (view.status !== 'Active') blockers.push(`agent ${r.tokenId} is ${view.status}`);
  if (view.ownerAccount !== r.owner) blockers.push(`agent ${r.tokenId} is owned by ${view.ownerAccount}, not ${r.ownerName}`);
  const verdict = await verifyCardSignature(r.signed.card, {
    owner: view.ownerAccount,
    ownerOfKey: async (k) => fromCis8Registration(await reader.ownerOfKey(externalKeyId(k.namespace, k.keyType, k.publicKey))),
  });
  if (verdict.status !== 'valid') blockers.push(`the signature does not verify through CIS-8: ${verdict.status === 'invalid' ? verdict.problems.map((p) => p.code).join(', ') : verdict.status}`);
  // The badge as it will be once pinned: the new URI and hash, the new bytes.
  const badge = evaluateBadge(r.tokenId, { ...view, agentUri: r.signed.url, metadataHash: r.signed.sha256 }, { ok: true, uri: r.signed.url, body: r.signed.bytes });
  if (!badge.badgeValid || !badge.walletMatches) blockers.push(`the badge would not recompute valid: ${badge.issues.join('; ')}`);
  const got = await fetcher.fetch(r.signed.url);
  const served = got.ok
    ? createHash('sha256').update(got.body).digest('hex') === r.signed.sha256
      ? 'served'
      : 'not yet: the URL serves other bytes'
    : `not yet (${got.error}): commit infra/cards and deploy first`;
  return { pinnedUri: view.agentUri, pinnedSha: view.metadataHash, blockers, served };
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: { domain: { type: 'string' }, only: { type: 'string' }, out: { type: 'string' }, offline: { type: 'boolean', default: false } },
    strict: true,
  });
  const domain = values.domain;
  if (domain === undefined || !/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(domain)) {
    console.error('usage: render-cards.ts --domain <domain> [--only a,b] [--out infra/cards] [--offline]');
    return 2;
  }
  const only = values.only === undefined ? null : new Set(values.only.split(','));
  const slugs = AGENTS.map((a) => a.slug).filter((s) => only === null || only.has(s));
  if (only !== null && slugs.length !== only.size) {
    console.error(`unknown agent in --only; known: ${AGENTS.map((a) => a.slug).join(', ')}`);
    return 2;
  }
  const out = resolve(values.out ?? join(ROOT, 'infra', 'cards'));
  const keys = new KeydSessionKeys(defaultKeydDir(), { bureau: BUREAU, auditLog: defaultCardAuditLog() });
  const reader = values.offline ? null : new RegistryReader(createTestnetGrpcClient({ timeoutMs: 30_000 }));
  if (reader !== null) await reader.assertTestnet();
  const fetcher = new SafeCardFetcher();

  const rendered: RenderedCard[] = [];
  const views: { readonly r: RenderedCard; readonly live: LiveFacts | null }[] = [];
  let blocked = 0;
  for (const slug of slugs) {
    let r: RenderedCard;
    try {
      r = await renderAgentCard(slug, domain, keys);
    } catch (err) {
      console.error(`${slug}: ${err instanceof Error ? err.message : String(err)}`);
      blocked++;
      continue;
    }
    const { file, written } = await writeCard(out, r);
    const live = reader === null ? null : await liveFacts(r, reader, fetcher);
    if (live !== null && live.blockers.length > 0) blocked++;
    console.log(`${planLines(r, live, relative(process.cwd(), file), written).join('\n')}\n`);
    rendered.push(r);
    views.push({ r, live });
  }

  const changed = changedAgents(views);
  const repin = repinCommand(domain, changed);
  if (repin === null) {
    console.log('Every agent rendered is already pinned to its signed card: nothing to re-pin. Railway serves them with:');
    for (const line of cardShaVariables(rendered)) console.log(`  ${line}`);
    return blocked === 0 ? 0 : 1;
  }
  const changedList = changed.join(',');

  const changedCards = rendered.filter((r) => changed.includes(r.slug));
  console.log(`Re-pin ${changedList}${reader === null ? ' (--offline: every agent rendered, as the pins were not read)' : ''}, once every signed card above is served (nothing here was sent):`);
  console.log('  1. commit the new files under infra/cards and deploy: every agent serves each committed card by hash;');
  console.log('     deploy the uptime monitor from the same commit, so it knows the new cards;');
  console.log(`  2. pnpm exec tsx scripts/testnet/render-cards.ts --domain ${domain} --only ${changedList}   (each card now says "served")`);
  console.log(`  3. ${repin}`);
  console.log('     (it re-pins each card with setAgentURI from its owner, refusing any card not yet served; with --only it');
  console.log("     loads only these agents' owner and wallet keys and re-registers no other seller)");
  console.log('  4. set on Railway, then redeploy those services:');
  for (const line of cardShaVariables(changedCards)) console.log(`       ${line}`);
  console.log('  5. set "cardSigned": true for these agents in docs/deployments/testnet.json, then `opentab verify agents`.');
  console.log('If the hosted check-badge refuses a signed card (the badge step stays pending_hosting), pin the unsigned card back:');
  console.log(`  pnpm exec tsx scripts/testnet/register-agents.ts --domain ${domain} --execute --unsigned --only <agent>`);
  return blocked === 0 ? 0 : 1;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  process.exit(await main());
}
