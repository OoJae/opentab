/**
 * Domain day: puts OpenTab on its custom domain, from a registered domain to every agent badged.
 *
 *   pnpm exec tsx scripts/deploy/domain-day.ts --domain <domain>              dry run (default)
 *   pnpm exec tsx scripts/deploy/domain-day.ts --domain <domain> --execute    acts, resumably
 *     [--records auto|manual|vercel] [--wait-minutes 60] [--poll-seconds 30] [--deploy-minutes 25]
 *     [--from <step>] [--environment production] [--state-dir D] [--plan-dir D] [--cards-dir D]
 *     [--keys-dir D] [--keyd-dir D]
 *   pnpm exec tsx scripts/deploy/domain-day.ts --list-steps
 *
 * The steps (scripts/deploy/domain-day/orchestrator.ts; infra/railway/README.md, "Domain day"):
 * (a) the domain resolves and which DNS provider serves it; (b) `app`, `index`, `pay` and `verify`
 * attached to the first tier, with the CNAME and TXT records Railway asks for put at the provider
 * (`manual`: printed, then polled; `vercel`: its REST API with VERCEL_TOKEN from the environment);
 * (c) DNS, TLS and `/healthz`; (d) PUBLIC_DOMAIN is the domain, the first tier's variables, and a
 * redeploy from a `git archive` of HEAD; (e) register-agents.ts --execute to pending_hosting, the
 * cards copied to infra/cards/<role>/ (commit them, then run again); (f) the second tier created
 * with its variables (token ids, CARD_SHA256 and SELLERS filled from the onboarding plans),
 * volumes and secrets (railway-secrets.ts per service), its domains, the agents deployed,
 * register-agents.ts again (badges, registerSeller), the tab-gates deployed, the indexer's
 * TAB_GATE_URLS set and the indexer redeployed; (g) every badge at the hosted check-badge.
 *
 * Every step checks what is already true and does only what is missing; the state file
 * (`~/.opentab/domain-day/<domain>.json`) records the steps that finished, so a run that stops
 * resumes where it stopped. Exit codes: 0 done (or a dry run without blockers), 1 failed (or a dry
 * run with blockers), 2 usage, 3 waiting for something outside the script (DNS, a commit): run again.
 *
 * A dry run reads Railway (`railway status`, variable names, domains), DNS, git, the plans and the
 * owners' balances, and prints what it would do. It sets nothing, sends nothing and writes nothing.
 * Secrets never pass through this script: railway-secrets.ts and register-agents.ts read the key
 * files themselves; the Vercel token is read from the environment and never printed.
 */
import { homedir } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { defaultCardsDir, defaultKeydDir, defaultPlanDir } from '../testnet/register-agents.js';
import { FetchHttp, GitCli, GrpcBalances, HostedBadges, RailwaySecretsScript, RegisterAgentsScript, systemClock } from './domain-day/adapters.js';
import { ManualRecords, NodeDns, VercelRecords } from './domain-day/dns.js';
import { type DomainDayOptions, runDomainDay, type StepId, STEPS } from './domain-day/orchestrator.js';
import type { DnsRecordsProvider, Registrar, Secrets } from './domain-day/ports.js';
import { RailwayCli, railwayRunner } from './domain-day/railway.js';
import { acquireLock, FileStateStore } from './domain-day/state.js';

const DOMAIN_RE = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/** Dry-run guards: a changing call through these throws, whatever the orchestrator does. */
function readOnlyRecords(p: DnsRecordsProvider): DnsRecordsProvider {
  return { name: p.name, missing: (r) => p.missing(r), create: async () => Promise.reject(new Error(`refusing to create DNS records at ${p.name}: dry run`)) };
}
function readOnlyRegistrar(r: Registrar): Registrar {
  return { preflight: () => r.preflight(), progress: () => r.progress(), cardsDir: (s) => r.cardsDir(s), run: async () => Promise.reject(new Error('refusing to run register-agents.ts --execute: dry run')) };
}
function readOnlySecrets(s: Secrets): Secrets {
  return { check: (n) => s.check(n), set: async () => Promise.reject(new Error('refusing to set secrets: dry run')) };
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      domain: { type: 'string' },
      execute: { type: 'boolean', default: false },
      'dry-run': { type: 'boolean', default: false },
      records: { type: 'string', default: 'auto' },
      'wait-minutes': { type: 'string', default: '60' },
      'poll-seconds': { type: 'string', default: '30' },
      'deploy-minutes': { type: 'string', default: '25' },
      from: { type: 'string' },
      environment: { type: 'string', default: 'production' },
      'state-dir': { type: 'string' },
      'plan-dir': { type: 'string' },
      'cards-dir': { type: 'string' },
      'keys-dir': { type: 'string' },
      'keyd-dir': { type: 'string' },
      'list-steps': { type: 'boolean', default: false },
    },
    strict: true,
  });
  if (values['list-steps']) {
    for (const s of STEPS) process.stdout.write(`${s.id.padEnd(16)} (${s.part}) ${s.title} [${s.estimate}]\n`);
    return 0;
  }
  const domain = values.domain;
  const usage = 'usage: domain-day.ts --domain <domain> [--execute] [--records auto|manual|vercel] [--from <step>] (--list-steps for the steps)';
  if (domain === undefined || !DOMAIN_RE.test(domain)) {
    process.stderr.write(`${usage}\n`);
    return 2;
  }
  if (values.execute && values['dry-run']) {
    process.stderr.write('--execute and --dry-run together\n');
    return 2;
  }
  if (values.execute && /\.(example|invalid|test|localhost)$/.test(domain)) {
    process.stderr.write(`refusing --execute for ${domain}: not a real domain (card URLs get pinned on chain)\n`);
    return 2;
  }
  const records = values.records;
  if (records !== 'auto' && records !== 'manual' && records !== 'vercel') {
    process.stderr.write('--records must be auto, manual or vercel\n');
    return 2;
  }
  const num = (name: string, v: string | undefined): number => {
    const n = Number(v);
    if (!Number.isFinite(n) || n <= 0) throw new Error(`--${name} must be a positive number`);
    return n;
  };
  const from = values.from === undefined ? null : (values.from as StepId);
  const options: DomainDayOptions = {
    domain,
    execute: values.execute,
    records,
    waitMs: num('wait-minutes', values['wait-minutes']) * 60_000,
    pollMs: num('poll-seconds', values['poll-seconds']) * 1_000,
    deployTimeoutMs: num('deploy-minutes', values['deploy-minutes']) * 60_000,
    from,
  };

  const repoRoot = path.resolve(import.meta.dirname, '..', '..');
  const keysDir = values['keys-dir'] ?? process.env.OPENTAB_KEYS_DIR ?? path.join(homedir(), 'opentab-keys');
  const keydDir = values['keyd-dir'] ?? defaultKeydDir();
  const stateDir = values['state-dir'] ?? path.join(homedir(), '.opentab', 'domain-day');
  const log = (line: string): void => void process.stdout.write(`${line}\n`);

  const dns = new NodeDns();
  const token = process.env.VERCEL_TOKEN;
  const vercel = token === undefined || token.trim() === '' ? null : new VercelRecords({ token, teamId: process.env.VERCEL_TEAM_ID ?? null, apex: domain });
  const manual = new ManualRecords(dns, log, () => `the DNS provider of ${domain}`);
  const registrar = new RegisterAgentsScript({ repoRoot, planDir: values['plan-dir'] ?? defaultPlanDir(), cardsDir: values['cards-dir'] ?? defaultCardsDir(), keysDir, keydDir });
  const secrets = new RailwaySecretsScript(repoRoot, { keysDir, keydDir });
  const badges = new HostedBadges();
  const execute = options.execute;

  const lock = execute ? await acquireLock(stateDir, domain) : null;
  try {
    const result = await runDomainDay(options, {
      railway: new RailwayCli({ run: railwayRunner(repoRoot), environment: values.environment, allowChanges: execute }),
      dns,
      records: { manual: execute ? manual : readOnlyRecords(manual), vercel: vercel === null ? null : execute ? vercel : readOnlyRecords(vercel) },
      http: new FetchHttp(),
      git: new GitCli(repoRoot),
      registrar: execute ? registrar : readOnlyRegistrar(registrar),
      secrets: execute ? secrets : readOnlySecrets(secrets),
      badges,
      chain: new GrpcBalances(),
      clock: systemClock,
      state: new FileStateStore(stateDir, domain),
      repoRoot,
      log,
    });
    if (execute) log(`state: ${path.join(stateDir, `${domain}.json`)}`);
    return result.exitCode;
  } finally {
    await badges.close();
    await lock?.release();
  }
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  try {
    process.exitCode = await main();
  } catch (e) {
    process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
    process.exitCode = 1;
  }
  // The gRPC client and the hosted registry keep sockets open; nothing else is pending here.
  process.exit();
}
