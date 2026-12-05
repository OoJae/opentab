/**
 * The real adapters of domain day's ports, each over an existing piece of the repository:
 * git, fetch, scripts/testnet/register-agents.ts (run as a child process; its plans read with
 * @opentab/onboard's FilePlanStore), scripts/deploy/railway-secrets.ts (run as a child process, so
 * secret values never enter this process), the hosted check-badge (@opentab/registry) and the
 * owners' balances (@opentab/onboard's GrpcOnboardChain, read-only).
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { type AgentSlug, SERVICES } from '../../../infra/railway/topology.js';
import { FilePlanStore, GrpcOnboardChain } from '../../../packages/onboard/src/index.js';
import { agentBadge, createTestnetGrpcClient, HostedRegistry, RegistryReader } from '../../../packages/registry/src/index.js';
import { AGENTS, ATTESTOR_PUBLIC_KEY } from '../../testnet/register-agents.js';
import { ATTESTOR_KEY_NAME } from '../../../infra/railway/topology.js';
import { sourceFile } from '../railway-secrets.js';
import type { AgentProgress, BadgeVerdict, Badges, Chain, Clock, Git, Http, HttpResult, Registrar, Secrets } from './ports.js';

const MAX_BODY = 64 * 1024;

function capture(cmd: string, args: readonly string[], cwd: string): Promise<{ code: number; stdout: Buffer; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on('data', (d: Buffer) => out.push(d));
    child.stderr.on('data', (d: Buffer) => err.push(d));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code: code ?? 1, stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString('utf8') }));
  });
}

/** Runs a script of this repository under tsx with the terminal attached; resolves to its exit code. */
function runScript(repoRoot: string, script: string, args: readonly string[]): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', path.join(repoRoot, script), ...args], { cwd: repoRoot, stdio: ['ignore', 'inherit', 'inherit'] });
    child.on('error', reject);
    child.on('close', (code) => resolve(code ?? 1));
  });
}

export class GitCli implements Git {
  readonly repoRoot: string;

  constructor(repoRoot: string) {
    this.repoRoot = repoRoot;
  }

  async #git(args: readonly string[]): Promise<Buffer> {
    const r = await capture('git', args, this.repoRoot);
    if (r.code !== 0) throw new Error(`git ${args[0] ?? ''} exited ${r.code}: ${r.stderr.trim().slice(0, 300)}`);
    return r.stdout;
  }

  async head(): Promise<string> {
    return (await this.#git(['rev-parse', 'HEAD'])).toString('utf8').trim();
  }

  async dirty(paths: readonly string[]): Promise<string[]> {
    return (await this.#git(['status', '--porcelain', '--', ...paths]))
      .toString('utf8')
      .split('\n')
      .filter((l) => l.trim() !== '');
  }

  async committedSha256(file: string): Promise<string | null> {
    const r = await capture('git', ['cat-file', 'blob', `HEAD:${file}`], this.repoRoot);
    return r.code === 0 ? createHash('sha256').update(r.stdout).digest('hex') : null;
  }

  async archive(commit: string): Promise<{ dir: string; dispose(): Promise<void> }> {
    const dir = await mkdtemp(path.join(tmpdir(), 'opentab-domain-day-'));
    await new Promise<void>((resolve, reject) => {
      const git = spawn('git', ['archive', '--format=tar', commit], { cwd: this.repoRoot, stdio: ['ignore', 'pipe', 'pipe'] });
      const tar = spawn('tar', ['-x', '-C', dir], { stdio: ['pipe', 'ignore', 'pipe'] });
      git.stdout.pipe(tar.stdin);
      let failed = false;
      const fail = (e: Error): void => {
        if (!failed) reject(e);
        failed = true;
      };
      git.on('error', fail);
      tar.on('error', fail);
      git.on('close', (code) => code !== 0 && fail(new Error(`git archive exited ${code ?? 1}`)));
      tar.on('close', (code) => (code === 0 ? !failed && resolve() : fail(new Error(`tar exited ${code ?? 1}`))));
    });
    return { dir, dispose: () => rm(dir, { recursive: true, force: true }) };
  }
}

export class FetchHttp implements Http {
  async get(url: string, opts: { readonly body?: boolean } = {}): Promise<HttpResult | { error: string }> {
    try {
      const res = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(15_000) });
      if (opts.body !== true) {
        await res.body?.cancel();
        return { status: res.status };
      }
      const buf = new Uint8Array(await res.arrayBuffer());
      return buf.length > MAX_BODY ? { error: `body larger than ${MAX_BODY} bytes` } : { status: res.status, body: buf };
    } catch (e) {
      const cause = e instanceof Error && e.cause instanceof Error ? `: ${e.cause.message}` : '';
      return { error: `${e instanceof Error ? e.message : String(e)}${cause}` };
    }
  }
}

export interface RegistrarDirs {
  readonly repoRoot: string;
  readonly planDir: string;
  readonly cardsDir: string;
  readonly keysDir: string;
  readonly keydDir: string;
}

async function isOwnerOnlyFile(file: string): Promise<string | null> {
  try {
    const st = await lstat(file);
    if (!st.isFile()) return 'not a regular file';
    if ((st.mode & 0o077) !== 0) return `mode ${(st.mode & 0o777).toString(8)} (chmod 600)`;
    return null;
  } catch {
    return 'missing';
  }
}

export class RegisterAgentsScript implements Registrar {
  readonly dirs: RegistrarDirs;

  constructor(dirs: RegistrarDirs) {
    this.dirs = dirs;
  }

  async preflight(): Promise<string[]> {
    const problems: string[] = [];
    const attestor = path.join(this.dirs.keydDir, `${ATTESTOR_KEY_NAME}.key.json`);
    const a = await isOwnerOnlyFile(attestor);
    if (a !== null) problems.push(`the Bureau's attestor key ${attestor} (allow-listed ${(ATTESTOR_PUBLIC_KEY ?? '').slice(0, 8)}…): ${a}`);
    for (const name of new Set(AGENTS.flatMap((x) => [x.owner, x.wallet]))) {
      const file = path.join(this.dirs.keysDir, `${name}.export`);
      const p = await isOwnerOnlyFile(file);
      if (p !== null) problems.push(`${file}: ${p}`);
    }
    return problems;
  }

  run(domain: string): Promise<number> {
    return runScript(this.dirs.repoRoot, 'scripts/testnet/register-agents.ts', ['--domain', domain, '--execute', '--plan-dir', this.dirs.planDir, '--cards-dir', this.dirs.cardsDir]);
  }

  async progress(): Promise<ReadonlyMap<AgentSlug, AgentProgress | null>> {
    const out = new Map<AgentSlug, AgentProgress | null>();
    for (const a of AGENTS) {
      const plan = await new FilePlanStore(path.join(this.dirs.planDir, `${a.slug}.plan.json`)).load();
      out.set(
        a.slug,
        plan === null
          ? null
          : {
              slug: a.slug,
              role: plan.spec.role,
              tokenId: plan.tokenId,
              cardSha256: plan.cards.badged?.sha256 ?? null,
              cardUrl: plan.cards.badged?.url ?? null,
              steps: {
                register: plan.steps.register.status,
                setAgentWallet: plan.steps.setAgentWallet.status,
                sessionKey: plan.steps.sessionKey.status,
                badge: plan.steps.badge.status,
                role: plan.steps.role.status,
              },
              registerTx: plan.steps.register.txHash,
              consentUrl: plan.steps.role.data.consentUrl ?? null,
            },
      );
    }
    return out;
  }

  cardsDir(slug: AgentSlug): string {
    return path.join(this.dirs.cardsDir, slug);
  }
}

export class RailwaySecretsScript implements Secrets {
  readonly repoRoot: string;
  readonly dirs: { readonly keysDir: string; readonly keydDir: string };

  constructor(repoRoot: string, dirs: { readonly keysDir: string; readonly keydDir: string }) {
    this.repoRoot = repoRoot;
    this.dirs = dirs;
  }

  async check(service: string): Promise<{ names: string[]; problems: string[]; pending: string[] }> {
    const s = SERVICES.find((x) => x.name === service);
    if (s === undefined) throw new Error(`no service ${service} in the topology`);
    const names: string[] = [];
    const problems: string[] = [];
    const pending: string[] = [];
    for (const v of s.secrets) {
      if (v.optIn === true) continue;
      const file = sourceFile(v, this.dirs);
      if (file === null) continue;
      const p = await isOwnerOnlyFile(file);
      if (p === null) names.push(v.name);
      else if (p === 'missing' && v.source.kind === 'keyd-key') pending.push(v.name);
      else if (v.required || p !== 'missing') problems.push(`${service}.${v.name}: ${file}: ${p}`);
    }
    return { names, problems, pending };
  }

  async set(service: string): Promise<void> {
    const code = await runScript(this.repoRoot, 'scripts/deploy/railway-secrets.ts', ['--execute', '--service', service, '--keys-dir', this.dirs.keysDir, '--keyd-dir', this.dirs.keydDir]);
    if (code !== 0) throw new Error(`railway-secrets.ts --service ${service} exited ${code}`);
  }
}

export class HostedBadges implements Badges {
  #hosted: HostedRegistry | null = null;

  async check(tokenId: string): Promise<BadgeVerdict> {
    this.#hosted ??= new HostedRegistry();
    const badge = agentBadge(BigInt(tokenId));
    const v = await this.#hosted.checkBadge(badge, { cache: false });
    return { badge, valid: v.badgeValid, issues: v.issues.map((i) => (typeof i === 'string' ? i : JSON.stringify(i))) };
  }

  async close(): Promise<void> {
    await this.#hosted?.close();
  }
}

export class GrpcBalances implements Chain {
  #chain: GrpcOnboardChain | null = null;

  async balance(address: string): Promise<bigint> {
    if (this.#chain === null) {
      const grpc = createTestnetGrpcClient({ timeoutMs: 30_000 });
      this.#chain = new GrpcOnboardChain(grpc, new RegistryReader(grpc));
    }
    return this.#chain.balance(address);
  }
}

export const systemClock: Clock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
};
