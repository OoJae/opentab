/**
 * Registers OpenTab's own agents on testnet, wallet-first, per docs/provenance.md, through
 * @opentab/onboard: CIS-8004 register, setAgentWallet with the raw proof, the CIS-8 key binding,
 * the badge (content-addressed card + setAgentURI), then registerSeller for sellers or the openLine
 * consent URL for buyers.
 *
 *   pnpm exec tsx scripts/testnet/register-agents.ts --domain <domain>             dry run (default)
 *   pnpm exec tsx scripts/testnet/register-agents.ts --domain <domain> --execute   sends
 *     [--only scout,meter] [--agent-url meter=https://meter.<domain>] [--plan-dir D] [--cards-dir D]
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
 * the Bureau's attestor key must already be there and equal the allow-listed attestor in
 * docs/deployments/testnet.json. Plans (no secrets) go to --plan-dir, built cards to
 * --cards-dir/<agent>/<sha256>.json; serve each agent's directory at <agent URL>/cards/.
 */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { METER_PRICES } from '../../agents/meter/src/prices.js';
import { NOTARY_PRICES } from '../../agents/notary/src/prices.js';
import { agentBaseUrl, publicUrl } from '../../infra/railway/topology.js';
import { parseContractAddress } from '../../packages/codec/src/index.js';
import { createTestnetGrpcClient, HostedRegistry, RegistryReader } from '../../packages/registry/src/index.js';
import {
  type AgentSpecInput,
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
  normalizeBaseUrl,
  Onboarder,
  type Plan,
  planBureau,
  planSummary,
  priceScheduleHash,
  SafeCardFetcher,
  type SellerPolicyJson,
} from '../../packages/onboard/src/index.js';

const CCD = 1_000_000n;
const DEPLOYMENT = JSON.parse(readFileSync(join(import.meta.dirname, '..', '..', 'docs', 'deployments', 'testnet.json'), 'utf8')) as {
  instance: { index: string; subindex: string };
  config: { attestors: string[] };
};
const BUREAU = parseContractAddress(`${DEPLOYMENT.instance.index},${DEPLOYMENT.instance.subindex}`);

/** Accounts from docs/provenance.md (addresses only). */
const ACCOUNTS = {
  O1: '3dEYKfpWvasEeGJyfeRPvu28exxzWgn6jiXh98QaEYPZ6CDNBG',
  W_meter: '3Wpy6RiSnkqdFnQxwNQKGa4gxwP7Yy5QsYnnChYzYN3ggHirsE',
  W_notary: '3hC6uLjLrh2SZ95XrjykJWdxAKpnAnbEGka8vbAgPcwbuCZDo1',
  O2: '4s68H3GkZLJmAGUvjpc6oN7soAMqBTmkcxFcxPQDd5yNUXiS2X',
  W_scout: '4Mv2yhiDpfZYvUvmUU8VPtXtXFuc1hPA8ErcLew8t34LFWTPgj',
  O3: '3Fw584tp3KzMeNfpRwbzc9aMoURZfmCzghpXwgYb9fmptLMFbE',
  O3p: '4AEsdu1FdQ266L8M7YDjiniSg6ExizA3tFDCvViMKtkzJEhn3A',
  W_lapse1: '3zMY9CET3YZ2hRPsLKBCCybG84JzRAhJCBTQYMDNXWBD4Gq84E',
  W_lapse2: '3rPE6ZCtJV4TUaUYjwgYG2e27qnNBSdUDM2yaMqJNEMebCqZbD',
  O4: '397n9BYoUymavXEc3oVQVRAdUkcCt3MiLwfHkfBXap7XY8oo5x',
  W_bureau: '33UQzkVBXBuG59brmjv3uA2uJCMj4QnNn97t5FPSig7GjgALj5',
} as const;
type AccountName = keyof typeof ACCOUNTS;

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
    maxNewTabsPerDay: 20,
    priceScheduleHash: priceScheduleHash(prices),
    admitBadgeInvalid,
  };
}

interface AgentDef {
  readonly slug: 'scout' | 'meter' | 'notary' | 'bureau' | 'lapse-1' | 'lapse-2';
  readonly owner: AccountName;
  readonly wallet: AccountName;
  readonly spec: (agentUrl: string, webBaseUrl: string) => Omit<AgentSpecInput, 'owner' | 'agentWallet'>;
}

const AGENTS: readonly AgentDef[] = [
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
      services: [{ name: 'api', endpoint: `${url}/v1` }],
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
    }),
  },
  {
    slug: 'bureau',
    owner: 'O4',
    wallet: 'W_bureau',
    spec: (url, web) => ({
      name: 'Bureau',
      description: 'OpenTab operator agent: verifies eligibility proofs, signs consent attestations for credit lines and explains payment standing from public facts.',
      skills: [{ id: 'standing', name: 'Standing explanation', description: 'Plain facts behind a payment standing record.', tags: ['standing'] }],
      role: 'operator',
      publicBaseUrl: url,
      webBaseUrl: web,
      sessionKey: { name: 'attestor', role: 'attestor', mustExist: true, expectedPublicKey: DEPLOYMENT.config.attestors[0] ?? null },
    }),
  },
  {
    slug: 'lapse-1',
    owner: 'O3',
    wallet: 'W_lapse1',
    spec: (url, web) => ({
      name: 'Lapse-1 (STAGED)',
      description: 'STAGED demo agent: a labelled defaulter that stops paying its tab, to show a default on OpenTab. Not a customer.',
      skills: [{ id: 'staged', name: 'Staged default', description: 'Buys a few calls, then stops paying.', tags: ['staged', 'demo'] }],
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
      description: "STAGED demo agent: the same person's second account, to show that a default follows the owner. Not a customer.",
      skills: [{ id: 'staged', name: 'Staged refusal', description: 'Tries to open a line or tab after the default.', tags: ['staged', 'demo'] }],
      role: 'buyer',
      publicBaseUrl: url,
      webBaseUrl: web,
      staged: true,
      sessionKey: { name: 'lapse2', role: 'buyer' },
    }),
  },
];

const { values } = parseArgs({
  options: {
    domain: { type: 'string' },
    execute: { type: 'boolean', default: false },
    only: { type: 'string' },
    'agent-url': { type: 'string', multiple: true },
    'plan-dir': { type: 'string' },
    'cards-dir': { type: 'string' },
  },
  strict: true,
});
const domainArg = values.domain;
if (domainArg === undefined || !/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(domainArg)) {
  console.error('usage: register-agents.ts --domain <domain> [--execute] [--only a,b] [--agent-url slug=url]');
  process.exit(2);
}
const domain: string = domainArg;
/** The web app (consent page), as the deployment serves it. */
const webBase = normalizeBaseUrl(publicUrl('app').replace('${{shared.PUBLIC_DOMAIN}}', domain));
const overrides = new Map((values['agent-url'] ?? []).map((kv) => {
  const at = kv.indexOf('=');
  return [kv.slice(0, at), normalizeBaseUrl(kv.slice(at + 1))] as const;
}));
const only = values.only === undefined ? null : new Set(values.only.split(','));
const selected = AGENTS.filter((a) => only === null || only.has(a.slug));
if (only !== null && selected.length !== only.size) {
  console.error(`unknown agent in --only; known: ${AGENTS.map((a) => a.slug).join(', ')}`);
  process.exit(2);
}
const keysDir = process.env.OPENTAB_KEYS_DIR ?? join(homedir(), 'opentab-keys');
const planDir = values['plan-dir'] ?? join(homedir(), '.opentab', 'onboard', 'plans');
const cardsDir = values['cards-dir'] ?? join(homedir(), '.opentab', 'onboard', 'cards');

if (values.execute) {
  for (const a of selected) {
    const host = new URL(overrides.get(a.slug) ?? agentBaseUrl(a.slug, domain)).hostname;
    if (/\.(example|invalid|test|localhost)$/.test(host) || host === 'localhost') {
      console.error(`refusing --execute: ${host} is not a real domain, and card URLs are pinned on chain`);
      process.exit(2);
    }
  }
}

function planFor(a: AgentDef): Plan {
  const url = overrides.get(a.slug) ?? agentBaseUrl(a.slug, domain);
  return createPlan({ ...a.spec(url, webBase), owner: ACCOUNTS[a.owner], agentWallet: ACCOUNTS[a.wallet] }, { bureau: BUREAU });
}

if (!values.execute) {
  for (const a of selected) {
    const plan = planFor(a);
    const card = buildAgentCard({
      name: plan.spec.name,
      description: plan.spec.description,
      skills: plan.spec.skills,
      publicBaseUrl: plan.spec.publicBaseUrl,
      agentWallet: plan.spec.agentWallet,
      ccdTab: { role: plan.spec.role, bureau: planBureau(plan), staged: plan.spec.staged },
      services: plan.spec.services,
    });
    console.log(`${planSummary(plan).join('\n')}\n  owner key ${a.owner}.export, wallet key ${a.wallet}.export`);
    console.log(`  first card ${card.url} (${card.bytes.length} bytes)\n`);
  }
  console.log('dry run: nothing loaded or sent. Re-run with --execute once the domain serves the cards.');
  process.exit(0);
}

const grpc = createTestnetGrpcClient({ timeoutMs: 30_000 });
const reader = new RegistryReader(grpc);
const chain = new GrpcOnboardChain(grpc, reader);
const hosted = new HostedRegistry();
let failures = 0;
// One agent at a time: Meter and Notary share the owner O1, so their transactions share its nonce.
for (const a of selected) {
  const store = new FilePlanStore(join(planDir, `${a.slug}.plan.json`));
  const plan = (await store.load()) ?? planFor(a);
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
      keys: new KeydSessionKeys(process.env.KEYD_KEY_DIR ?? join(homedir(), '.opentab', 'keyd')),
      cards: new DirCardStore(join(cardsDir, a.slug)),
      fetchCard: new SafeCardFetcher(),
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
process.exit(failures === 0 ? 0 : 1);
