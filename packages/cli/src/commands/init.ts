/**
 * `opentab init --role buyer|seller`: onboards an external team's agent through @opentab/onboard,
 * wallet-first: register, setAgentWallet with the raw proof, the CIS-8 session key, the badge, then
 * registerSeller or the openLine consent URL. The session key is ed25519, or for a buyer that passes
 * `--key-type secp256k1 [--namespace eip155:<chain id>]` an EVM key (spec §1.2), which keyd creates or
 * reuses and binds with an `ethereum-personal-sign` proof. The plan file makes it resumable: run it again after
 * hosting the card, after signing in Browser Wallet (`--step <step> --tx <hash>`) or after a
 * failure. Before any transaction it checks the owner's balance and prompts for the faucet.
 *
 * Without `--owner-key` nothing is sent from here: each owner call is printed as a link to the web
 * app's onboarding companion (`/init`), where Browser Wallet signs and sends it, and the run resumes
 * with that transaction's hash. The links point at OPENTAB_PUBLIC_BASE_URL, else at OpenTab's web app.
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
  normalizeBaseUrl,
  type OnboardChain,
  Onboarder,
  explorerTx,
  type Plan,
  priceScheduleHash,
  type RunResult,
  STEP_NAMES,
  type StepName,
} from '@opentab/onboard';
import { BASE_SEPOLIA_CAIP2, fromHex, isEip155Namespace, sha256, toHex } from '@opentab/codec';
import { agentBadge } from '@opentab/registry';
import { CliError } from '../errors.js';
import { type Report, ReportBuilder } from '../report.js';
import { DEFAULT_FACILITATOR_URL, keydPath } from '../config.js';
import type { CommandEnv } from './env.js';
import { DEFAULT_PRICES } from './gate.js';
import { companionLabel, companionUrl } from './initLink.js';

export interface InitArgs {
  readonly role: string | undefined;
  readonly name: string | undefined;
  readonly description: string | undefined;
  readonly owner: string | undefined;
  readonly wallet: string | undefined;
  readonly baseUrl: string | undefined;
  readonly keyName: string | undefined;
  /** `ed25519` (the default) or `secp256k1`: an EVM buyer session key. */
  readonly keyType?: string | undefined;
  /** The `eip155:<chain id>` namespace of an EVM key (default eip155:84532, as keyd's). */
  readonly namespace?: string | undefined;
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

/** The path of the agentWallet guide on the web app. */
export const AGENT_WALLET_GUIDE_PATH = '/guides/agent-wallet';

const NEEDED =
  'init needs --role buyer|seller, --name <agent name>, --owner <owner account>, --wallet <agent wallet account> and ' +
  '--base-url <https URL that will serve the cards>; to resume a saved plan, give the same options again (or --key-name or --plan)';

function slug(name: string): string {
  const s = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);
  if (s === '') throw new CliError('usage', 'the agent name needs letters or digits');
  return s;
}

function u(v: string, what: string, max: number): number {
  if (!/^[0-9]{1,10}$/.test(v) || Number(v) > max) throw new CliError('usage', `${what} must be an integer up to ${max}`);
  return Number(v);
}

/** `12345600n` → `12.3456 CCD` (exact; no trailing zeros). */
function ccdText(micro: bigint): string {
  const frac = (micro % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '');
  return `${micro / 1_000_000n}${frac === '' ? '' : `.${frac}`} CCD`;
}

/**
 * `--base-url`, checked here so the message names the option (the plan says "publicBaseUrl"). A
 * seller's must be a bare origin: tab-gate answers the handshake at its public origin plus
 * `/.well-known/ccd-tab/handshake`, the card names `<base-url>/.well-known/ccd-tab/handshake`, and
 * a gate whose card names another URL refuses every handshake (`url_not_in_card`).
 */
function baseUrlOf(raw: string, role: 'buyer' | 'seller'): string {
  let normalized: string;
  try {
    normalized = normalizeBaseUrl(raw);
  } catch {
    throw new CliError('usage', '--base-url must be an https URL without credentials, query or fragment, e.g. https://agents.example.com/acme');
  }
  if (role === 'seller' && normalized !== new URL(normalized).origin) {
    throw new CliError(
      'usage',
      `a seller's --base-url must be an origin with no path, e.g. ${new URL(normalized).origin}: tab-gate answers the handshake at <origin>/.well-known/ccd-tab/handshake, which the card names`,
    );
  }
  return normalized;
}

/**
 * `--key-type` and `--namespace`, checked: the namespace goes with an EVM key only and is
 * `eip155:<chain id>`. Returns the plan's session key form: nothing for ed25519 (as before EVM keys).
 */
function keyFormOf(a: InitArgs): { readonly keyType?: 'secp256k1'; readonly namespace?: string } {
  if (a.keyType !== undefined && a.keyType !== 'ed25519' && a.keyType !== 'secp256k1') {
    throw new CliError('usage', '--key-type must be ed25519 (the default) or secp256k1 (an EVM buyer session key)');
  }
  if (a.keyType !== 'secp256k1') {
    if (a.namespace !== undefined) throw new CliError('usage', '--namespace is the eip155 chain of an EVM session key: give it with --key-type secp256k1');
    return {};
  }
  const namespace = a.namespace ?? BASE_SEPOLIA_CAIP2;
  if (!isEip155Namespace(namespace)) {
    throw new CliError('usage', `--namespace must be eip155:<chain id> (1 to 32 digits, no leading zero), e.g. ${BASE_SEPOLIA_CAIP2}`);
  }
  return { keyType: 'secp256k1', namespace };
}

function specOf(env: CommandEnv, a: InitArgs, key: string): AgentSpecInput {
  if (a.role === undefined || a.name === undefined || a.owner === undefined || a.wallet === undefined || a.baseUrl === undefined) {
    throw new CliError('usage', NEEDED);
  }
  if (a.role !== 'buyer' && a.role !== 'seller') throw new CliError('usage', 'init needs --role buyer or --role seller');
  const keyForm = keyFormOf(a);
  if (keyForm.keyType === 'secp256k1' && a.role !== 'buyer') {
    throw new CliError('usage', "only a buyer's session key may be an EVM (secp256k1) key; a seller's is ed25519, so drop --key-type");
  }
  const base = baseUrlOf(a.baseUrl, a.role);
  const spec: AgentSpecInput = {
    name: a.name,
    description: a.description ?? `${a.name}: an agent that ${a.role === 'buyer' ? 'pays' : 'accepts'} metered calls on OpenTab tabs.`,
    skills: [],
    role: a.role,
    owner: a.owner,
    agentWallet: a.wallet,
    publicBaseUrl: base,
    // The consent page lives on the web app, never on the agent's own card host.
    webBaseUrl: env.config.webUrl,
    sessionKey: { name: key, role: a.role, ...keyForm },
  };
  if (a.role === 'buyer') return spec;
  let prices: Record<string, string>;
  try {
    prices = JSON.parse(a.prices ?? DEFAULT_PRICES) as Record<string, string>;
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

/**
 * A saved plan wins over the options, so options that name another agent would be ignored without
 * a word, and the run would go on sending for the plan's agent. Refuse instead.
 */
function checkResume(plan: Plan, a: InitArgs, path: string): void {
  const s = plan.spec;
  const differs: string[] = [];
  if (a.role !== undefined && a.role !== s.role) differs.push(`--role (the plan's: ${s.role})`);
  if (a.name !== undefined && a.name !== s.name) differs.push(`--name (the plan's: ${s.name})`);
  if (a.owner !== undefined && a.owner !== s.owner) differs.push(`--owner (the plan's: ${s.owner})`);
  if (a.wallet !== undefined && a.wallet !== s.agentWallet) differs.push(`--wallet (the plan's: ${s.agentWallet})`);
  if (a.baseUrl !== undefined) {
    let given: string | null = null;
    try {
      given = normalizeBaseUrl(a.baseUrl);
    } catch {
      // Compared as typed below.
    }
    if ((given ?? a.baseUrl) !== s.publicBaseUrl) differs.push(`--base-url (the plan's: ${s.publicBaseUrl})`);
  }
  // The session key's form: an ed25519 plan resumed with --key-type secp256k1 would bind no EVM key.
  const planKeyType = s.sessionKey.keyType ?? 'ed25519';
  if (a.keyType !== undefined && a.keyType !== planKeyType) differs.push(`--key-type (the plan's: ${planKeyType})`);
  if (a.namespace !== undefined && a.namespace !== s.sessionKey.namespace) differs.push(`--namespace (the plan's: ${s.sessionKey.namespace ?? 'none, an ed25519 key'})`);
  if (differs.length > 0) {
    throw new CliError('plan_mismatch', `the saved plan ${path} is for another agent: ${differs.join(', ')}. Run with the plan's options to resume it, or with another --key-name (or --plan <file>) to onboard a new agent`);
  }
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

/** Runs `read` (default: a balance read of `address`), naming `who` when the address is no account. */
async function accountExists<T = bigint>(chain: Pick<OnboardChain, 'balance'>, address: string, who: string, read?: () => Promise<T>): Promise<T> {
  try {
    return read === undefined ? ((await chain.balance(address)) as T) : await read();
  } catch (err) {
    if (err instanceof Error && (err as { code?: unknown }).code === 'no_account') {
      throw new CliError('no_account', `${who} ${address} is not an account on Concordium testnet: check the address, or create the account in Browser Wallet (testnet, with an identity) and wait until it shows as created`);
    }
    throw err;
  }
}

/**
 * Faucet prompt: the owner pays the onboarding fees, so it must be funded before anything is sent.
 * The confirmation is asked only when this command sends (`--owner-key`): without it, every call
 * is approved in Browser Wallet instead.
 */
async function ensureFunded(env: CommandEnv, plan: Plan, a: InitArgs, sends: boolean): Promise<void> {
  const chain = await env.onboardChain();
  // Both accounts must exist before anything is built: the registry checks the wallet's proof
  // against the wallet's own keys, and a mistyped address would otherwise fail several steps later.
  await accountExists(chain, plan.spec.agentWallet, 'the agent wallet (--wallet)');
  for (let attempt = 0; ; attempt++) {
    const f = await accountExists(chain, plan.spec.owner, 'the owner (--owner)', () => checkFunding(chain, plan));
    env.io.stdout(`owner ${f.address}: ${ccdText(f.balance)} available (${f.ok ? 'enough' : `onboarding needs at least ${ccdText(f.required)}`})\n`);
    if (f.ok) break;
    env.io.stdout(`${FAUCET_HINT}\n${explorerAccount(f.address)}\n`);
    if (a.yes || attempt >= 2) throw new CliError('unfunded', `the owner account ${f.address} has ${ccdText(f.balance)}; onboarding needs at least ${ccdText(f.required)}`);
    const answer = await env.io.prompt('Press Enter once the faucet drop has arrived (q to stop): ');
    if (answer.trim().toLowerCase() === 'q') throw new CliError('unfunded', 'stopped before funding');
  }
  if (sends && !a.yes) {
    const ok = await env.io.prompt(`Send onboarding transactions from ${plan.spec.owner}? [y/N] `);
    if (ok.trim().toLowerCase() !== 'y') throw new CliError('aborted', 'nothing was sent (answer y, or pass --yes)');
  }
}

/** One shell word: single-quoted, with any single quote closed, escaped and reopened. */
const shellWord = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * The `--prices` that makes `gate up` serve the table the seller registered. The plan keeps only
 * its hash: nothing for the default table (gate up's default too), the table given to this run when
 * it hashes to the registered one, else a placeholder.
 */
function gatePricesOption(plan: Plan, given: string | undefined): string {
  const registered = plan.spec.seller?.policy.priceScheduleHash;
  const hashOf = (json: string): string | null => {
    try {
      return priceScheduleHash(JSON.parse(json) as Record<string, string>);
    } catch {
      return null;
    }
  };
  if (hashOf(DEFAULT_PRICES) === registered) return '';
  if (given !== undefined && hashOf(given) === registered) return ` --prices ${shellWord(JSON.stringify(JSON.parse(given)))}`;
  return ' --prices <the --prices table you registered>';
}

function describe(env: CommandEnv, a: InitArgs, r: RunResult, plan: Plan, rb: ReportBuilder): number {
  if (plan.tokenId !== null) rb.fact('token', `${plan.tokenId} (badge ${agentBadge(BigInt(plan.tokenId))})`);
  for (const name of STEP_NAMES) {
    const rec = plan.steps[name];
    rb.fact(`step ${name}`, `${rec.status}${rec.txHash === null ? '' : ` ${explorerTx(rec.txHash)}`}`);
  }
  const role = plan.spec.role === 'seller' ? 'seller' : 'buyer';
  switch (r.state) {
    case 'complete':
      rb.check('onboarding complete', true);
      if (role === 'seller' && plan.tokenId !== null) {
        rb.fact(
          'next',
          // gate up needs the facilitator and the registered price table: as printed, the line runs.
          `put your API behind tab-gate: OPENTAB_FACILITATOR_URL=${env.config.facilitatorUrl ?? DEFAULT_FACILITATOR_URL} opentab gate up --seller-token ${plan.tokenId} --key ${plan.spec.sessionKey.name} --upstream <your API> --public-url ${plan.spec.publicBaseUrl}${gatePricesOption(plan, a.prices)} (keyd must serve the key ${plan.spec.sessionKey.name})`,
        );
      }
      return 0;
    case 'awaiting_owner':
      rb.check('onboarding complete; the owner opens the line', true, r.consentUrl ?? '');
      if (plan.spec.sessionKey.keyType === 'secp256k1') {
        const bound = plan.steps.sessionKey.data;
        rb.fact('session key', `EVM (secp256k1) ${bound.evmAddress ?? ''} under ${bound.namespace ?? ''}, bound with an ethereum-personal-sign proof`);
      }
      rb.fact(
        'the owner needs',
        'Browser Wallet on testnet, holding the owner account, whose identity must come from an identity provider the bureau accepts; the page asks for a proof bound to the terms, then for the openLine signature (OpenTab sponsors its fee)',
      );
      rb.fact('next', `once the line is open, keyd serves the session key ${plan.spec.sessionKey.name} and the agent opens tabs itself: ${env.config.webUrl}/build#buyers`);
      return 0;
    case 'awaiting_signature': {
      const step = r.step ?? '';
      if (r.payload !== undefined) {
        rb.wait(
          `${step} awaits the owner's signature`,
          `open the companion link in a browser with Browser Wallet, approve the call there, then run this command again with --step ${step} --tx <transaction hash>`,
        );
        rb.fact(
          'companion link',
          companionUrl(env.config.webUrl, { role, agent: plan.tokenId, label: companionLabel(r.payload.receiveName), payload: r.payload }),
        );
        // The page shows the same "Parameter SHA-256": compare them before approving (SEC-15).
        rb.fact('parameter SHA-256', toHex(sha256(fromHex(r.payload.parameterHex))));
        rb.fact('payload', JSON.stringify(r.payload));
      }
      if (r.walletMessageHex !== undefined) {
        rb.wait(
          `${step} awaits the agent wallet's proof`,
          `sign the 162 bytes below with raw ed25519 using the agent wallet's own account key, not Browser Wallet's message signing (it signs a hash of a prefix and the message), then run again with --step setAgentWallet --wallet-signature <128 hex digits>; or run again with --wallet-key <the agent wallet's key export>`,
        );
        rb.fact('agent wallet signs (raw ed25519, 162 bytes)', r.walletMessageHex);
        rb.fact('guide', `${env.config.webUrl}${AGENT_WALLET_GUIDE_PATH}`);
      }
      return EXIT_RUN_AGAIN;
    }
    case 'pending_hosting':
      rb.wait('badge waits for the card to be hosted', `serve the card file's bytes, unchanged, at ${plan.cards.badged?.url ?? ''} and run again`);
      if (plan.cards.badged !== null) rb.fact('card file', plan.cards.badged.stored);
      // What the last check saw: the card host's answer, or the hosted check-badge's verdict.
      if (plan.steps.badge.data.hosting !== undefined) rb.fact('last check', plan.steps.badge.data.hosting);
      return EXIT_RUN_AGAIN;
    case 'failed':
      rb.check(`${r.step ?? ''} failed`, false, `${r.error?.code ?? ''}: ${r.error?.message ?? ''}`);
      return 1;
  }
}

export async function init(env: CommandEnv, a: InitArgs): Promise<{ report: Report; exitCode: number }> {
  const home = env.io.env.HOME ?? homedir();
  const key = a.keyName ?? (a.name === undefined ? null : slug(a.name));
  if (key === null && a.plan === undefined) throw new CliError('usage', NEEDED);
  // Before anything is saved or sent: the session key goes where keyd looks (config.ts keydPath).
  const keyDir = keydPath(env.io.env, 'OPENTAB_KEYD_KEY_DIR', env.config.keydKeyDir);
  const planPath = a.plan ?? join(home, '.opentab', 'onboard', 'plans', `${key ?? ''}.plan.json`);
  const store = new FilePlanStore(planPath);
  const saved = await store.load();
  if (saved !== null) checkResume(saved, a, planPath);
  if (saved === null && key === null) throw new CliError('usage', NEEDED);
  const plan = saved ?? createPlan(specOf(env, a, key ?? ''), { bureau: env.config.bureau, now: new Date(env.io.now()) });
  await store.save(plan);
  const sends = a.ownerKey !== undefined;
  if (!sends) {
    env.io.stdout(`no --owner-key: nothing is sent from here; each owner call is printed as a link to ${env.config.webUrl}/init, where Browser Wallet signs it\n`);
  }
  await ensureFunded(env, plan, a, sends);
  const signer = a.ownerKey === undefined ? null : await KeyFileOwnerSigner.fromFile(a.ownerKey);
  const walletProver = a.walletKey === undefined ? null : await KeyFileWalletProver.fromFile(a.walletKey);
  const keyName = plan.spec.sessionKey.name;
  try {
    const onboarder = new Onboarder({
      chain: await env.onboardChain(),
      mcp: a.noMcp ? null : await env.mcp(),
      signer,
      walletProver,
      keys: new KeydSessionKeys(keyDir),
      cards: new DirCardStore(a.cardsDir ?? join(home, '.opentab', 'onboard', 'cards', keyName)),
      fetchCard: env.cardFetcher(),
      store,
      now: () => env.io.now(),
      log: (e) => env.io.stderr(`[${e.step}] ${e.message}${e.txHash === undefined ? '' : ` (tx ${e.txHash})`}\n`),
    });
    const ext = external(a);
    const r = await onboarder.run((await store.load()) ?? plan, ext === undefined ? {} : { external: ext });
    const rb = new ReportBuilder(`onboard ${r.plan.spec.name} (${r.plan.spec.role})`);
    const exitCode = describe(env, a, r, r.plan, rb);
    return { report: rb.build(), exitCode };
  } finally {
    signer?.destroy();
    walletProver?.destroy();
  }
}
