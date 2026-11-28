/**
 * scripts/deploy/domain-day: the orchestration against in-memory fakes of Railway, DNS, the DNS
 * provider, HTTP, git, register-agents.ts, railway-secrets.ts and the hosted check-badge (no
 * network, no Railway, no chain), plus the real adapters' parsing and argument building with fake
 * runners. Every value here is synthetic.
 */
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { detectDnsProvider, type DomainDayDeps, type DomainDayOptions, runDomainDay, type RunResult, STEP_IDS, type StepId } from '../../scripts/deploy/domain-day/orchestrator.js';
import type {
  AgentProgress,
  Badges,
  Chain,
  Clock,
  Dns,
  DnsRecord,
  DnsRecordsProvider,
  DomainStatus,
  Git,
  Http,
  HttpResult,
  ProjectState,
  Railway,
  Registrar,
  Secrets,
  ServiceSettings,
} from '../../scripts/deploy/domain-day/ports.js';
import { type CliRunner, parseDomain, parseStatus, RailwayCli } from '../../scripts/deploy/domain-day/railway.js';
import { ManualRecords, VercelRecords, type FetchLike } from '../../scripts/deploy/domain-day/dns.js';
import { acquireLock, FileStateStore, freshState, MemoryStateStore } from '../../scripts/deploy/domain-day/state.js';
import { GitCli, RailwaySecretsScript } from '../../scripts/deploy/domain-day/adapters.js';
import { spawnSync } from 'node:child_process';
import { chmod, stat } from 'node:fs/promises';
import { AGENT_SLUGS, type AgentSlug, agentRole, FIRST_TIER, type RailwayService, SERVICES } from '../railway/topology.js';

const D = 'opentab.example';
const sha = (b: string | Uint8Array): string => createHash('sha256').update(b).digest('hex');
const base = (s: RailwayService): Record<string, string> => ({ RAILWAY_DOCKERFILE_PATH: s.dockerfile, ...s.env });
const ROLE: Record<AgentSlug, AgentProgress['role']> = { scout: 'buyer', meter: 'seller', notary: 'seller', bureau: 'operator', 'lapse-1': 'buyer', 'lapse-2': 'buyer', 'lapse-3': 'buyer' };

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

interface FService {
  id: string;
  domains: Map<string, number>;
  volumes: string[];
  vars: Map<string, string>;
  deployments: { id: string; status: string; final: string; message: string | null; reads?: number }[];
  settings: ServiceSettings;
}

/** Everything the fakes share: Railway's services, the DNS zone, the git HEAD, the plans. */
class World {
  readonly services = new Map<string, FService>();
  readonly shared = new Map<string, string>([['PUBLIC_DOMAIN', D], ['BUREAU', '<13064,0>']]);
  readonly zone = new Map<string, { cname?: string; txt: string[] }>();
  readonly plans = new Map<AgentSlug, AgentProgress>();
  /** Changes, in order: what a run did. */
  readonly calls: string[] = [];
  ns = ['ns1.vercel-dns.com', 'ns2.vercel-dns.com'];
  head = 'a'.repeat(40);
  readonly committed = new Map<string, string>();
  autoCommit = false;
  step = '';
  stepIndex = 0;
  readonly perStep = new Map<string, number>();
  /** The port calls of each step, by name, in order. */
  readonly opsByStep = new Map<string, string[]>();
  /** The 1-based indices, among a step's port calls, of the calls that change something. */
  readonly changesByStep = new Map<string, number[]>();
  /** Fails that call before it takes effect. */
  failAt: { step: string; index: number } | null = null;
  /** Lets that change take effect, then fails its call (the answer was lost): see `answered`. */
  loseAt: { step: string; index: number } | null = null;
  #lost: string | null = null;
  archives = 0;
  disposed = 0;
  #ids = 0;

  readonly repoRoot: string;
  readonly cardsSrc: string;

  constructor(repoRoot: string, cardsSrc: string) {
    this.repoRoot = repoRoot;
    this.cardsSrc = cardsSrc;
    for (const s of SERVICES.filter((x) => FIRST_TIER.includes(x.name))) {
      const vars = new Map(Object.entries(base(s)));
      if (s.name === 'indexer') vars.delete('ANCHOR_ACCOUNT'); // added to the topology since the staging deploy
      for (const v of s.secrets) if (v.source.kind !== 'manual' && v.optIn !== true) vars.set(v.name, 'SECRET');
      this.addService(s.name, vars, s.volume === null ? [] : [s.volume], { healthcheckPath: s.healthcheckPath, restartPolicyType: 'ON_FAILURE' });
      this.services.get(s.name)?.deployments.push({ id: 'dep-0', status: 'SUCCESS', final: 'SUCCESS', message: 'staging: HEAD 703bb86 snapshot' });
    }
    this.addService('Postgres', new Map(), ['/var/lib/postgresql/data'], { healthcheckPath: null, restartPolicyType: 'ON_FAILURE' });
  }

  addService(name: string, vars = new Map<string, string>(), volumes: string[] = [], settings: ServiceSettings = { healthcheckPath: null, restartPolicyType: null }): void {
    this.services.set(name, { id: `svc-${++this.#ids}`, domains: new Map(), volumes, vars, deployments: [], settings });
  }

  /** Every port call goes through here: it counts calls per step and injects the failure asked for. */
  op(name: string, detail = '', change = false): void {
    this.stepIndex++;
    this.perStep.set(this.step, (this.perStep.get(this.step) ?? 0) + 1);
    this.opsByStep.set(this.step, [...(this.opsByStep.get(this.step) ?? []), name]);
    if (change) this.changesByStep.set(this.step, [...(this.changesByStep.get(this.step) ?? []), this.stepIndex]);
    if (this.failAt !== null && this.failAt.step === this.step && this.failAt.index === this.stepIndex) {
      this.failAt = null;
      throw new Error(`injected failure in ${this.step} at ${name}`);
    }
    if (change && this.loseAt !== null && this.loseAt.step === this.step && this.loseAt.index === this.stepIndex) {
      this.loseAt = null;
      this.#lost = name;
    }
    if (change) this.calls.push(`${name}${detail === '' ? '' : ` ${detail}`}`);
  }

  /** Called by each change once it took effect: fails it when `loseAt` chose it. */
  answered(): void {
    const name = this.#lost;
    if (name === null) return;
    this.#lost = null;
    throw new Error(`injected: ${name} in ${this.step} took effect, but its answer was lost`);
  }

  log = (line: string): void => {
    const m = /^\[\d+\/\d+\] (\S+)/.exec(line);
    if (m !== null) {
      this.step = m[1] ?? '';
      this.stepIndex = 0;
    }
    this.lines.push(line);
  };
  readonly lines: string[] = [];

  svc(name: string): FService {
    const s = this.services.get(name);
    if (s === undefined) throw new Error(`no service ${name}`);
    return s;
  }

  resolves(r: DnsRecord): boolean {
    const z = this.zone.get(r.name);
    return r.type === 'CNAME' ? z?.cname === r.value : (z?.txt.includes(r.value) ?? false);
  }

  records(service: string, fqdn: string): DnsRecord[] {
    const label = fqdn.slice(0, -D.length - 1);
    return [
      { type: 'CNAME', name: fqdn, value: `${service}-x1.up.railway.app` },
      { type: 'TXT', name: `_railway-verify.${label}.${D}`, value: `railway-verify=${service}` },
    ];
  }

  verified(service: string, fqdn: string): boolean {
    return this.records(service, fqdn).every((r) => this.resolves(r));
  }

  committedSha(file: string): string | null {
    return this.committed.get(file) ?? null;
  }

  /** `git add infra/cards && git commit`: a new HEAD with the cards in it. */
  async commit(): Promise<void> {
    const root = path.join(this.repoRoot, 'infra', 'cards');
    for (const role of await readdir(root).catch(() => [])) {
      for (const name of await readdir(path.join(root, role))) this.committed.set(`infra/cards/${role}/${name}`, sha(await readFile(path.join(root, role, name))));
    }
    this.head = 'b'.repeat(40);
  }

  /** What an HTTPS GET to one of our hosts answers. */
  async serve(url: string): Promise<HttpResult | { error: string }> {
    const u = new URL(url);
    const entry = [...this.services].find(([, s]) => s.domains.has(u.hostname));
    if (entry === undefined || !this.verified(entry[0], u.hostname)) return { error: 'getaddrinfo ENOTFOUND' };
    const latest = entry[1].deployments.at(-1);
    if (latest?.status !== 'SUCCESS') return { status: 502 };
    if (u.pathname === '/healthz') return { status: 200 };
    const m = /^\/cards\/([0-9a-f]{64})\.json$/.exec(u.pathname);
    const role = u.hostname.split('.')[0] ?? '';
    const rel = `infra/cards/${role}/${m?.[1] ?? ''}.json`;
    if (m === null || (!this.autoCommit && this.committedSha(rel) === null)) return { status: 404 };
    const body = await readFile(path.join(this.repoRoot, rel)).catch(() => null);
    return body === null ? { status: 404 } : { status: 200, body: new Uint8Array(body) };
  }
}

class FakeRailway implements Railway {
  readonly w: World;
  constructor(w: World) {
    this.w = w;
  }

  async project(): Promise<ProjectState> {
    this.w.op('project');
    // A deployment builds, then deploys, over several reads of the project: like Railway's, it is
    // still in progress when a run that stopped right after uploading it is started again.
    for (const s of this.w.services.values()) {
      for (const d of s.deployments) {
        if (d.status !== 'BUILDING' && d.status !== 'DEPLOYING') continue;
        d.reads = (d.reads ?? 0) + 1;
        d.status = d.reads < 2 ? 'BUILDING' : d.reads < 4 ? 'DEPLOYING' : d.final;
      }
    }
    return {
      project: { id: 'prj-1', name: 'opentab' },
      environment: { id: 'env-1', name: 'production' },
      services: [...this.w.services].map(([name, s]) => {
        const last = s.deployments.at(-1);
        return { name, id: s.id, customDomains: [...s.domains.keys()], volumes: s.volumes, latestDeployment: last === undefined ? null : { id: last.id, status: last.status, message: last.message } };
      }),
    };
  }

  async sharedVariable(name: string): Promise<string | null> {
    this.w.op('sharedVariable');
    return this.w.shared.get(name) ?? null;
  }

  async variables(service: string, keep: ReadonlySet<string>): Promise<ReadonlyMap<string, string | null>> {
    this.w.op('variables');
    return new Map([...this.w.svc(service).vars].map(([k, v]) => [k, keep.has(k) ? v : null]));
  }

  async serviceSettings(service: string): Promise<ServiceSettings> {
    this.w.op('serviceSettings');
    return this.w.svc(service).settings;
  }

  async domainStatus(service: string, fqdn: string): Promise<DomainStatus | null> {
    this.w.op('domainStatus');
    const s = this.w.svc(service);
    if (!s.domains.has(fqdn)) return null;
    const verified = this.w.verified(service, fqdn);
    return { fqdn, port: s.domains.get(fqdn) ?? null, records: this.w.records(service, fqdn).map((r) => ({ ...r, propagated: false })), verified, certificate: verified ? 'valid' : 'issuing', certificateError: null };
  }

  async setVariables(service: string, vars: Readonly<Record<string, string>>): Promise<void> {
    this.w.op('setVariables', `${service} ${Object.keys(vars).sort().join(',')}`, true);
    for (const [k, v] of Object.entries(vars)) this.w.svc(service).vars.set(k, v);
    this.w.answered();
  }

  async createService(name: string): Promise<void> {
    this.w.op('createService', name, true);
    if (this.w.services.has(name)) throw new Error(`${name} exists`);
    this.w.addService(name);
    this.w.answered();
  }

  async configureService(name: string, settings: ServiceSettings): Promise<void> {
    this.w.op('configureService', name, true);
    this.w.svc(name).settings = settings;
    this.w.answered();
  }

  async addVolume(service: string, mountPath: string): Promise<void> {
    this.w.op('addVolume', `${service} ${mountPath}`, true);
    if (this.w.svc(service).volumes.includes(mountPath)) throw new Error('volume exists');
    this.w.svc(service).volumes.push(mountPath);
    this.w.answered();
  }

  async addDomain(service: string, fqdn: string, port: number): Promise<void> {
    this.w.op('addDomain', fqdn, true);
    for (const s of this.w.services.values()) if (s.domains.has(fqdn)) throw new Error(`${fqdn} is taken`);
    this.w.svc(service).domains.set(fqdn, port);
    this.w.answered();
  }

  async deploy(service: string, dir: string, message: string): Promise<void> {
    this.w.op('deploy', `${service} ${message.split(' ')[2] ?? ''}`, true);
    await readFile(path.join(dir, 'ARCHIVE'));
    // tab-gate exits at start for a seller the bureau does not know yet.
    const seller = service === 'tab-gate-meter' ? 'meter' : service === 'tab-gate-notary' ? 'notary' : null;
    const final = seller !== null && this.w.plans.get(seller)?.steps.role !== 'done' ? 'CRASHED' : 'SUCCESS';
    const s = this.w.svc(service);
    s.deployments.push({ id: `dep-${s.deployments.length}`, status: 'BUILDING', final, message });
    this.w.answered();
  }
}

class FakeDns implements Dns {
  readonly w: World;
  constructor(w: World) {
    this.w = w;
  }
  async ns(domain: string): Promise<string[]> {
    this.w.op('dns.ns');
    return domain === D ? this.w.ns : [];
  }
  async soa(): Promise<{ nsname: string; hostmaster: string; serial: number } | null> {
    this.w.op('dns.soa');
    return this.w.ns.length === 0 ? null : { nsname: this.w.ns[0] ?? '', hostmaster: 'hostmaster.example', serial: 1 };
  }
  async cname(fqdn: string): Promise<string[]> {
    this.w.op('dns.cname');
    const c = this.w.zone.get(fqdn)?.cname;
    return c === undefined ? [] : [c];
  }
  async txt(fqdn: string): Promise<string[]> {
    this.w.op('dns.txt');
    return this.w.zone.get(fqdn)?.txt ?? [];
  }
}

/** A records provider whose `create` puts the records in the zone (an API; or a person, after `delayPolls` polls). */
class FakeRecords implements DnsRecordsProvider {
  readonly w: World;
  readonly name: string;
  constructor(w: World, name: string) {
    this.w = w;
    this.name = name;
  }
  async missing(records: readonly DnsRecord[]): Promise<DnsRecord[]> {
    this.w.op(`${this.name}.missing`);
    return records.filter((r) => !this.w.resolves(r));
  }
  async create(records: readonly DnsRecord[]): Promise<void> {
    this.w.op('records.create', records.map((r) => `${r.type}:${r.name}`).join(','), true);
    for (const r of records) {
      const z = this.w.zone.get(r.name) ?? { txt: [] };
      if (r.type === 'CNAME') z.cname = r.value;
      else z.txt.push(r.value);
      this.w.zone.set(r.name, z);
    }
    this.w.answered();
  }
}

class FakeHttp implements Http {
  readonly w: World;
  constructor(w: World) {
    this.w = w;
  }
  async get(url: string): Promise<HttpResult | { error: string }> {
    this.w.op('http.get');
    return this.w.serve(url);
  }
}

class FakeGit implements Git {
  readonly w: World;
  constructor(w: World) {
    this.w = w;
  }
  async head(): Promise<string> {
    this.w.op('git.head');
    return this.w.head;
  }
  async dirty(): Promise<string[]> {
    this.w.op('git.dirty');
    return [];
  }
  async committedSha256(file: string): Promise<string | null> {
    this.w.op('git.committedSha256');
    if (this.w.autoCommit) {
      const b = await readFile(path.join(this.w.repoRoot, file)).catch(() => null);
      return b === null ? null : sha(b);
    }
    return this.w.committedSha(file);
  }
  async archive(commit: string): Promise<{ dir: string; dispose(): Promise<void> }> {
    this.w.op('git.archive');
    const dir = await mkdtemp(path.join(tmpdir(), 'otdd-archive-'));
    dirs.push(dir);
    await writeFile(path.join(dir, 'ARCHIVE'), commit);
    this.w.archives++;
    return {
      dir,
      dispose: async () => {
        this.w.disposed++;
        await rm(dir, { recursive: true, force: true });
      },
    };
  }
}

class FakeRegistrar implements Registrar {
  runs = 0;
  readonly w: World;
  constructor(w: World) {
    this.w = w;
  }
  async preflight(): Promise<string[]> {
    this.w.op('registrar.preflight');
    return [];
  }
  async run(domain: string): Promise<number> {
    this.w.op('registrar.run', domain, true);
    this.runs++;
    for (const [i, slug] of AGENT_SLUGS.entries()) {
      const p = this.w.plans.get(slug);
      if (p === undefined) {
        const dir = this.cardsDir(slug);
        await mkdir(dir, { recursive: true });
        const cards = [`{"agent":"${slug}","card":"initial"}`, `{"agent":"${slug}","card":"badged"}`];
        for (const c of cards) await writeFile(path.join(dir, `${sha(c)}.json`), c);
        const pinned = sha(cards[1] ?? '');
        this.w.plans.set(slug, {
          slug,
          role: ROLE[slug],
          tokenId: String(3000 + i),
          cardSha256: pinned,
          cardUrl: `https://${agentRole(slug)}.${domain}/cards/${pinned}.json`,
          steps: { register: 'done', setAgentWallet: 'done', sessionKey: 'done', badge: 'pending_hosting', role: ROLE[slug] === 'operator' ? 'skipped' : 'pending' },
          registerTx: (i + 1).toString(16).repeat(64).slice(0, 64),
          consentUrl: null,
        });
        continue;
      }
      if (p.steps.badge === 'pending_hosting' && p.cardUrl !== null) {
        const got = await this.w.serve(p.cardUrl);
        if (!('status' in got) || got.status !== 200) continue;
        this.w.plans.set(slug, {
          ...p,
          steps: { ...p.steps, badge: 'done', role: p.role === 'seller' ? 'done' : p.role === 'buyer' ? 'awaiting_owner' : 'skipped' },
          consentUrl: p.role === 'buyer' ? `https://app.${domain}/line/${p.tokenId ?? ''}#p=SYNTHETIC` : null,
        });
      }
    }
    this.w.answered();
    return 0;
  }
  async progress(): Promise<ReadonlyMap<AgentSlug, AgentProgress | null>> {
    this.w.op('registrar.progress');
    return new Map(AGENT_SLUGS.map((s) => [s, this.w.plans.get(s) ?? null]));
  }
  cardsDir(slug: AgentSlug): string {
    return path.join(this.w.cardsSrc, slug);
  }
}

class FakeSecrets implements Secrets {
  readonly w: World;
  constructor(w: World) {
    this.w = w;
  }
  static names(service: string): string[] {
    const s = SERVICES.find((x) => x.name === service);
    return (s?.secrets ?? []).filter((v) => v.source.kind !== 'manual' && v.optIn !== true).map((v) => v.name);
  }
  async check(service: string): Promise<{ names: string[]; problems: string[]; pending: string[] }> {
    this.w.op('secrets.check');
    return { names: FakeSecrets.names(service), problems: [], pending: [] };
  }
  async set(service: string): Promise<void> {
    this.w.op('secrets.set', service, true);
    for (const n of FakeSecrets.names(service)) this.w.svc(service).vars.set(n, 'SECRET');
    this.w.answered();
  }
}

class FakeBadges implements Badges {
  readonly w: World;
  constructor(w: World) {
    this.w = w;
  }
  async check(tokenId: string) {
    this.w.op('badges.check');
    return { badge: `badge-${tokenId}`, valid: true, issues: [] };
  }
}

async function setup(opts: { readonly provider?: 'vercel' | 'manual' } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'otdd-'));
  dirs.push(root);
  const w = new World(path.join(root, 'repo'), path.join(root, 'cards'));
  await mkdir(w.repoRoot, { recursive: true });
  const vercel = new FakeRecords(w, 'vercel');
  const manual = new FakeRecords(w, 'manual');
  const state = new MemoryStateStore();
  let saves = 0;
  const store = { load: () => state.load(), save: async (s: Parameters<MemoryStateStore['save']>[0]) => (saves++, state.save(s)) };
  let now = 1_800_000_000_000;
  const clock: Clock = { now: () => now, sleep: async (ms) => void (now += ms) };
  const chain: Chain = { balance: async () => (w.op('chain.balance'), 100_000_000n) };
  const registrar = new FakeRegistrar(w);
  const deps: DomainDayDeps = {
    railway: new FakeRailway(w),
    dns: new FakeDns(w),
    records: { manual, vercel: opts.provider === 'manual' ? null : vercel },
    http: new FakeHttp(w),
    git: new FakeGit(w),
    registrar,
    secrets: new FakeSecrets(w),
    badges: new FakeBadges(w),
    chain,
    clock,
    state: store,
    repoRoot: w.repoRoot,
    log: w.log,
  };
  const options = (o: Partial<DomainDayOptions> = {}): DomainDayOptions => ({ domain: D, execute: true, records: 'auto', waitMs: 3_600_000, pollMs: 30_000, deployTimeoutMs: 1_500_000, from: null, ...o });
  return { w, deps, options, state, registrar, saves: () => saves, run: (o: Partial<DomainDayOptions> = {}): Promise<RunResult> => runDomainDay(options(o), deps) };
}

/** Index of the first call matching `re` (fails the test when there is none). */
function at(calls: readonly string[], re: RegExp): number {
  const i = calls.findIndex((c) => re.test(c));
  expect(i, String(re)).toBeGreaterThanOrEqual(0);
  return i;
}
function last(calls: readonly string[], re: RegExp): number {
  const i = calls.findLastIndex((c) => re.test(c));
  expect(i, String(re)).toBeGreaterThanOrEqual(0);
  return i;
}

describe('domain day, dry run', () => {
  it('sends nothing, writes nothing, and says what each step would do', async () => {
    const t = await setup();
    const r = await t.run({ execute: false });
    expect(r).toMatchObject({ status: 'dry-run', exitCode: 0, blockers: [] });
    expect(t.w.calls).toEqual([]);
    expect(t.saves()).toBe(0);
    expect(t.registrar.runs).toBe(0);
    expect(t.w.archives).toBe(0);
    expect(await readdir(t.w.repoRoot)).toEqual([]);
    const text = t.w.lines.join('\n');
    for (const step of STEP_IDS) expect(text, step).toContain(`] ${step} (`);
    expect(text).toContain('would attach app.opentab.example to web on port 8080');
    expect(text).toContain('would attach pay.opentab.example to facilitator on port 8402');
    expect(text).toMatch(/would set on indexer \(railway variable set \.\.\. --skip-deploys\): add ANCHOR_ACCOUNT/);
    expect(text).toMatch(/would upload a git archive of HEAD \(aaaaaaaaaaaa\) to facilitator/);
    expect(text).toContain('would run register-agents.ts --domain opentab.example --execute for scout, meter, notary, bureau, lapse-1, lapse-2');
    expect(text).toContain('would fill tab-gate-meter.SELLER_TOKEN with the tokenId of meter');
    expect(text).toContain('would create service tab-gate-meter (railway add --service tab-gate-meter)');
    expect(text).toContain('would confirm the shared variable PUBLIC_DOMAIN is opentab.example');
    expect(text).toContain('dry run: nothing was set');
  });

  it('lists a domain that does not resolve as a blocker and still describes the later steps', async () => {
    const t = await setup();
    t.w.ns = [];
    const r = await t.run({ execute: false });
    expect(r.status).toBe('dry-run');
    expect(r.exitCode).toBe(1);
    expect(r.blockers).toEqual([expect.stringMatching(/opentab\.example does not resolve/)]);
    expect(t.w.lines.join('\n')).toContain('would run register-agents.ts');
    expect(t.w.calls).toEqual([]);
  });
});

describe('domain day, executed', () => {
  it('runs every step in order, stops for the card commit, and finishes on the next run', async () => {
    const t = await setup();
    const first = await t.run();
    expect(first).toMatchObject({ status: 'waiting', exitCode: 3, step: 'cards-committed' });
    expect(t.w.lines.join('\n')).toMatch(/git add infra\/cards && git commit/);
    // The cards register-agents.ts built are in the repository, one directory per role.
    // Lapse-1, Lapse-2 and Lapse-3: an initial and a badged card each.
    expect((await readdir(path.join(t.w.repoRoot, 'infra/cards/lapse'))).length).toBe(6);
    expect((await readdir(path.join(t.w.repoRoot, 'infra/cards/meter'))).length).toBe(2);
    await t.w.commit();
    const second = await t.run();
    expect(second).toMatchObject({ status: 'complete', exitCode: 0 });
    const c = t.w.calls;

    // (b) before (c, d): the first tier's domains and records, then its redeploy.
    for (const role of ['app', 'index', 'pay', 'verify']) expect(at(c, new RegExp(`^addDomain ${role}\\.`))).toBeLessThan(at(c, /^records\.create/));
    expect(at(c, /^records\.create/)).toBeLessThan(at(c, /^deploy facilitator first-tier/));
    expect(at(c, /^setVariables indexer ANCHOR_ACCOUNT$/)).toBeLessThan(at(c, /^deploy indexer first-tier/));
    // (e) after the redeploy: register-agents, then the cards; (f) after the commit.
    expect(last(c, /^deploy \S+ first-tier/)).toBeLessThan(at(c, /^registrar\.run/));
    expect(at(c, /^registrar\.run/)).toBeLessThan(at(c, /^createService/));
    expect(last(c, /^createService/)).toBeLessThan(at(c, /^setVariables tab-gate-meter/));
    expect(at(c, /^setVariables scout/)).toBeLessThan(at(c, /^secrets\.set scout/));
    expect(last(c, /^secrets\.set/)).toBeLessThan(at(c, /^addDomain meter\./));
    expect(at(c, /^addDomain meter\./)).toBeLessThan(at(c, /^deploy meter agents/));
    // The agents serve their cards before the second register-agents run; the tab-gates start after it.
    expect(last(c, /^deploy \S+ agents/)).toBeLessThan(last(c, /^registrar\.run/));
    expect(last(c, /^registrar\.run/)).toBeLessThan(at(c, /^deploy tab-gate-meter tab-gates/));
    expect(last(c, /^deploy tab-gate-\S+ tab-gates/)).toBeLessThan(at(c, /^setVariables indexer TAB_GATE_URLS/));
    expect(at(c, /^setVariables indexer TAB_GATE_URLS/)).toBeLessThan(at(c, /^deploy indexer indexer-tab-gates/));

    expect(c.filter((x) => x.startsWith('registrar.run'))).toHaveLength(2);
    expect(c.filter((x) => /^deploy /.test(x)).sort()).toEqual(
      [
        ...FIRST_TIER.map((n) => `deploy ${n} first-tier`),
        // The uptime monitor is a second-tier service that is not a tab-gate: it starts with the agents.
        ...['meter', 'notary', 'scout', 'bureau', 'lapse', 'lapse-3', 'uptime'].map((n) => `deploy ${n} agents`),
        'deploy tab-gate-meter tab-gates',
        'deploy tab-gate-notary tab-gates',
        'deploy indexer indexer-tab-gates',
      ].sort(),
    );
    for (const s of t.w.services.values()) for (const d of s.deployments) expect(d.status, d.message ?? '').toBe('SUCCESS');
    expect(t.w.archives).toBe(t.w.disposed);

    // The variables filled from the plans; LINE_ID waits for the owner.
    const meterToken = t.w.plans.get('meter')?.tokenId;
    expect(t.w.svc('tab-gate-meter').vars.get('SELLER_TOKEN')).toBe(meterToken);
    expect(t.w.svc('lapse').vars.get('AGENT_TOKEN')).toBe(t.w.plans.get('lapse-1')?.tokenId);
    expect(t.w.svc('bureau').vars.get('CARD_SHA256')).toBe(t.w.plans.get('bureau')?.cardSha256);
    expect(JSON.parse(t.w.svc('scout').vars.get('SELLERS') ?? '')[0].token).toBe(meterToken);
    expect(t.w.svc('scout').vars.has('LINE_ID')).toBe(false);
    for (const n of ['tab-gate-meter', 'tab-gate-notary', 'scout', 'bureau', 'lapse']) expect(t.w.svc(n).volumes, n).toEqual(['/data']);
    expect(t.w.svc('bureau').vars.get('SECRET_FILE__DRP_ANCHOR_KEY_FILE')).toBe('SECRET');
    expect(t.w.svc('indexer').vars.has('SECRET_FILE__ANCHOR_KEY_FILE')).toBe(false);
    const text = t.w.lines.join('\n');
    expect(text).toMatch(/\| meter \| 300\d \| valid \| https:\/\/ccdexplorer\.io\/testnet\/token\/12802\/0\//);
    expect(text).toContain('scout: its owner opens the line at https://app.opentab.example/line/');
  });

  it('is idempotent: a second run, even without its state file, changes nothing', async () => {
    const t = await setup();
    t.w.autoCommit = true;
    expect((await t.run()).status).toBe('complete');
    const before = [...t.w.calls];
    expect((await t.run()).status).toBe('complete');
    expect(t.w.calls).toEqual(before);
    t.state.clear();
    const again = await t.run();
    expect(again.status).toBe('complete');
    expect(t.w.calls).toEqual(before);
    expect(t.registrar.runs).toBe(2);
  });

  it('with records added by a person: prints them, polls, and waits ("run again") when they do not appear in time', async () => {
    const t = await setup({ provider: 'manual' });
    t.w.autoCommit = true;
    const records = t.deps.records.manual as FakeRecords;
    // The person has not added anything yet.
    records.create = async (rs) => void t.w.op('records.create', rs.map((r) => r.name).join(','), true);
    const r = await t.run({ waitMs: 120_000 });
    expect(r).toMatchObject({ status: 'waiting', exitCode: 3, step: 'dns-1' });
    expect(t.w.lines.join('\n')).toMatch(/waiting: the DNS records resolve/);
    // Now the person has added them.
    records.create = FakeRecords.prototype.create;
    const firstTier = { facilitator: 'pay', verifier: 'verify', indexer: 'index', web: 'app' };
    await records.create(Object.entries(firstTier).flatMap(([svc, role]) => t.w.records(svc, `${role}.${D}`)));
    const done = await t.run();
    expect(done.status).toBe('complete');
  });
});

describe('domain day, resumed after a failure', () => {
  /** A clean run's changes, the port calls each step makes, and which of them change something. */
  async function baseline() {
    const t = await setup();
    t.w.autoCommit = true;
    expect((await t.run()).status).toBe('complete');
    return { calls: [...t.w.calls].sort(), ops: new Map(t.w.opsByStep), changes: new Map(t.w.changesByStep) };
  }
  /** DNS lookups while polling read an error as "not resolved yet" (a test below), so a failure there is not one. */
  const ABSORBED = new Set(['dns.cname', 'dns.txt']);

  /**
   * One run that fails `step` at its `index`-th port call, either before the call takes effect or
   * (`lost`) after a change took effect, as when Railway applied it and the CLI then timed out; then
   * a second run that must finish with exactly the changes of a clean run.
   */
  async function failThenResume(clean: Awaited<ReturnType<typeof baseline>>, step: StepId, index: number, lost: boolean): Promise<void> {
    const what = `${step}: ${lost ? 'answer lost after' : 'failure at'} call #${index} (${clean.ops.get(step)?.[index - 1] ?? '?'})`;
    const t = await setup();
    t.w.autoCommit = true;
    if (lost) t.w.loseAt = { step, index };
    else t.w.failAt = { step, index };
    const failed = await t.run();
    expect(failed, what).toMatchObject({ status: 'failed', exitCode: 1, step });
    // The failure was injected where asked, not somewhere else.
    expect(lost ? t.w.loseAt : t.w.failAt, what).toBeNull();
    const saved = await t.state.load();
    expect(saved?.steps[step]?.status, what).toBe('failed');
    for (const earlier of STEP_IDS.slice(0, STEP_IDS.indexOf(step))) expect(saved?.steps[earlier]?.status, `${what}: ${earlier}`).toBe('done');
    const resumed = await t.run();
    expect(resumed.status, what).toBe('complete');
    expect([...t.w.calls].sort(), what).toEqual(clean.calls);
  }

  // Every call, not only the first and the last: a failure between two changes of one step (a deploy
  // uploaded and still building, some services created and others not) is the state a resume meets.
  it.each(STEP_IDS.map((s) => [s]))(
    '%s: fails at each of its calls, and after each change whose answer is lost, then resumes without repeating a change',
    async (step) => {
      const clean = await baseline();
      const ops = clean.ops.get(step) ?? [];
      expect(ops.length, step).toBeGreaterThan(0);
      const indices = ops.flatMap((name, i) => (ABSORBED.has(name) ? [] : [i + 1]));
      expect(indices.length, step).toBeGreaterThan(0);
      for (const index of indices) await failThenResume(clean, step as StepId, index, false);
      for (const index of clean.changes.get(step) ?? []) await failThenResume(clean, step as StepId, index, true);
    },
    60_000,
  );

  it('loses the answer of every change some step makes (the injection reaches each kind of change)', async () => {
    const clean = await baseline();
    const kinds = new Set([...clean.changes].flatMap(([step, indices]) => indices.map((i) => clean.ops.get(step)?.[i - 1])));
    expect([...kinds].sort()).toEqual(['addDomain', 'addVolume', 'configureService', 'createService', 'deploy', 'records.create', 'registrar.run', 'secrets.set', 'setVariables']);
  });
});

describe('domain day, guards', () => {
  it('never deploys the agents without every token id and pinned card, even when the state says the earlier steps are done', async () => {
    const t = await setup();
    t.w.autoCommit = true;
    expect((await t.run()).status).toBe('complete');
    t.w.plans.delete('lapse-2');
    const before = t.w.calls.length;
    const r = await t.run({ from: 'deploy-agents' });
    expect(r).toMatchObject({ status: 'failed', step: 'deploy-agents' });
    expect(t.w.lines.at(-2)).toMatch(/no token id or pinned card for lapse-2/);
    expect(t.w.calls.length).toBe(before);
  });

  it('refuses an unknown --from step and a state file of another domain', async () => {
    const t = await setup();
    await expect(t.run({ from: 'nope' as StepId })).rejects.toThrow(/unknown step nope/);
    await t.state.save(freshState('other.example', new Date(0)));
    await expect(t.run()).rejects.toThrow(/state file is for other\.example/);
  });
});

describe('domain day, DNS polling', () => {
  it('reads a failed lookup as "not resolved yet" and keeps polling', async () => {
    const t = await setup();
    t.w.autoCommit = true;
    const dns = t.deps.dns as FakeDns;
    let failures = 2;
    const cname = dns.cname.bind(dns);
    dns.cname = async (fqdn) => {
      if (failures > 0) {
        failures--;
        throw new Error('ETIMEOUT (synthetic)');
      }
      return cname(fqdn);
    };
    expect((await t.run()).status).toBe('complete');
    expect(failures).toBe(0);
  });
});

describe('detectDnsProvider', () => {
  it('names the provider from the name servers', () => {
    expect(detectDnsProvider(['ns1.vercel-dns.com', 'ns2.vercel-dns.com.'])).toBe('vercel');
    expect(detectDnsProvider(['ada.ns.cloudflare.com', 'bob.ns.cloudflare.com'])).toBe('cloudflare');
    expect(detectDnsProvider(['dns1.registrar-servers.com'])).toBe('namecheap');
    expect(detectDnsProvider(['ns-1.awsdns-01.org'])).toBe('route53');
    expect(detectDnsProvider([])).toBe('none');
    expect(detectDnsProvider(['ns1.example.net'])).toBe('other (ns1.example.net)');
  });
});

describe('VercelRecords', () => {
  const TOKEN = 'TEST-ONLY-vercel-token';
  function fakeVercel(existing: { id: string; name: string; type: string; value: string }[], status = 200) {
    const calls: { method: string; url: string; auth: string; body: unknown }[] = [];
    const f: FetchLike = async (url, init) => {
      calls.push({ method: init.method, url, auth: init.headers.authorization ?? '', body: init.body === undefined ? undefined : JSON.parse(init.body) });
      if (status !== 200) return { ok: false, status, json: async () => ({ error: { code: 'forbidden', message: 'Not authorized' } }) };
      if (init.method === 'GET') {
        const page = new URL(url).searchParams.get('until') === null ? 0 : 1;
        return { ok: true, status: 200, json: async () => ({ records: page === 0 ? existing.slice(0, 1) : existing.slice(1), pagination: { next: page === 0 && existing.length > 1 ? 1 : null } }) };
      }
      return { ok: true, status: 200, json: async () => ({ uid: 'rec_new' }) };
    };
    return { f, calls };
  }
  const records: DnsRecord[] = [
    { type: 'CNAME', name: `app.${D}`, value: 'web-x1.up.railway.app' },
    { type: 'TXT', name: `_railway-verify.app.${D}`, value: 'railway-verify=web' },
  ];

  it('creates only the records it does not have, under names relative to the domain, with the team id', async () => {
    const { f, calls } = fakeVercel([
      { id: '1', name: 'app', type: 'CNAME', value: 'web-x1.up.railway.app.' },
      { id: '2', name: 'www', type: 'CNAME', value: 'elsewhere.example' },
    ]);
    const v = new VercelRecords({ token: TOKEN, teamId: 'team_1', apex: D, fetch: f });
    expect(await v.missing(records)).toEqual([records[1]]);
    await v.create(records);
    const posts = calls.filter((c) => c.method === 'POST');
    expect(posts).toHaveLength(1);
    expect(posts[0]?.url).toBe(`https://api.vercel.com/v2/domains/${D}/records?teamId=team_1`);
    expect(posts[0]?.body).toMatchObject({ name: '_railway-verify.app', type: 'TXT', value: 'railway-verify=web' });
    for (const c of calls) expect(c.auth).toBe(`Bearer ${TOKEN}`);
    expect(calls.filter((c) => c.method === 'GET').map((c) => new URL(c.url).searchParams.get('teamId'))).toEqual(['team_1', 'team_1', 'team_1', 'team_1']);
  });

  it('refuses to replace a CNAME that points elsewhere, and never puts the token in an error', async () => {
    const { f } = fakeVercel([{ id: '1', name: 'app', type: 'CNAME', value: 'old.example' }]);
    await expect(new VercelRecords({ token: TOKEN, apex: D, fetch: f }).create(records)).rejects.toThrow(/CNAME app\.opentab\.example is old\.example/);
    const denied = fakeVercel([], 403);
    const err = await new VercelRecords({ token: TOKEN, apex: D, fetch: denied.f }).missing(records).catch((e: unknown) => e as Error);
    expect(String(err)).toMatch(/HTTP 403 forbidden: Not authorized/);
    expect(String(err)).not.toContain(TOKEN);
    expect(() => new VercelRecords({ token: ' ', apex: D })).toThrow(/empty/);
    expect(() => new VercelRecords({ token: TOKEN, apex: D }).relative('app.other.example')).toThrow(/not under/);
  });
});

describe('ManualRecords', () => {
  it('prints each record and reports the ones that do not resolve yet', async () => {
    const t = await setup();
    const lines: string[] = [];
    const m = new ManualRecords(t.deps.dns, (l) => void lines.push(l), () => 'Example DNS');
    const rs = t.w.records('web', `app.${D}`);
    expect(await m.missing(rs)).toEqual(rs);
    await m.create(rs);
    expect(lines.join('\n')).toContain('Add these records at Example DNS');
    expect(lines.join('\n')).toContain(`| CNAME | app.${D} | web-x1.up.railway.app |`);
    expect(lines.join('\n')).toContain(`| TXT | _railway-verify.app.${D} | "railway-verify=web" |`);
    t.w.zone.set(`app.${D}`, { cname: 'web-x1.up.railway.app', txt: [] });
    expect(await m.missing(rs)).toEqual([rs[1]]);
  });
});

describe('RailwayCli', () => {
  /** A synthetic `railway status --json` (shape of CLI 5.54.1). */
  const STATUS = {
    id: 'prj-1',
    name: 'opentab',
    environments: {
      edges: [
        {
          node: {
            id: 'env-1',
            name: 'production',
            serviceInstances: {
              edges: [
                { node: { serviceName: 'web', serviceId: 'svc-web', domains: { customDomains: [{ domain: 'App.opentab.example' }], serviceDomains: [] }, latestDeployment: { id: 'd1', status: 'SUCCESS', meta: { cliMessage: 'domain-day opentab.example first-tier aaaaaaaaaaaa' } } } },
                { node: { serviceName: 'verifier', serviceId: 'svc-ver', domains: { customDomains: [], serviceDomains: [] }, latestDeployment: null } },
              ],
            },
            volumeInstances: { edges: [{ node: { serviceId: 'svc-ver', mountPath: '/data', deletedAt: null } }] },
          },
        },
      ],
    },
  };

  function runner(answers: (args: readonly string[]) => string) {
    const calls: { args: readonly string[]; cwd: string | undefined }[] = [];
    const run: CliRunner = async (args, opts) => {
      calls.push({ args, cwd: opts?.cwd });
      return { code: 0, stdout: answers(args), stderr: '' };
    };
    return { run, calls };
  }
  const answers = (args: readonly string[]): string => {
    if (args[0] === 'status') return JSON.stringify(STATUS);
    if (args[0] === 'api' && String(args[1]).includes('variables(projectId: $p, environmentId: $e, serviceId')) {
      return JSON.stringify({ data: { variables: { PORT: '8080', SECRET_FILE__AUDIT_KEY_FILE: 'U0VDUkVU', CORS_ORIGINS: 'https://app.${{shared.PUBLIC_DOMAIN}}' } } });
    }
    if (args[0] === 'api' && String(args[1]).includes('variables(')) return JSON.stringify({ data: { variables: { PUBLIC_DOMAIN: 'opentab.example', ANTHROPIC_API_KEY: null } } });
    return '{}';
  };

  it('reads the project, domains, volumes and deployments from railway status --json', () => {
    const p = parseStatus(STATUS, 'production');
    expect(p.project).toEqual({ id: 'prj-1', name: 'opentab' });
    expect(p.services).toEqual([
      { name: 'web', id: 'svc-web', customDomains: ['app.opentab.example'], volumes: [], latestDeployment: { id: 'd1', status: 'SUCCESS', message: 'domain-day opentab.example first-tier aaaaaaaaaaaa' } },
      { name: 'verifier', id: 'svc-ver', customDomains: [], volumes: ['/data'], latestDeployment: null },
    ]);
    expect(() => parseStatus(STATUS, 'staging')).toThrow(/no environment staging/);
  });

  it('keeps only the variable values it is asked for, and reads one shared variable', async () => {
    const { run } = runner(answers);
    const r = new RailwayCli({ run, environment: 'production', allowChanges: false });
    const vars = await r.variables('verifier', new Set(['PORT']));
    expect([...vars]).toEqual([
      ['PORT', '8080'],
      ['SECRET_FILE__AUDIT_KEY_FILE', null],
      ['CORS_ORIGINS', null],
    ]);
    expect(await r.sharedVariable('PUBLIC_DOMAIN')).toBe('opentab.example');
  });

  it('refuses every change when read-only, before running anything', async () => {
    const { run, calls } = runner(answers);
    const r = new RailwayCli({ run, environment: 'production', allowChanges: false });
    await expect(r.setVariables('web', { A: '1' })).rejects.toThrow(/read-only/);
    await expect(r.createService('meter')).rejects.toThrow(/read-only/);
    await expect(r.addDomain('web', `app.${D}`, 8080)).rejects.toThrow(/read-only/);
    await expect(r.addVolume('meter', '/data')).rejects.toThrow(/read-only/);
    await expect(r.deploy('web', '/tmp/x', 'm')).rejects.toThrow(/read-only/);
    await expect(r.configureService('web', { healthcheckPath: '/healthz', restartPolicyType: 'ON_FAILURE' })).rejects.toThrow(/read-only/);
    expect(calls).toEqual([]);
  });

  it('builds the CLI commands of each change', async () => {
    const { run, calls } = runner(answers);
    const r = new RailwayCli({ run, environment: 'production', allowChanges: true });
    await r.setVariables('web', { HOST: '::', CORS_ORIGINS: 'https://app.${{shared.PUBLIC_DOMAIN}}' });
    await r.addDomain('web', `app.${D}`, 8080);
    await r.addVolume('verifier', '/data');
    await r.createService('meter');
    await r.deploy('web', '/tmp/archive', 'domain-day opentab.example first-tier aaaaaaaaaaaa');
    const changes = calls.filter((c) => c.args[0] !== 'status').map((c) => c.args);
    expect(changes).toEqual([
      ['variable', 'set', 'HOST=::', 'CORS_ORIGINS=https://app.${{shared.PUBLIC_DOMAIN}}', '--service', 'web', '--environment', 'production', '--skip-deploys'],
      ['domain', `app.${D}`, '--service', 'web', '--port', '8080', '--environment', 'production', '--json'],
      // `railway volume` takes IDs: with a service name, CLI 5.54.1 panics (volume.rs:836, unwrap on None).
      ['volume', '--service', 'svc-ver', '--environment', 'env-1', 'add', '--mount-path', '/data', '--json'],
      ['add', '--service', 'meter', '--json'],
      ['up', '/tmp/archive', '--path-as-root', '--detach', '--service', 'web', '--environment', 'production', '--project', 'prj-1', '--message', 'domain-day opentab.example first-tier aaaaaaaaaaaa'],
    ]);
    expect(calls.find((c) => c.args[0] === 'up')?.cwd).toBe('/tmp/archive');
  });

  it("reads a custom domain's CNAME, its TXT verification record and its certificate", () => {
    const node = {
      domain: `app.${D}`,
      targetPort: 8080,
      status: {
        verified: false,
        certificateStatus: 'CERTIFICATE_STATUS_TYPE_VALIDATING_OWNERSHIP',
        certificateErrorMessage: null,
        verificationDnsHost: '_railway-verify.app',
        verificationToken: 'railway-verify=SYNTHETIC',
        dnsRecords: [{ recordType: 'DNS_RECORD_TYPE_CNAME', fqdn: `app.${D}.`, zone: D, requiredValue: 'web-x1.up.railway.app.', status: 'DNS_RECORD_STATUS_REQUIRES_UPDATE' }],
      },
    };
    expect(parseDomain(node, `app.${D}`)).toEqual({
      fqdn: `app.${D}`,
      port: 8080,
      records: [
        { type: 'CNAME', name: `app.${D}`, value: 'web-x1.up.railway.app', propagated: false },
        { type: 'TXT', name: `_railway-verify.app.${D}`, value: 'railway-verify=SYNTHETIC', propagated: false },
      ],
      verified: false,
      certificate: 'issuing',
      certificateError: null,
    });
    expect(parseDomain(node, `index.${D}`)).toBeNull();
    const full = { ...node, status: { ...node.status, verified: true, certificateStatus: 'CERTIFICATE_STATUS_TYPE_VALID', verificationDnsHost: `_railway-verify.app.${D}` } };
    expect(parseDomain(full, `app.${D}`)?.records[1]?.name).toBe(`_railway-verify.app.${D}`);
    expect(parseDomain(full, `app.${D}`)?.certificate).toBe('valid');
  });
});

describe('the real adapters', () => {
  it('RailwaySecretsScript.check looks files up without reading them: pending keyd keys, problems, opt-in and manual left out', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'otdd-keys-'));
    dirs.push(root);
    const keysDir = path.join(root, 'keys');
    const keydDir = path.join(root, 'keyd');
    await mkdir(keysDir, { mode: 0o700 });
    await mkdir(keydDir, { mode: 0o700 });
    await writeFile(path.join(keysDir, 'W_scout.export'), 'TEST-ONLY', { mode: 0o600 });
    const secrets = new RailwaySecretsScript('/nonexistent', { keysDir, keydDir });
    expect(await secrets.check('scout')).toEqual({ names: ['SECRET_FILE__WALLET_KEY_FILE'], problems: [], pending: ['KEYD_KEY__SCOUT'] });
    // The indexer's anchor key is opt-in, so it is not listed even when its file exists.
    await writeFile(path.join(keysDir, 'ANCHOR_INDEX.export'), 'TEST-ONLY', { mode: 0o600 });
    expect(await secrets.check('indexer')).toEqual({ names: [], problems: [], pending: [] });
    expect((await secrets.check('bureau')).problems).toEqual([expect.stringMatching(/bureau\.SECRET_FILE__DRP_ANCHOR_KEY_FILE: .*ANCHOR_DRP\.export: missing/)]);
    await writeFile(path.join(keysDir, 'ANCHOR_DRP.export'), 'TEST-ONLY', { mode: 0o644 });
    await chmod(path.join(keysDir, 'ANCHOR_DRP.export'), 0o644);
    expect((await secrets.check('bureau')).problems).toEqual([expect.stringMatching(/mode 644/)]);
  });

  it('GitCli reads HEAD, committed files and makes a clean archive of a commit', async () => {
    const repo = await mkdtemp(path.join(tmpdir(), 'otdd-git-'));
    dirs.push(repo);
    const git = (...args: string[]) => spawnSync('git', ['-c', 'user.email=test@example.invalid', '-c', 'user.name=Test', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, encoding: 'utf8' });
    git('init', '-q');
    await mkdir(path.join(repo, 'infra/cards/meter'), { recursive: true });
    await writeFile(path.join(repo, 'infra/cards/meter/card.json'), '{"synthetic":true}');
    git('add', '.');
    git('commit', '-q', '-m', 'synthetic');
    await writeFile(path.join(repo, 'uncommitted.txt'), 'x');
    const g = new GitCli(repo);
    expect(await g.head()).toMatch(/^[0-9a-f]{40}$/);
    expect(await g.committedSha256('infra/cards/meter/card.json')).toBe(sha('{"synthetic":true}'));
    expect(await g.committedSha256('infra/cards/meter/other.json')).toBeNull();
    expect(await g.dirty(['.'])).toEqual(['?? uncommitted.txt']);
    const a = await g.archive(await g.head());
    expect(await readFile(path.join(a.dir, 'infra/cards/meter/card.json'), 'utf8')).toBe('{"synthetic":true}');
    await expect(stat(path.join(a.dir, 'uncommitted.txt'))).rejects.toThrow();
    await a.dispose();
    await expect(stat(a.dir)).rejects.toThrow();
  });

  it('keeps the state in one owner-only file per domain, and one run at a time', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'otdd-state-'));
    dirs.push(dir);
    const store = new FileStateStore(dir, D);
    expect(await store.load()).toBeNull();
    const st = freshState(D, new Date(0));
    st.steps.dns = { status: 'done', at: 'x', note: null };
    await store.save(st);
    expect((await store.load())?.steps.dns?.status).toBe('done');
    expect(((await stat(store.file)).mode & 0o777).toString(8)).toBe('600');
    const lock = await acquireLock(dir, D);
    await expect(acquireLock(dir, D)).rejects.toThrow(/another domain-day run/);
    await lock.release();
    await (await acquireLock(dir, D)).release();
  });
});
