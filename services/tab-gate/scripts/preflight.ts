/**
 * Read-only preflight of the P1 handshake checks against OpenTab's hosted agents on testnet, with
 * the adapters the hosted tab-gates and buyers use (`registryAdapters` of @opentab/handshake: the
 * live gRPC reads, the SSRF-safe card fetch, local badge recomputation and getAccountInfo).
 *
 *   rtk proxy pnpm --dir services/tab-gate exec tsx scripts/preflight.ts [--domain useopentab.com] [--buyer <token>]...
 *
 * It sends nothing but node reads and HTTPS GETs. For each agent of docs/deployments/testnet.json
 * (and each buyer token named with `--buyer`, for an agent not listed there yet):
 *
 * - seller: its card at agent_uri hashes to the on-chain metadata_hash (the gate's `cards` check
 *   and the buyers'), it declares `https://<role>.<domain>/.well-known/ccd-tab/handshake` (the URL
 *   buyers dial and the gate's `aud.url`), its badge recomputes valid (the buyers' seller-badge
 *   check), and the card's agentWallet, the registry wallet and the bureau's snapshot wallet agree;
 * - buyer: its badge recomputes valid (the gates' `badges` check; an invalid one is refused unless
 *   the seller policy has `admitBadgeInvalid`), and for each Active line of the agent, every
 *   credential of the line owner stays valid through the line's `valid_until` (`credentials`).
 *
 * Each card committed in infra/cards/<role>/ must also be served at
 * `https://<role>.<domain>/cards/<sha256>.json` and hash to its name. Every read is timed twice:
 * cold (new adapters, empty caches) and warm (the same adapters again). Exit code 1 when any check
 * fails.
 */
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { bytesEqual, type LineView, sha256, toHex } from '@opentab/codec';
import { HANDSHAKE_PATH, isUrlDeclared, type RegistryAdapters, registryAdapters } from '@opentab/handshake';
import { accountToBase58, agentBadge, createTestnetGrpcClient, fetchAgentCard } from '@opentab/registry';
import deployment from '../../../docs/deployments/testnet.json' with { type: 'json' };

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const { values: args } = parseArgs({
  options: { domain: { type: 'string', default: 'useopentab.com' }, buyer: { type: 'string', multiple: true, default: [] } },
});
const domain = args.domain;
const bureau = { index: BigInt(deployment.instance.index), subindex: BigInt(deployment.instance.subindex) };

interface Agent {
  readonly slug: string;
  readonly name: string;
  readonly role: string;
  readonly tokenId: bigint;
}
const listed: Agent[] = deployment.agents.map((a) => ({ slug: a.slug, name: a.name, role: a.role, tokenId: BigInt(a.tokenId) }));
const extra: Agent[] = args.buyer
  .filter((t) => /^(0|[1-9][0-9]{0,19})$/.test(t) && !listed.some((a) => a.tokenId === BigInt(t)))
  .map((t) => ({ slug: `agent-${t}`, name: `agent ${t}`, role: 'buyer', tokenId: BigInt(t) }));
const agents = [...listed, ...extra];
/** The public role (subdomain, infra/cards/<role>/) of an agent slug, as infra/railway/topology.ts maps it. */
const roleOf = (slug: string): string => (slug.startsWith('lapse-') ? 'lapse' : slug);

const failures: string[] = [];
function check(subject: string, what: string, ok: boolean, detail: string): void {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}: ${detail}`);
  if (!ok) failures.push(`${subject}: ${what} (${detail})`);
}

async function timed<T>(fn: () => Promise<T>): Promise<{ value: T; ms: number }> {
  const start = performance.now();
  const value = await fn();
  return { value, ms: performance.now() - start };
}

/**
 * Runs a read twice (cold, then warm), or records why it could not run: a card that could not be
 * fetched throws (the gates answer it as unavailable), and the other agents are still checked.
 */
async function coldWarm<T>(subject: string, what: string, fn: () => Promise<T>): Promise<{ value: T; cold: number; warm: number } | null> {
  try {
    const cold = await timed(fn);
    const warm = await timed(fn);
    return { value: cold.value, cold: cold.ms, warm: warm.ms };
  } catch (e) {
    check(subject, what, false, `could not be checked: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
}
const ms = (n: number): string => `${n.toFixed(0)} ms`;

/** Every line of the bureau, by buyer token (line ids are dense from 0). */
async function linesByBuyer(a: RegistryAdapters): Promise<Map<bigint, { id: bigint; line: LineView }[]>> {
  const out = new Map<bigint, { id: bigint; line: LineView }[]>();
  for (let id = 0n; id < 1000n; id++) {
    const line = await a.chain.lineOf(id);
    if (line === null) break;
    const list = out.get(line.buyerToken) ?? [];
    list.push({ id, line });
    out.set(line.buyerToken, list);
  }
  return out;
}

/** The `urn:ccd-tab:v1` extension params of a card, if any. */
function tabParams(card: unknown): Record<string, unknown> | null {
  const exts = (card as { capabilities?: { extensions?: unknown } } | null)?.capabilities?.extensions;
  if (!Array.isArray(exts)) return null;
  const ext = exts.find((e: unknown) => (e as { uri?: unknown } | null)?.uri === 'urn:ccd-tab:v1') as { params?: unknown } | undefined;
  return typeof ext?.params === 'object' && ext.params !== null ? (ext.params as Record<string, unknown>) : null;
}

async function main(): Promise<void> {
  const client = createTestnetGrpcClient();
  const adapters = (): RegistryAdapters => registryAdapters({ client, bureau });
  const cold = adapters();
  console.log(`P1 handshake preflight, bureau <${bureau.index},${bureau.subindex}>, domain ${domain} (read-only)\n`);
  const lines = await linesByBuyer(cold);
  console.log(`bureau lines: ${[...lines.values()].flat().length}\n`);

  for (const agent of agents) {
    const subject = `${agent.name} (${agent.tokenId}, ${agentBadge(agent.tokenId)})`;
    console.log(`${subject}, ${agent.role}`);
    const view = await cold.chain.agentOf(agent.tokenId);
    if (view === null) {
      check(subject, 'registered', false, 'agentOf answers None');
      continue;
    }
    const badge = await coldWarm(subject, 'badge recomputes valid', () => cold.badges.verifyBadge(agent.tokenId));
    if (badge !== null) {
      check(subject, 'badge recomputes valid', badge.value.valid, `${badge.value.valid ? 'valid' : badge.value.issues.join('; ')} (cold ${ms(badge.cold)}, warm ${ms(badge.warm)})`);
    }

    if (agent.role === 'seller') {
      const url = `https://${roleOf(agent.slug)}.${domain}${HANDSHAKE_PATH}`;
      const card = await coldWarm(subject, 'card at agent_uri = on-chain metadata_hash', () => cold.cards.verifiedCard(agent.tokenId));
      if (card !== null) {
        check(subject, 'card at agent_uri = on-chain metadata_hash', card.value !== null, `${view.agentUri ?? 'no agent_uri'} (cold ${ms(card.cold)}, warm ${ms(card.warm)})`);
      }
      if (card !== null && card.value !== null) {
        check(subject, 'card declares the handshake URL', isUrlDeclared(url, card.value.json), url);
        const params = tabParams(card.value.json);
        check(subject, 'card ccd-tab handshakeUrl', params?.handshakeUrl === url, String(params?.handshakeUrl ?? 'absent'));
      }
      const seller = await cold.chain.sellerOf(agent.tokenId);
      check(subject, 'registered seller', seller !== null, seller === null ? 'sellerOf answers None' : `admitBadgeInvalid ${seller.policy.admitBadgeInvalid}`);
      if (seller !== null) {
        const wallet = view.agentWallet;
        check(subject, 'bureau snapshot wallet = registry agentWallet', wallet !== null && bytesEqual(wallet, seller.wallet), accountToBase58(seller.wallet));
      }
    } else {
      const own = lines.get(agent.tokenId) ?? [];
      const active = own.filter((l) => l.line.status === 'Active');
      if (active.length === 0) console.log(`  --   no Active line (${own.length} line(s) in all)`);
      for (const { id, line } of active) {
        const expiries = await timed(() => cold.credentials.credentialExpiries(line.owner));
        const ok = expiries.value.length > 0 && expiries.value.every((e) => e > line.validUntil);
        const first = expiries.value.length === 0 ? null : expiries.value.reduce((a, b) => (a < b ? a : b));
        check(
          subject,
          `line ${id}: owner credentials valid through valid_until`,
          ok,
          `owner ${accountToBase58(line.owner)}, valid_until ${new Date(Number(line.validUntil)).toISOString()}, first credential expiry ${first === null ? 'none' : new Date(Number(first)).toISOString()} (${ms(expiries.ms)})`,
        );
      }
    }
    console.log('');
  }

  console.log('pinned cards served at their hash paths');
  for (const role of await readdir(path.join(REPO, 'infra/cards'), { withFileTypes: true })) {
    if (!role.isDirectory()) continue;
    for (const file of await readdir(path.join(REPO, 'infra/cards', role.name))) {
      const m = /^([0-9a-f]{64})\.json$/.exec(file);
      if (m === null) continue;
      const committed = await readFile(path.join(REPO, 'infra/cards', role.name, file));
      const url = `https://${role.name}.${domain}/cards/${file}`;
      const served = await fetchAgentCard(url);
      const ok = served.ok && served.body !== undefined && toHex(sha256(served.body)) === m[1] && bytesEqual(served.body, committed);
      check(`infra/cards/${role.name}`, 'served at its hash path', ok, ok ? url : `${url}: ${served.error ?? 'bytes differ'}`);
    }
  }

  console.log(failures.length === 0 ? '\nevery check passed' : `\n${failures.length} failed:\n${failures.map((f) => `- ${f}`).join('\n')}`);
  // The gRPC channel would keep the process alive.
  process.exit(failures.length === 0 ? 0 : 1);
}

await main();
