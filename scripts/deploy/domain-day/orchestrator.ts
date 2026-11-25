/**
 * Domain day: from a registered domain to every OpenTab service live on `<role>.<domain>`, as an
 * ordered list of steps. Each step looks at what is already true (Railway, DNS, git, the agents'
 * onboarding plans) and does only what is missing, so a run can stop anywhere and the next one
 * picks up; the state file adds which steps finished. A dry run (the default) performs every
 * read-only check and prints what it would do; it sets nothing, sends nothing, writes nothing.
 *
 * The order follows infra/railway/README.md ("Domain day"). Two deliberate choices:
 * - The agents are deployed before the second register-agents.ts run (their cards must be served
 *   before the badge step finishes), and the tab-gates after it: tab-gate refuses to start for a
 *   seller that is not registered in the bureau yet (registerSeller is that run's last step).
 * - Everything deployed is a `git archive` of HEAD, so the cards register-agents.ts pinned must be
 *   committed before the agents are deployed; the run stops and says so until they are.
 */
import { createHash } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import {
  AGENT_SLUGS,
  type AgentSlug,
  agentRole,
  FIRST_TIER,
  type RailwayService,
  type Registration,
  registrationInputs,
  resolveRegistrations,
  SERVICES,
} from '../../../infra/railway/topology.js';
import { TESTNET_CIS8004 } from '../../../packages/codec/src/index.js';
import { explorerAgentToken, explorerTx, FAUCET_HINT, MIN_OWNER_BALANCE } from '../../../packages/onboard/src/index.js';
import { ACCOUNTS as AGENT_ACCOUNTS, AGENTS } from '../../testnet/register-agents.js';
import type { AgentProgress, Badges, Chain, Clock, Dns, DnsRecord, DnsRecordsProvider, DomainStatus, Git, Http, ProjectState, Railway, Registrar, Secrets, ServiceState } from './ports.js';
import { type DomainDayState, freshState, type StateStore } from './state.js';

export interface DomainDayOptions {
  readonly domain: string;
  /** False (the default): a dry run. */
  readonly execute: boolean;
  /** `auto` uses Vercel when the domain's name servers are Vercel's and a token is set, else `manual`. */
  readonly records: 'auto' | 'manual' | 'vercel';
  /** How long a run waits for DNS, TLS, health and served cards before it stops with "run again". */
  readonly waitMs: number;
  readonly pollMs: number;
  /** How long a run waits for its deployments before it stops with "run again". */
  readonly deployTimeoutMs: number;
  /** Re-run this step and every later one even when the state file says they are done. */
  readonly from: StepId | null;
}

export interface DomainDayDeps {
  readonly railway: Railway;
  readonly dns: Dns;
  readonly records: { readonly manual: DnsRecordsProvider; readonly vercel: DnsRecordsProvider | null };
  readonly http: Http;
  readonly git: Git;
  readonly registrar: Registrar;
  readonly secrets: Secrets;
  readonly badges: Badges;
  readonly chain: Chain;
  readonly clock: Clock;
  readonly state: StateStore;
  /** The repository root: cards are copied to `<repoRoot>/infra/cards/<role>/`. */
  readonly repoRoot: string;
  readonly log: (line: string) => void;
}

export type RunStatus = 'complete' | 'waiting' | 'failed' | 'dry-run';
export interface RunResult {
  readonly status: RunStatus;
  /** 0 complete (or a dry run without blockers), 1 failed (or a dry run with blockers), 3 run again later. */
  readonly exitCode: 0 | 1 | 3;
  readonly blockers: readonly string[];
  /** The step that failed or waits. */
  readonly step: StepId | null;
}

/** A step cannot finish yet for a reason outside the script (DNS, a commit, a person): run again later. */
export class StepWait extends Error {
  override readonly name = 'StepWait';
}

const byName = new Map(SERVICES.map((s) => [s.name, s]));
const FIRST = SERVICES.filter((s) => FIRST_TIER.includes(s.name));
const SECOND = SERVICES.filter((s) => !FIRST_TIER.includes(s.name));
const FIRST_PUBLIC = FIRST.filter((s) => s.publicRole !== null);
const GATES = SECOND.filter((s) => s.name.startsWith('tab-gate-'));
/** Deployed in the agents phase; lapse-3 has no domain of its own (its card is served by lapse). */
const AGENT_SERVICES = SECOND.filter((s) => !GATES.includes(s));
/** The agents with a public domain: the domain, DNS and liveness steps. */
const PUBLIC_AGENT_SERVICES = AGENT_SERVICES.filter((s) => s.publicRole !== null);
const INDEXER = byName.get('indexer') as RailwayService;

/** Deployment phases, in order; a later phase's deployment of a service also counts for an earlier one. */
const PHASES = ['first-tier', 'agents', 'tab-gates', 'indexer-tab-gates'] as const;
type Phase = (typeof PHASES)[number];
const IN_PROGRESS = new Set(['BUILDING', 'DEPLOYING', 'INITIALIZING', 'QUEUED', 'WAITING']);
const FAILED = new Set(['FAILED', 'CRASHED', 'REMOVED', 'SKIPPED']);

/** The `railway up --message` of a domain-day deployment: `domain-day <domain> <phase> <commit>`. */
export const deploymentMessage = (domain: string, phase: Phase, commit: string): string => `domain-day ${domain} ${phase} ${commit.slice(0, 12)}`;
function phaseOf(message: string | null | undefined, domain: string): number {
  if (typeof message !== 'string') return -1;
  const m = /^domain-day (\S+) (\S+) [0-9a-f]{12}$/.exec(message);
  if (m === null || m[1] !== domain) return -1;
  return PHASES.indexOf(m[2] as Phase);
}

const fqdnOf = (s: RailwayService, domain: string): string => `${s.publicRole ?? ''}.${domain}`;
const minutes = (ms: number): string => `${Math.round(ms / 60_000)} min`;
const ccd = (micro: bigint): string => (Number(micro) / 1e6).toFixed(2);
const sha256Hex = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex');
const stripDot = (v: string): string => v.trim().replace(/\.$/, '').toLowerCase();

class Ctx {
  readonly blockers: string[] = [];
  #progress: ReadonlyMap<AgentSlug, AgentProgress | null> | null = null;

  readonly o: DomainDayOptions;
  readonly d: DomainDayDeps;
  readonly state: DomainDayState;

  constructor(o: DomainDayOptions, d: DomainDayDeps, state: DomainDayState) {
    this.o = o;
    this.d = d;
    this.state = state;
  }

  get dry(): boolean {
    return !this.o.execute;
  }

  log(line: string): void {
    this.d.log(`  ${line}`);
  }

  /** Runs a change, or in a dry run says what it would change. */
  async act(what: string, fn: () => Promise<void>): Promise<void> {
    if (this.dry) {
      this.log(`would ${what}`);
      return;
    }
    this.log(what);
    await fn();
  }

  /** A precondition that does not hold: stops a real run; a dry run notes it and goes on. */
  block(reason: string): void {
    if (!this.dry) throw new Error(reason);
    this.blockers.push(reason);
    this.log(`BLOCKED: ${reason}`);
  }

  /** Polls `check` until it returns non-null; throws StepWait after `waitMs`. Never called in a dry run. */
  async poll<T>(what: string, check: () => Promise<T | null>, budgetMs: number = this.o.waitMs): Promise<T> {
    const start = this.d.clock.now();
    let announced = false;
    for (;;) {
      const v = await check();
      if (v !== null) return v;
      if (this.d.clock.now() - start >= budgetMs) throw new StepWait(`${what}: not yet after ${minutes(budgetMs)}; run again later`);
      if (!announced) this.log(`waiting: ${what} (up to ${minutes(budgetMs)}, every ${Math.round(this.o.pollMs / 1000)} s)`);
      announced = true;
      await this.d.clock.sleep(this.o.pollMs);
    }
  }

  async progress(fresh = false): Promise<ReadonlyMap<AgentSlug, AgentProgress | null>> {
    if (fresh || this.#progress === null) this.#progress = await this.d.registrar.progress();
    return this.#progress;
  }

  /** Token ids and pinned cards of the agents that have both (also kept in the state). */
  async registrations(fresh = false): Promise<Map<AgentSlug, Registration>> {
    const out = new Map<AgentSlug, Registration>();
    for (const [slug, p] of await this.progress(fresh)) {
      if (p?.tokenId != null && p.cardSha256 != null) out.set(slug, { tokenId: p.tokenId, cardSha256: p.cardSha256 });
    }
    this.state.data.registrations = Object.fromEntries([...out].map(([k, v]) => [k, { ...v }]));
    return out;
  }

  provider(): DnsRecordsProvider {
    const chosen = this.state.data.recordsProvider ?? 'manual';
    if (chosen === 'vercel') {
      if (this.d.records.vercel === null) throw new Error('the Vercel records adapter needs VERCEL_TOKEN in the environment');
      return this.d.records.vercel;
    }
    return this.d.records.manual;
  }
}

export type StepId =
  | 'preflight'
  | 'dns'
  | 'domains-1'
  | 'dns-1'
  | 'live-1'
  | 'public-domain'
  | 'vars-1'
  | 'deploy-1'
  | 'register-1'
  | 'cards'
  | 'cards-committed'
  | 'services-2'
  | 'vars-2'
  | 'secrets-2'
  | 'domains-2'
  | 'dns-2'
  | 'deploy-agents'
  | 'live-2'
  | 'register-2'
  | 'deploy-gates'
  | 'indexer-gates'
  | 'badges';

export interface StepDef {
  readonly id: StepId;
  /** The task letter of the domain-day procedure (README). */
  readonly part: string;
  readonly title: string;
  /** Typical duration, for the README and the run's output. */
  readonly estimate: string;
  /** Re-run on every run (read-only checks), whatever the state says. */
  readonly always?: boolean;
  run(ctx: Ctx): Promise<string | null>;
}

// ---------------------------------------------------------------------------------------------
// Shared pieces

function service(project: ProjectState, name: string): ServiceState | undefined {
  return project.services.find((s) => s.name === name);
}

function recordLine(r: DnsRecord): string {
  return `${r.type.padEnd(5)} ${r.name}  ${r.type === 'TXT' ? JSON.stringify(r.value) : r.value}`;
}

/** Attaches `<role>.<domain>` to each service and prints the records Railway asks for. */
async function attachDomains(ctx: Ctx, services: readonly RailwayService[], createdLater: boolean): Promise<string> {
  const { railway } = ctx.d;
  const project = await railway.project();
  let attached = 0;
  for (const s of services) {
    const fqdn = fqdnOf(s, ctx.o.domain);
    const holder = project.services.find((x) => x.customDomains.includes(fqdn));
    if (holder !== undefined && holder.name !== s.name) {
      ctx.block(`${fqdn} is attached to ${holder.name}, not ${s.name}`);
      continue;
    }
    if (service(project, s.name) === undefined) {
      if (ctx.dry && createdLater) ctx.log(`would attach ${fqdn} to ${s.name} on port ${s.port} once services-2 has created it, and print its records`);
      else ctx.block(`service ${s.name} does not exist on Railway`);
      continue;
    }
    if (holder === undefined) {
      await ctx.act(`attach ${fqdn} to ${s.name} on port ${s.port} (railway domain ${fqdn} --service ${s.name} --port ${s.port})`, () =>
        railway.addDomain(s.name, fqdn, s.port),
      );
      if (ctx.dry) {
        ctx.log(`would print the CNAME and TXT records Railway asks for at ${fqdn}`);
        continue;
      }
    }
    const status = await railway.domainStatus(s.name, fqdn);
    if (status === null) throw new Error(`Railway shows no custom domain ${fqdn} on ${s.name}`);
    if (status.port !== null && status.port !== s.port) ctx.block(`${fqdn} targets port ${status.port}, expected ${s.port} (railway domain update ${fqdn} --port ${s.port})`);
    ctx.log(`${fqdn} (${s.name}, port ${s.port}): Railway asks for`);
    for (const r of status.records) ctx.log(`  ${recordLine(r)}${r.propagated ? '  (seen by Railway)' : ''}`);
    ctx.state.data.records = { ...ctx.state.data.records, [fqdn]: status.records.map(({ type, name, value }) => ({ type, name, value })) };
    attached++;
  }
  return `${attached} of ${services.length} domains attached`;
}

async function resolves(dns: Dns, r: DnsRecord): Promise<boolean> {
  try {
    if (r.type === 'CNAME') return (await dns.cname(r.name)).map(stripDot).includes(stripDot(r.value));
    return (await dns.txt(r.name)).includes(r.value);
  } catch {
    return false;
  }
}

/** Puts the records Railway asked for at the DNS provider and waits until they resolve. */
async function ensureRecords(ctx: Ctx, services: readonly RailwayService[]): Promise<string> {
  const { railway, dns } = ctx.d;
  const provider = ctx.provider();
  const project = await railway.project();
  const records: (DnsRecord & { propagated: boolean })[] = [];
  const unknown: string[] = [];
  for (const s of services) {
    const fqdn = fqdnOf(s, ctx.o.domain);
    const status = service(project, s.name)?.customDomains.includes(fqdn) === true ? await railway.domainStatus(s.name, fqdn) : null;
    if (status === null) unknown.push(fqdn);
    else for (const r of status.records) if (!records.some((x) => x.type === r.type && x.name === r.name && x.value === r.value)) records.push(r);
  }
  if (unknown.length > 0) {
    if (!ctx.dry) throw new Error(`Railway has no records for ${unknown.join(', ')} (attach them first)`);
    ctx.log(`would put the CNAME and TXT records of ${unknown.join(', ')} at ${provider.name === 'manual' ? 'the DNS provider (you add them)' : provider.name} and wait until they resolve`);
  }
  if (records.length === 0) return 'no records known yet';
  const missing = await provider.missing(records);
  if (missing.length > 0) {
    const what = provider.name === 'manual' ? `ask you to add ${missing.length} records at the DNS provider` : `create ${missing.length} records with the ${provider.name} API`;
    await ctx.act(`${what}: ${missing.map((r) => `${r.type} ${r.name}`).join(', ')}`, () => provider.create(missing));
  } else ctx.log(`the ${records.length} records are in place (${provider.name})`);
  if (ctx.dry) {
    ctx.log(`would wait up to ${minutes(ctx.o.waitMs)} until they resolve`);
    return 'dry run';
  }
  await ctx.poll('the DNS records resolve', async () => {
    const pending: string[] = [];
    for (const r of records) if (!r.propagated && !(await resolves(dns, r))) pending.push(`${r.type} ${r.name}`);
    return pending.length === 0 ? true : null;
  });
  return `${records.length} records resolve`;
}

/** Waits until Railway verified each domain, its certificate is valid and `/healthz` answers 200 over HTTPS. */
async function waitLive(ctx: Ctx, services: readonly RailwayService[], cards: ReadonlyMap<AgentSlug, Registration> | null): Promise<string> {
  const { railway, http } = ctx.d;
  const project = await railway.project();
  const live = async (s: RailwayService): Promise<string | null> => {
    const fqdn = fqdnOf(s, ctx.o.domain);
    const status: DomainStatus | null = service(project, s.name)?.customDomains.includes(fqdn) === true ? await railway.domainStatus(s.name, fqdn) : null;
    if (status === null) return `${fqdn}: not attached`;
    if (status.certificate === 'failed') {
      throw new Error(`${fqdn}: certificate failed${status.certificateError === null ? '' : ` (${status.certificateError})`}; railway domain certificate retry ${fqdn}`);
    }
    if (!status.verified) return `${fqdn}: Railway has not verified it yet`;
    if (status.certificate !== 'valid') return `${fqdn}: certificate ${status.certificate}`;
    const health = await http.get(`https://${fqdn}/healthz`);
    if (!('status' in health) || health.status !== 200) return `${fqdn}/healthz: ${'status' in health ? `HTTP ${health.status}` : health.error}`;
    if (cards !== null) {
      for (const [slug, reg] of cards) {
        if (agentRole(slug) !== s.publicRole) continue;
        const url = `https://${fqdn}/cards/${reg.cardSha256}.json`;
        const got = await http.get(url, { body: true });
        if (!('status' in got) || got.status !== 200 || got.body === undefined || sha256Hex(got.body) !== reg.cardSha256) return `${url}: not served yet`;
      }
    }
    return null;
  };
  if (ctx.dry) {
    for (const s of services) {
      const why = await live(s).catch((e: unknown) => (e instanceof Error ? e.message : String(e)));
      ctx.log(why === null ? `https://${fqdnOf(s, ctx.o.domain)} is live` : `not live yet: ${why}; would wait up to ${minutes(ctx.o.waitMs)}`);
    }
    return 'dry run';
  }
  await ctx.poll(`DNS, TLS and /healthz of ${services.map((s) => fqdnOf(s, ctx.o.domain)).join(', ')}`, async () => {
    for (const s of services) {
      const why = await live(s);
      if (why !== null) return null;
    }
    return true;
  });
  for (const s of services) ctx.log(`https://${fqdnOf(s, ctx.o.domain)}/healthz: 200`);
  return `${services.length} services live over HTTPS`;
}

/** Makes the non-secret variables of `s` equal `desired` (never deletes; secrets are not touched). */
async function syncVariables(ctx: Ctx, s: RailwayService, desired: Readonly<Record<string, string>>): Promise<number> {
  const keep = new Set(Object.keys(desired));
  const current = await ctx.d.railway.variables(s.name, ctx.dry ? new Set() : keep);
  const missing = Object.keys(desired).filter((k) => !current.has(k));
  const changed = ctx.dry ? [] : Object.keys(desired).filter((k) => current.has(k) && current.get(k) !== desired[k]);
  const known = new Set([...keep, ...s.secrets.map((v) => v.name), ...Object.keys(s.env), ...Object.keys(s.envAfterAgents ?? {})]);
  const extra = [...current.keys()].filter((k) => !known.has(k) && !k.startsWith('RAILWAY_'));
  if (extra.length > 0) ctx.log(`${s.name}: not in the topology, left as is: ${extra.join(', ')}`);
  const set = [...missing, ...changed];
  if (set.length === 0) {
    ctx.log(`${s.name}: all ${keep.size} variables ${ctx.dry ? 'present (a dry run reads names only; --execute compares values)' : 'match the topology'}`);
    return 0;
  }
  const label = [missing.length > 0 ? `add ${missing.join(', ')}` : '', changed.length > 0 ? `update ${changed.join(', ')}` : ''].filter(Boolean).join('; ');
  await ctx.act(`set on ${s.name} (railway variable set ... --skip-deploys): ${label}`, () =>
    ctx.d.railway.setVariables(s.name, Object.fromEntries(set.map((k) => [k, desired[k] as string]))),
  );
  return set.length;
}

const baseVariables = (s: RailwayService): Record<string, string> => ({ RAILWAY_DOCKERFILE_PATH: s.dockerfile, ...s.env });

/** Uploads a git archive of HEAD to each service that has no domain-day deployment of this phase yet, and waits for them. */
async function deployServices(ctx: Ctx, services: readonly RailwayService[], phase: Phase, createdLater: boolean): Promise<string> {
  const { railway, git } = ctx.d;
  const rank = PHASES.indexOf(phase);
  const project = await railway.project();
  const commit = await git.head();
  const message = deploymentMessage(ctx.o.domain, phase, commit);
  const todo: RailwayService[] = [];
  const waiting: string[] = [];
  for (const s of services) {
    const st = service(project, s.name);
    if (st === undefined) {
      if (ctx.dry && createdLater) ctx.log(`would upload a git archive of HEAD (${commit.slice(0, 12)}) to ${s.name} once services-2 has created it (railway up --detach --message "${message}")`);
      else ctx.block(`service ${s.name} does not exist on Railway`);
      continue;
    }
    const latest = st.latestDeployment;
    if (latest !== null && phaseOf(latest.message, ctx.o.domain) >= rank) {
      if (latest.status === 'SUCCESS') {
        ctx.log(`${s.name}: already deployed ("${latest.message ?? ''}")`);
        continue;
      }
      if (IN_PROGRESS.has(latest.status)) {
        ctx.log(`${s.name}: deployment ${latest.id} is ${latest.status}`);
        waiting.push(s.name);
        continue;
      }
    }
    todo.push(s);
  }
  if (todo.length > 0) {
    const dirty = await git.dirty(['.']);
    if (dirty.length > 0) ctx.log(`note: ${dirty.length} uncommitted paths are not deployed (the archive is HEAD ${commit.slice(0, 12)})`);
    if (ctx.dry) {
      for (const s of todo) ctx.log(`would upload a git archive of HEAD (${commit.slice(0, 12)}) to ${s.name} (railway up --detach --service ${s.name} --message "${message}")`);
    } else {
      const archive = await git.archive(commit);
      try {
        for (const s of todo) await ctx.act(`upload the archive of ${commit.slice(0, 12)} to ${s.name} (railway up --detach)`, () => railway.deploy(s.name, archive.dir, message));
      } finally {
        await archive.dispose();
      }
    }
  }
  if (ctx.dry) return 'dry run';
  const names = [...todo.map((s) => s.name), ...waiting];
  if (names.length === 0) return `${services.length} services already deployed`;
  await ctx.poll(
    `the deployments of ${names.join(', ')}`,
    async () => {
      const now = await railway.project();
      for (const n of names) {
        const latest = service(now, n)?.latestDeployment ?? null;
        if (latest === null || phaseOf(latest.message, ctx.o.domain) < rank) return null;
        if (FAILED.has(latest.status)) throw new Error(`${n}: deployment ${latest.id} ${latest.status}; see railway logs --service ${n} --deployment`);
        if (latest.status !== 'SUCCESS') return null;
      }
      return true;
    },
    ctx.o.deployTimeoutMs,
  );
  for (const n of names) ctx.log(`${n}: SUCCESS`);
  return `${names.length} deployed from ${commit.slice(0, 12)}`;
}

function reachedHosting(p: AgentProgress | null | undefined): boolean {
  return (
    p != null &&
    p.tokenId !== null &&
    p.cardSha256 !== null &&
    p.steps.register === 'done' &&
    p.steps.setAgentWallet === 'done' &&
    p.steps.sessionKey === 'done' &&
    (p.steps.badge === 'pending_hosting' || p.steps.badge === 'done')
  );
}

function complete(p: AgentProgress | null | undefined): boolean {
  if (!reachedHosting(p) || p == null || p.steps.badge !== 'done') return false;
  if (p.role === 'seller') return p.steps.role === 'done';
  if (p.role === 'buyer') return p.steps.role === 'awaiting_owner' || p.steps.role === 'done';
  return true;
}

const describeProgress = (slug: AgentSlug, p: AgentProgress | null | undefined): string =>
  p == null ? `${slug}: no plan` : `${slug}: ${Object.entries(p.steps).map(([k, v]) => `${k} ${v}`).join(', ')}`;

async function runRegistrar(ctx: Ctx, what: string): Promise<void> {
  await ctx.act(what, async () => {
    const code = await ctx.d.registrar.run(ctx.o.domain);
    if (code !== 0) throw new Error(`register-agents.ts --execute exited ${code}; its plans in ~/.opentab/onboard/plans say where it stopped`);
  });
}

/** Cards committed at HEAD: every agent's pinned card, with the same bytes. */
async function uncommittedCards(ctx: Ctx, regs: ReadonlyMap<AgentSlug, Registration>): Promise<string[]> {
  const missing: string[] = [];
  for (const [slug, r] of regs) {
    const rel = `infra/cards/${agentRole(slug)}/${r.cardSha256}.json`;
    if ((await ctx.d.git.committedSha256(rel)) !== r.cardSha256) missing.push(rel);
  }
  return missing;
}

// ---------------------------------------------------------------------------------------------
// The steps

export const STEPS: readonly StepDef[] = [
  {
    id: 'preflight',
    part: '-',
    title: 'Railway project, environment and the first tier',
    estimate: 'under 1 min',
    always: true,
    async run(ctx) {
      const project = await ctx.d.railway.project();
      ctx.log(`Railway project ${project.project.name} (${project.project.id}), environment ${project.environment.name}`);
      if (project.project.name !== 'opentab') ctx.block(`the Railway CLI is linked to project ${project.project.name}, not opentab (railway link)`);
      for (const s of [...FIRST.map((x) => x.name), 'Postgres']) {
        const st = service(project, s);
        if (st === undefined) ctx.block(`service ${s} does not exist`);
        else ctx.log(`${s}: ${st.latestDeployment?.status ?? 'never deployed'}${st.latestDeployment?.message ? ` ("${st.latestDeployment.message}")` : ''}`);
      }
      const existing = SECOND.filter((s) => service(project, s.name) !== undefined).map((s) => s.name);
      ctx.log(`second tier on Railway: ${existing.length === 0 ? 'none yet' : existing.join(', ')}`);
      return null;
    },
  },
  {
    id: 'dns',
    part: 'a',
    title: 'The domain resolves; which DNS provider serves it',
    estimate: 'seconds',
    async run(ctx) {
      const { dns } = ctx.d;
      const ns = await dns.ns(ctx.o.domain);
      const soa = await dns.soa(ctx.o.domain);
      if (ns.length === 0) {
        const reason = `${ctx.o.domain} does not resolve (no NS records): register it, wait for its name servers, then run again`;
        if (ctx.dry) ctx.block(reason);
        else throw new StepWait(reason);
      } else {
        ctx.log(`NS ${ns.join(', ')}`);
        if (soa !== null) ctx.log(`SOA ${soa.nsname} ${soa.hostmaster} serial ${soa.serial}`);
      }
      const provider = detectDnsProvider(ns);
      ctx.state.data.dnsProvider = provider;
      const chosen = ctx.o.records === 'auto' ? (provider === 'vercel' && ctx.d.records.vercel !== null ? 'vercel' : 'manual') : ctx.o.records;
      if (chosen === 'vercel' && ctx.d.records.vercel === null) ctx.block('--records vercel needs VERCEL_TOKEN in the environment');
      if (ctx.o.records === 'auto' && provider === 'vercel' && ctx.d.records.vercel === null) ctx.log('the name servers are Vercel\'s; set VERCEL_TOKEN to create the records through its API (otherwise you add them)');
      ctx.state.data.recordsProvider = chosen;
      ctx.log(`DNS provider: ${provider}; records: ${chosen === 'manual' ? 'manual (printed, then polled until they resolve)' : 'Vercel REST API'}`);
      return `${provider}, records ${chosen}`;
    },
  },
  {
    id: 'domains-1',
    part: 'b',
    title: 'Attach app, index, pay and verify to the first tier',
    estimate: '1 min',
    run: (ctx) => attachDomains(ctx, FIRST_PUBLIC, false),
  },
  {
    id: 'dns-1',
    part: 'b',
    title: "Put the first tier's CNAME and TXT records at the DNS provider",
    estimate: '1–5 min with an API; minutes to hours by hand (TTL)',
    run: (ctx) => ensureRecords(ctx, FIRST_PUBLIC),
  },
  {
    id: 'live-1',
    part: 'c',
    title: 'Wait for DNS and TLS; /healthz over HTTPS',
    estimate: '5–60 min (Railway issues the certificate after DNS)',
    run: (ctx) => waitLive(ctx, FIRST_PUBLIC, null),
  },
  {
    id: 'public-domain',
    part: 'd',
    title: 'PUBLIC_DOMAIN equals the domain',
    estimate: 'seconds',
    async run(ctx) {
      if (ctx.dry) {
        ctx.log(`would confirm the shared variable PUBLIC_DOMAIN is ${ctx.o.domain} (a dry run reads variable names only)`);
        return null;
      }
      const value = await ctx.d.railway.sharedVariable('PUBLIC_DOMAIN');
      if (value !== ctx.o.domain) {
        throw new Error(`the shared variable PUBLIC_DOMAIN is ${value === null ? 'unset' : `"${value}"`}, not ${ctx.o.domain}: set it (Project Settings > Shared Variables) and run again`);
      }
      ctx.log(`PUBLIC_DOMAIN = ${value}`);
      return value;
    },
  },
  {
    id: 'vars-1',
    part: 'd',
    title: "The first tier's variables equal the topology",
    estimate: 'under 1 min',
    async run(ctx) {
      let n = 0;
      for (const s of FIRST) n += await syncVariables(ctx, s, baseVariables(s));
      return `${n} variables set`;
    },
  },
  {
    id: 'deploy-1',
    part: 'd',
    title: 'Redeploy the first tier from a git archive of HEAD',
    estimate: '5–10 min (five builds of 20–45 s, deploys of 30–90 s)',
    async run(ctx) {
      const note = await deployServices(ctx, FIRST, 'first-tier', false);
      if (!ctx.dry) await waitLive(ctx, FIRST_PUBLIC, null);
      return note;
    },
  },
  {
    id: 'register-1',
    part: 'e',
    title: 'register-agents.ts --execute up to pending_hosting',
    estimate: '10–20 min (about four transactions per agent, seven agents, one at a time)',
    async run(ctx) {
      const progress = await ctx.progress(true);
      const behind = AGENT_SLUGS.filter((slug) => !reachedHosting(progress.get(slug)));
      if (behind.length === 0) {
        await ctx.registrations();
        ctx.log('every agent is registered with its card pinned');
        return 'already at pending_hosting or later';
      }
      for (const p of await ctx.d.registrar.preflight()) ctx.block(p);
      const owners = new Map(AGENTS.filter((a) => behind.includes(a.slug)).map((a) => [a.owner, AGENT_ACCOUNTS[a.owner]]));
      for (const [name, address] of owners) {
        const balance = await ctx.d.chain.balance(address);
        if (balance < MIN_OWNER_BALANCE) ctx.block(`${name} (${address}) holds ${ccd(balance)} CCD; its agents' onboarding needs at least ${ccd(MIN_OWNER_BALANCE)} CCD. ${FAUCET_HINT}`);
        else ctx.log(`${name} holds ${ccd(balance)} CCD`);
      }
      await runRegistrar(ctx, `run register-agents.ts --domain ${ctx.o.domain} --execute for ${behind.join(', ')} (register, setAgentWallet, session key, setAgentURI; stops at pending_hosting)`);
      if (ctx.dry) return null;
      const after = await ctx.progress(true);
      const still = AGENT_SLUGS.filter((slug) => !reachedHosting(after.get(slug)));
      if (still.length > 0) throw new Error(`not at pending_hosting: ${still.map((s) => describeProgress(s, after.get(s))).join('; ')}`);
      const regs = await ctx.registrations();
      return [...regs].map(([slug, r]) => `${slug} ${r.tokenId}`).join(', ');
    },
  },
  {
    id: 'cards',
    part: 'e',
    title: 'Copy the cards to infra/cards/<role>/; the variables they fill',
    estimate: 'seconds',
    async run(ctx) {
      const regs = await ctx.registrations(true);
      if (regs.size < AGENT_SLUGS.length) {
        if (!ctx.dry) throw new Error(`no token id or pinned card for ${AGENT_SLUGS.filter((s) => !regs.has(s)).join(', ')}`);
        ctx.log('would copy each agent\'s cards from ~/.opentab/onboard/cards/<agent>/ to infra/cards/<role>/ (both Lapse agents to lapse/)');
        for (const s of SERVICES) {
          for (const i of registrationInputs(s.env)) ctx.log(`would fill ${s.name}.${i.key} with the ${i.field} of ${i.slug}`);
        }
        return null;
      }
      let copied = 0;
      for (const slug of AGENT_SLUGS) {
        const reg = regs.get(slug) as Registration;
        const src = ctx.d.registrar.cardsDir(slug);
        const names = (await fsp.readdir(src)).filter((n) => /^[0-9a-f]{64}\.json$/.test(n)).sort();
        if (!names.includes(`${reg.cardSha256}.json`)) throw new Error(`${src} has no ${reg.cardSha256}.json, the card ${slug} pinned`);
        const dir = path.join(ctx.d.repoRoot, 'infra', 'cards', agentRole(slug));
        for (const name of names) {
          const bytes = await fsp.readFile(path.join(src, name));
          if (`${sha256Hex(bytes)}.json` !== name) throw new Error(`${path.join(src, name)} does not hash to its name`);
          const target = path.join(dir, name);
          const existing = await fsp.readFile(target).catch(() => null);
          if (existing !== null && Buffer.compare(existing, bytes) === 0) continue;
          await ctx.act(`copy ${slug}'s card ${name} to infra/cards/${agentRole(slug)}/`, async () => {
            await fsp.mkdir(dir, { recursive: true });
            await fsp.writeFile(target, bytes);
          });
          copied++;
        }
      }
      ctx.log('the variables the registrations fill (set by vars-2):');
      for (const s of SERVICES) {
        const inputs = registrationInputs(s.env);
        if (inputs.length === 0) continue;
        const resolved = resolveRegistrations(s.env, regs);
        for (const key of new Set(inputs.map((i) => i.key))) ctx.log(`  ${s.name}.${key}=${resolved.env[key] ?? ''}`);
        for (const key of resolved.pending) ctx.log(`  ${s.name}.${key}: set after the owner opens the line`);
      }
      return `${copied} cards copied`;
    },
  },
  {
    id: 'cards-committed',
    part: 'e',
    title: 'The pinned cards are committed (deploys are git archives of HEAD)',
    estimate: '1 min (a commit and a push by you)',
    async run(ctx) {
      const regs = await ctx.registrations();
      if (regs.size < AGENT_SLUGS.length) {
        if (!ctx.dry) throw new Error('the agents are not registered yet');
        ctx.log('would stop until the pinned cards in infra/cards/ are committed: git add infra/cards && git commit && git push');
        return null;
      }
      const missing = await uncommittedCards(ctx, regs);
      if (missing.length === 0) return 'committed';
      const reason = `commit the pinned cards, which every agent serves from its image: git add infra/cards && git commit -m "Pin agent cards for ${ctx.o.domain}" && git push; then run again (not at HEAD: ${missing.join(', ')})`;
      if (ctx.dry) {
        ctx.log(`would stop here: ${reason}`);
        return null;
      }
      throw new StepWait(reason);
    },
  },
  {
    id: 'services-2',
    part: 'f',
    title: 'Create the second tier: services, health checks, volumes',
    estimate: '1–2 min',
    async run(ctx) {
      const { railway } = ctx.d;
      let project = await railway.project();
      for (const s of SECOND) {
        if (service(project, s.name) === undefined) await ctx.act(`create service ${s.name} (railway add --service ${s.name})`, () => railway.createService(s.name));
      }
      if (!ctx.dry) project = await railway.project();
      for (const s of SECOND) {
        const st = service(project, s.name);
        const want = { healthcheckPath: s.healthcheckPath, restartPolicyType: 'ON_FAILURE' };
        const have = st === undefined ? null : await railway.serviceSettings(s.name);
        if (have === null || have.healthcheckPath !== want.healthcheckPath || have.restartPolicyType !== want.restartPolicyType) {
          await ctx.act(`set ${s.name}'s health check path ${want.healthcheckPath ?? '(none)'} and restart policy ${want.restartPolicyType}`, () => railway.configureService(s.name, want));
        }
        if (s.volume !== null && st?.volumes.includes(s.volume) !== true) {
          await ctx.act(`add a volume at ${s.volume} to ${s.name} (railway volume --service ${s.name} add --mount-path ${s.volume})`, () => railway.addVolume(s.name, s.volume as string));
        }
      }
      return `${SECOND.length} services`;
    },
  },
  {
    id: 'vars-2',
    part: 'f',
    title: "The second tier's variables, filled from the registrations",
    estimate: 'under 1 min',
    async run(ctx) {
      const regs = await ctx.registrations();
      const project = await ctx.d.railway.project();
      let n = 0;
      for (const s of SECOND) {
        if (regs.size < AGENT_SLUGS.length || service(project, s.name) === undefined) {
          if (!ctx.dry) throw new Error(`${s.name}: ${service(project, s.name) === undefined ? 'no such service' : 'the agents are not registered yet'}`);
          const inputs = registrationInputs(s.env).length;
          ctx.log(`would set ${Object.keys(baseVariables(s)).length} variables on ${s.name}${inputs > 0 ? ` (${inputs} filled from the registrations)` : ''}`);
          continue;
        }
        const resolved = resolveRegistrations(baseVariables(s), regs);
        n += await syncVariables(ctx, s, resolved.env);
        for (const k of resolved.pending) ctx.log(`${s.name}.${k}: left unset until the owner opens the line`);
        for (const v of s.secrets) {
          if (v.source.kind === 'manual') ctx.log(`${s.name}.${v.name}: set by hand${v.required ? '' : ' (optional)'}: ${v.source.how}`);
        }
      }
      return `${n} variables set`;
    },
  },
  {
    id: 'secrets-2',
    part: 'f',
    title: "The second tier's secrets (railway-secrets.ts per service)",
    estimate: '1 min',
    async run(ctx) {
      const project = await ctx.d.railway.project();
      const regs = await ctx.registrations();
      let n = 0;
      for (const s of SECOND) {
        const check = await ctx.d.secrets.check(s.name);
        for (const p of check.problems) ctx.block(p);
        // keyd's session keys are created by register-agents.ts (register-1); afterwards a missing one is a problem.
        const later = ctx.dry && regs.size < AGENT_SLUGS.length ? check.pending : [];
        for (const name of check.pending) if (!later.includes(name)) ctx.block(`${s.name}.${name}: its keyd key file is missing`);
        if (service(project, s.name) === undefined) {
          if (!ctx.dry) throw new Error(`${s.name}: no such service`);
          const names = [...check.names, ...later.map((n) => `${n} (its key is created by register-agents.ts)`)];
          ctx.log(`would set ${names.join(', ') || 'no secret'} on ${s.name} with railway-secrets.ts --service ${s.name} once it exists`);
          continue;
        }
        const current = await ctx.d.railway.variables(s.name, new Set());
        const missing = check.names.filter((x) => !current.has(x));
        if (missing.length === 0) {
          ctx.log(`${s.name}: ${check.names.length === 0 ? 'no secret' : `${check.names.join(', ')} already set (to rotate: railway-secrets.ts --service ${s.name})`}`);
          continue;
        }
        await ctx.act(`set ${s.name}'s secrets with railway-secrets.ts --service ${s.name} (${check.names.join(', ')}; values on the CLI's stdin)`, () => ctx.d.secrets.set(s.name));
        n++;
      }
      return `${n} services given secrets`;
    },
  },
  {
    id: 'domains-2',
    part: 'f',
    title: 'Attach meter, notary, scout, bureau and lapse',
    estimate: '1 min',
    run: (ctx) => attachDomains(ctx, PUBLIC_AGENT_SERVICES, true),
  },
  {
    id: 'dns-2',
    part: 'f',
    title: "Put the agents' CNAME and TXT records at the DNS provider",
    estimate: '1–5 min with an API; minutes to hours by hand',
    run: (ctx) => ensureRecords(ctx, PUBLIC_AGENT_SERVICES),
  },
  {
    id: 'deploy-agents',
    part: 'f',
    title: 'Deploy Meter, Notary, Scout, the Bureau and Lapse from a git archive of HEAD',
    estimate: '5–10 min',
    async run(ctx) {
      const regs = await ctx.registrations();
      if (!ctx.dry) {
        if (regs.size < AGENT_SLUGS.length) throw new Error(`no token id or pinned card for ${AGENT_SLUGS.filter((s) => !regs.has(s)).join(', ')}`);
        const missing = await uncommittedCards(ctx, regs);
        if (missing.length > 0) throw new StepWait(`the pinned cards are not at HEAD: ${missing.join(', ')}`);
      }
      return deployServices(ctx, AGENT_SERVICES, 'agents', true);
    },
  },
  {
    id: 'live-2',
    part: 'f',
    title: "Wait for the agents' DNS, TLS, /healthz and pinned cards",
    estimate: '5–60 min',
    async run(ctx) {
      const regs = await ctx.registrations();
      if (!ctx.dry && regs.size < AGENT_SLUGS.length) throw new Error(`no token id or pinned card for ${AGENT_SLUGS.filter((s) => !regs.has(s)).join(', ')}`);
      return waitLive(ctx, PUBLIC_AGENT_SERVICES, regs.size === AGENT_SLUGS.length ? regs : null);
    },
  },
  {
    id: 'register-2',
    part: 'f',
    title: 'register-agents.ts --execute again: badges, registerSeller, consent URLs',
    estimate: '3–8 min',
    async run(ctx) {
      const progress = await ctx.progress(true);
      const open = AGENT_SLUGS.filter((slug) => !complete(progress.get(slug)));
      if (open.length > 0) {
        await runRegistrar(ctx, `run register-agents.ts --domain ${ctx.o.domain} --execute again for ${open.join(', ')} (badge checks, registerSeller for the sellers, consent URLs for the buyers)`);
        if (ctx.dry) return null;
        const after = await ctx.progress(true);
        const still = AGENT_SLUGS.filter((slug) => !complete(after.get(slug)));
        if (still.length > 0) throw new Error(`not finished: ${still.map((s) => describeProgress(s, after.get(s))).join('; ')}`);
      }
      for (const [slug, p] of await ctx.progress()) if (p?.consentUrl != null) ctx.log(`${slug}: its owner opens the line at ${p.consentUrl}`);
      return 'badges valid; sellers registered';
    },
  },
  {
    id: 'deploy-gates',
    part: 'f',
    title: 'Deploy tab-gate-meter and tab-gate-notary (their sellers are registered now)',
    estimate: '3–5 min',
    run: (ctx) => deployServices(ctx, GATES, 'tab-gates', true),
  },
  {
    id: 'indexer-gates',
    part: 'f',
    title: "The indexer's TAB_GATE_URLS, then redeploy it",
    estimate: '2–3 min',
    async run(ctx) {
      await syncVariables(ctx, INDEXER, { ...baseVariables(INDEXER), ...INDEXER.envAfterAgents });
      const note = await deployServices(ctx, [INDEXER], 'indexer-tab-gates', false);
      if (!ctx.dry) await waitLive(ctx, [INDEXER], null);
      return note;
    },
  },
  {
    id: 'badges',
    part: 'g',
    title: "Every agent's badge at the hosted check-badge (testnet)",
    estimate: 'under 1 min',
    async run(ctx) {
      const progress = await ctx.progress(true);
      const rows: string[][] = [];
      const invalid: string[] = [];
      for (const slug of AGENT_SLUGS) {
        const p = progress.get(slug);
        if (p?.tokenId == null) {
          if (!ctx.dry) throw new Error(`${slug} has no token id`);
          ctx.log(`would check ${slug}'s badge at https://agent-registry-mcp.concordium.com/v1/check-badge/<badge>?network=testnet`);
          continue;
        }
        const v = await ctx.d.badges.check(p.tokenId);
        if (!v.valid) invalid.push(`${slug} (${v.issues.join('; ') || 'badge_valid false'})`);
        rows.push([slug, p.tokenId, v.valid ? 'valid' : 'INVALID', explorerAgentToken(TESTNET_CIS8004, BigInt(p.tokenId)), p.registerTx === null ? '' : explorerTx(p.registerTx)]);
      }
      if (rows.length > 0) {
        ctx.log('| Agent | Token | Badge | CCDExplorer (token) | register |');
        ctx.log('|---|---|---|---|---|');
        for (const r of rows) ctx.log(`| ${r.join(' | ')} |`);
      }
      if (invalid.length > 0) {
        const reason = `badge not valid at the hosted check-badge: ${invalid.join(', ')}`;
        if (ctx.dry) ctx.block(reason);
        else throw new StepWait(`${reason}; the hosted service may lag, run again`);
      }
      return rows.length === 0 ? null : `${rows.length} badges valid`;
    },
  },
];

export const STEP_IDS = STEPS.map((s) => s.id);

/** Who serves DNS for a domain, from its name servers. */
export function detectDnsProvider(ns: readonly string[]): string {
  const all = ns.map((n) => n.toLowerCase().replace(/\.$/, ''));
  const has = (re: RegExp): boolean => all.some((n) => re.test(n));
  if (all.length === 0) return 'none';
  if (has(/(^|\.)vercel-dns\.com$/)) return 'vercel';
  if (has(/(^|\.)ns\.cloudflare\.com$/)) return 'cloudflare';
  if (has(/railway/)) return 'railway';
  if (has(/(^|\.)registrar-servers\.com$/)) return 'namecheap';
  if (has(/awsdns/)) return 'route53';
  if (has(/(^|\.)domaincontrol\.com$/)) return 'godaddy';
  if (has(/(^|\.)googledomains\.com$/) || has(/(^|\.)ns-cloud-[a-z0-9]+\.googledomains\.com$/)) return 'google';
  if (has(/(^|\.)dnsimple(-edge)?\.(com|net|org|info)$/)) return 'dnsimple';
  if (has(/(^|\.)porkbun\.com$/)) return 'porkbun';
  if (has(/(^|\.)name\.com$/)) return 'name.com';
  if (has(/(^|\.)gandi\.net$/)) return 'gandi';
  if (has(/(^|\.)nsone\.net$/)) return 'ns1';
  if (has(/(^|\.)digitalocean\.com$/)) return 'digitalocean';
  if (has(/(^|\.)azure-dns\./)) return 'azure';
  return `other (${all[0] ?? ''})`;
}

/** Runs the steps in order from the state file; see {@link RunResult} for the exit codes. */
export async function runDomainDay(o: DomainDayOptions, d: DomainDayDeps): Promise<RunResult> {
  if (o.from !== null && !STEP_IDS.includes(o.from)) throw new Error(`--from: unknown step ${o.from}; steps: ${STEP_IDS.join(', ')}`);
  const loaded = await d.state.load();
  if (loaded !== null && loaded.domain !== o.domain) throw new Error(`the state file is for ${loaded.domain}, not ${o.domain}`);
  const state = loaded ?? freshState(o.domain, new Date(d.clock.now()));
  const ctx = new Ctx(o, d, state);
  d.log(`domain day for ${o.domain}: ${o.execute ? 'EXECUTE' : 'dry run (nothing is set, sent or written; --execute acts)'}`);
  let forcing = false;
  for (const [i, step] of STEPS.entries()) {
    if (o.from === step.id) forcing = true;
    const prev = state.steps[step.id];
    d.log(`[${i + 1}/${STEPS.length}] ${step.id} (${step.part}): ${step.title} (${step.estimate})`);
    if (step.always !== true && prev?.status === 'done' && !forcing) {
      d.log(`  done ${prev.at}${prev.note === null ? '' : `: ${prev.note}`}`);
      continue;
    }
    try {
      const note = await step.run(ctx);
      if (o.execute) {
        state.steps[step.id] = { status: 'done', at: new Date(d.clock.now()).toISOString(), note };
        state.updatedAt = new Date(d.clock.now()).toISOString();
        await d.state.save(state);
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      if (!o.execute) {
        ctx.blockers.push(`${step.id}: ${message}`);
        d.log(`  BLOCKED: ${message}`);
        continue;
      }
      const waiting = e instanceof StepWait;
      state.steps[step.id] = { status: waiting ? 'waiting' : 'failed', at: new Date(d.clock.now()).toISOString(), note: message };
      state.updatedAt = new Date(d.clock.now()).toISOString();
      await d.state.save(state);
      d.log(`  ${waiting ? 'WAITING' : 'FAILED'}: ${message}`);
      d.log(waiting ? 'Run the same command again once that is done; finished steps are not repeated.' : 'Fix the cause and run the same command again; it resumes at this step.');
      return { status: waiting ? 'waiting' : 'failed', exitCode: waiting ? 3 : 1, blockers: [], step: step.id };
    }
  }
  if (!o.execute) {
    d.log('');
    d.log(`dry run: nothing was set on Railway, at the DNS provider or on chain, and nothing was written. Blockers: ${ctx.blockers.length === 0 ? 'none' : ''}`);
    for (const b of ctx.blockers) d.log(`  - ${b}`);
    return { status: 'dry-run', exitCode: ctx.blockers.length === 0 ? 0 : 1, blockers: ctx.blockers, step: null };
  }
  d.log('');
  d.log(`domain day for ${o.domain} is complete. Left for a person:`);
  d.log('  - each buyer owner opens its line at the consent URL above; then set LINE_ID on scout and lapse and redeploy them');
  d.log('  - ANTHROPIC_API_KEY=${{shared.ANTHROPIC_API_KEY}} on scout, meter, notary and lapse (infra/railway/README.md); OPERATOR_TOKEN on bureau if wanted');
  d.log('  - optional: the indexer\'s daily anchor (railway-secrets.ts --service indexer --opt-in indexer.SECRET_FILE__ANCHOR_KEY_FILE, then redeploy the indexer)');
  return { status: 'complete', exitCode: 0, blockers: [], step: null };
}
