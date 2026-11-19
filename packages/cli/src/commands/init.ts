/**
 * `opentab init --role buyer|seller`: onboards an external team's agent through @opentab/onboard,
 * wallet-first: register, setAgentWallet with the raw proof, the CIS-8 session key, the badge, then
 * registerSeller or the openLine consent URL. The plan file makes it resumable: run it again after
 * hosting the card, after signing in Browser Wallet (`--step <step> --tx <hash>`) or after a
 * failure. Before any transaction it checks the owner's balance and prompts for the faucet.
 */
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  type AgentSpecInput,
  checkFunding,
  createPlan,
  DirCardStore,
  explorerAccount,
  type ExternalInput,
  FAUCET_HINT,
  FilePlanStore,
  KeydSessionKeys,
  KeyFileOwnerSigner,
  KeyFileWalletProver,
  Onboarder,
  explorerTx,
  type Plan,
  priceScheduleHash,
  type RunResult,
  STEP_NAMES,
  type StepName,
} from '@opentab/onboard';
import { agentBadge } from '@opentab/registry';
import { CliError } from '../errors.js';
import { type Report, ReportBuilder } from '../report.js';
import type { CommandEnv } from './env.js';

export interface InitArgs {
  readonly role: string | undefined;
  readonly name: string | undefined;
  readonly description: string | undefined;
  readonly owner: string | undefined;
  readonly wallet: string | undefined;
  readonly baseUrl: string | undefined;
  readonly keyName: string | undefined;
  readonly plan: string | undefined;
  readonly cardsDir: string | undefined;
  readonly ownerKey: string | undefined;
  readonly walletKey: string | undefined;
  readonly step: string | undefined;
  readonly tx: string | undefined;
  readonly walletSignature: string | undefined;
  readonly prices: string | undefined;
  readonly maxTabCcd: string;
  readonly minTier: string;
  readonly minK: string;
  readonly tabsPerDay: string;
  readonly admitBadgeInvalid: boolean;
  readonly yes: boolean;
  readonly noMcp: boolean;
}

/** Exit code for a run that stopped and must be run again (signature, hosting). */
export const EXIT_RUN_AGAIN = 3;

function slug(name: string): string {
  const s = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);
  if (s === '') throw new CliError('usage', 'the agent name needs letters or digits');
  return s;
}

function u(v: string, what: string, max: number): number {
  if (!/^[0-9]{1,10}$/.test(v) || Number(v) > max) throw new CliError('usage', `${what} must be an integer up to ${max}`);
  return Number(v);
}

function specOf(env: CommandEnv, a: InitArgs, key: string): AgentSpecInput {
  if (a.role !== 'buyer' && a.role !== 'seller') throw new CliError('usage', 'init needs --role buyer or --role seller');
  if (a.name === undefined || a.owner === undefined || a.wallet === undefined) throw new CliError('usage', 'init needs --name, --owner <account> and --wallet <agent wallet account>');
  const base = a.baseUrl ?? (env.config.publicBaseUrl === null ? undefined : `${env.config.publicBaseUrl}/agents/${key}`);
  if (base === undefined) throw new CliError('usage', 'init needs --base-url <https origin that will serve the cards> (or PUBLIC_BASE_URL)');
  const spec: AgentSpecInput = {
    name: a.name,
    description: a.description ?? `${a.name}: an agent that ${a.role === 'buyer' ? 'pays' : 'accepts'} metered calls on OpenTab tabs.`,
    skills: [],
    role: a.role,
    owner: a.owner,
    agentWallet: a.wallet,
    publicBaseUrl: base,
    ...(env.config.publicBaseUrl === null ? {} : { webBaseUrl: env.config.publicBaseUrl }),
    sessionKey: { name: key, role: a.role },
  };
  if (a.role === 'buyer') return spec;
  let prices: Record<string, string>;
  try {
    prices = JSON.parse(a.prices ?? '{"GET /*":"1000000"}') as Record<string, string>;
  } catch {
    throw new CliError('usage', '--prices must be JSON, e.g. {"GET /v1/*":"1000000"}');
  }
  return {
    ...spec,
    seller: {
      policy: {
        maxTabLimit: (BigInt(u(a.maxTabCcd, '--max-tab-ccd', 1_000_000)) * 1_000_000n).toString(),
        minBuyerTier: u(a.minTier, '--min-tier', 2),
        minBuyerK: u(a.minK, '--min-k', 255),
        minCycleMs: '60000',
        maxCycleMs: '86400000',
        maxNewTabsPerDay: u(a.tabsPerDay, '--tabs-per-day', 0xffff_ffff),
        priceScheduleHash: priceScheduleHash(prices),
        admitBadgeInvalid: a.admitBadgeInvalid,
      },
    },
    services: [{ name: 'api', endpoint: `${base}/v1` }],
  };
}

function external(a: InitArgs): ExternalInput | undefined {
  if (a.tx === undefined && a.walletSignature === undefined) return undefined;
  if (a.step === undefined || !(STEP_NAMES as readonly string[]).includes(a.step)) throw new CliError('usage', `--tx and --wallet-signature need --step ${STEP_NAMES.join('|')}`);
  return {
    step: a.step as StepName,
    ...(a.tx === undefined ? {} : { txHash: a.tx.toLowerCase() }),
    ...(a.walletSignature === undefined ? {} : { walletSignatureHex: a.walletSignature }),
  };
}

/** Faucet prompt: the owner pays the onboarding fees, so it must be funded before anything is sent. */
async function ensureFunded(env: CommandEnv, plan: Plan, a: InitArgs): Promise<void> {
  const chain = await env.onboardChain();
  for (let attempt = 0; ; attempt++) {
    const f = await checkFunding(chain, plan);
    env.io.stdout(`owner ${f.address}: ${f.balance} microCCD available (${f.ok ? 'enough' : `needs ${f.required}`})\n`);
    if (f.ok) break;
    env.io.stdout(`${FAUCET_HINT}\n${explorerAccount(f.address)}\n`);
    if (a.yes || attempt >= 2) throw new CliError('unfunded', 'the owner account is not funded');
    const answer = await env.io.prompt('Press Enter once the faucet drop has arrived (q to stop): ');
    if (answer.trim().toLowerCase() === 'q') throw new CliError('unfunded', 'stopped before funding');
  }
  if (!a.yes) {
    const ok = await env.io.prompt(`Send onboarding transactions from ${plan.spec.owner}? [y/N] `);
    if (ok.trim().toLowerCase() !== 'y') throw new CliError('aborted', 'nothing was sent');
  }
}

function describe(r: RunResult, plan: Plan, rb: ReportBuilder): number {
  if (plan.tokenId !== null) rb.fact('token', `${plan.tokenId} (badge ${agentBadge(BigInt(plan.tokenId))})`);
  for (const name of STEP_NAMES) {
    const rec = plan.steps[name];
    rb.fact(`step ${name}`, `${rec.status}${rec.txHash === null ? '' : ` ${explorerTx(rec.txHash)}`}`);
  }
  switch (r.state) {
    case 'complete':
      rb.check('onboarding complete', true);
      return 0;
    case 'awaiting_owner':
      rb.check('onboarding complete; the owner opens the line', true, r.consentUrl ?? '');
      return 0;
    case 'awaiting_signature':
      rb.check(`${r.step ?? ''} awaits a signature`, false, 'sign and send it, then run again with --step and --tx (or --wallet-signature)');
      if (r.payload !== undefined) rb.fact('payload', JSON.stringify(r.payload));
      if (r.walletMessageHex !== undefined) rb.fact('agent wallet signs (raw ed25519, 162 bytes)', r.walletMessageHex);
      return EXIT_RUN_AGAIN;
    case 'pending_hosting':
      rb.check('badge waits for the card to be hosted', false, `serve the card bytes at ${plan.cards.badged?.url ?? ''} and run again`);
      if (plan.cards.badged !== null) rb.fact('card file', plan.cards.badged.stored);
      return EXIT_RUN_AGAIN;
    case 'failed':
      rb.check(`${r.step ?? ''} failed`, false, `${r.error?.code ?? ''}: ${r.error?.message ?? ''}`);
      return 1;
  }
}

export async function init(env: CommandEnv, a: InitArgs): Promise<{ report: Report; exitCode: number }> {
  const home = env.io.env.HOME ?? homedir();
  const key = a.keyName ?? slug(a.name ?? '');
  const store = new FilePlanStore(a.plan ?? join(home, '.opentab', 'onboard', 'plans', `${key}.plan.json`));
  const plan = (await store.load()) ?? createPlan(specOf(env, a, key), { bureau: env.config.bureau, now: new Date(env.io.now()) });
  await store.save(plan);
  if (a.ownerKey === undefined && a.walletKey === undefined && a.tx === undefined && a.walletSignature === undefined) {
    env.io.stdout('no --owner-key: transactions are printed as unsigned payloads for Browser Wallet\n');
  }
  await ensureFunded(env, plan, a);
  const signer = a.ownerKey === undefined ? null : await KeyFileOwnerSigner.fromFile(a.ownerKey);
  const walletProver = a.walletKey === undefined ? null : await KeyFileWalletProver.fromFile(a.walletKey);
  try {
    const onboarder = new Onboarder({
      chain: await env.onboardChain(),
      mcp: a.noMcp ? null : await env.mcp(),
      signer,
      walletProver,
      keys: new KeydSessionKeys(env.io.env.KEYD_KEY_DIR ?? join(home, '.opentab', 'keyd')),
      cards: new DirCardStore(a.cardsDir ?? join(home, '.opentab', 'onboard', 'cards', key)),
      fetchCard: env.cardFetcher(),
      store,
      now: () => env.io.now(),
      log: (e) => env.io.stderr(`[${e.step}] ${e.message}${e.txHash === undefined ? '' : ` (tx ${e.txHash})`}\n`),
    });
    const ext = external(a);
    const r = await onboarder.run((await store.load()) ?? plan, ext === undefined ? {} : { external: ext });
    const rb = new ReportBuilder(`onboard ${r.plan.spec.name} (${r.plan.spec.role})`);
    const exitCode = describe(r, r.plan, rb);
    return { report: rb.build(), exitCode };
  } finally {
    signer?.destroy();
    walletProver?.destroy();
  }
}
