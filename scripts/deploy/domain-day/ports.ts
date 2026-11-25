/**
 * The small interfaces domain-day's orchestration runs against. The real adapters (the Railway CLI,
 * node:dns, Vercel's REST API, git, register-agents.ts, railway-secrets.ts, the hosted check-badge)
 * live in railway.ts, dns.ts and adapters.ts; the tests use in-memory fakes of the same interfaces.
 *
 * Nothing here carries a secret: variable values cross the Railway port only for the names the
 * caller keeps (non-secret topology variables), secrets are set by railway-secrets.ts itself, and
 * the Vercel token stays inside its adapter.
 */
import type { AgentSlug } from '../../../infra/railway/topology.js';

/** One deployment of a service (`railway status --json`). */
export interface DeploymentInfo {
  readonly id: string;
  /** Railway's status: SUCCESS, FAILED, CRASHED, BUILDING, DEPLOYING, INITIALIZING, QUEUED, WAITING, REMOVED, SKIPPED... */
  readonly status: string;
  /** The `--message` of `railway up` (Railway's `cliMessage`), or null. */
  readonly message: string | null;
}

export interface ServiceState {
  readonly name: string;
  readonly id: string;
  /** Custom domains attached to the service in this environment. */
  readonly customDomains: readonly string[];
  /** Mount paths of the service's volumes. */
  readonly volumes: readonly string[];
  readonly latestDeployment: DeploymentInfo | null;
}

export interface ProjectState {
  readonly project: { readonly id: string; readonly name: string };
  readonly environment: { readonly id: string; readonly name: string };
  readonly services: readonly ServiceState[];
}

/** A DNS record a custom domain needs. `name` is the fully qualified name, without a trailing dot. */
export interface DnsRecord {
  readonly type: 'CNAME' | 'TXT';
  readonly name: string;
  readonly value: string;
}

export interface DomainStatus {
  readonly fqdn: string;
  readonly port: number | null;
  /** The records Railway asks for, and whether Railway sees each one. */
  readonly records: readonly (DnsRecord & { readonly propagated: boolean })[];
  /** Railway verified the domain (its TXT record). */
  readonly verified: boolean;
  readonly certificate: 'valid' | 'issuing' | 'failed' | 'unknown';
  readonly certificateError: string | null;
}

export interface ServiceSettings {
  readonly healthcheckPath: string | null;
  readonly restartPolicyType: string | null;
}

export interface Railway {
  /** Project, environment, services, their custom domains, volumes and latest deployments. Read-only. */
  project(): Promise<ProjectState>;
  /** One shared variable (non-secret names only, such as PUBLIC_DOMAIN), or null when unset. Read-only. */
  sharedVariable(name: string): Promise<string | null>;
  /**
   * Every variable name of `service`, with its unrendered value for the names in `keep` (the
   * non-secret topology variables) and null for every other name. Read-only.
   */
  variables(service: string, keep: ReadonlySet<string>): Promise<ReadonlyMap<string, string | null>>;
  /** Health check path and restart policy of a service instance. Read-only. */
  serviceSettings(service: string): Promise<ServiceSettings>;
  domainStatus(service: string, fqdn: string): Promise<DomainStatus | null>;

  /** Sets non-secret variables without deploying (`railway variable set ... --skip-deploys`). */
  setVariables(service: string, vars: Readonly<Record<string, string>>): Promise<void>;
  createService(name: string): Promise<void>;
  configureService(name: string, settings: ServiceSettings): Promise<void>;
  addVolume(service: string, mountPath: string): Promise<void>;
  addDomain(service: string, fqdn: string, port: number): Promise<void>;
  /** Uploads `dir` and deploys it (`railway up <dir> --path-as-root --detach --message <message>`). */
  deploy(service: string, dir: string, message: string): Promise<void>;
}

export interface Dns {
  /** Name servers of `domain`; empty when it does not resolve. */
  ns(domain: string): Promise<string[]>;
  soa(domain: string): Promise<{ readonly nsname: string; readonly hostmaster: string; readonly serial: number } | null>;
  /** CNAME targets of `fqdn`, lowercase without a trailing dot; empty when none. */
  cname(fqdn: string): Promise<string[]>;
  /** TXT strings of `fqdn` (chunks joined); empty when none. */
  txt(fqdn: string): Promise<string[]>;
}

/** Puts DNS records where the domain's DNS is served. */
export interface DnsRecordsProvider {
  readonly name: string;
  /** The records it would still have to create. Read-only. */
  missing(records: readonly DnsRecord[]): Promise<DnsRecord[]>;
  /** Creates the records (an API), or tells the operator to (manual). */
  create(records: readonly DnsRecord[]): Promise<void>;
}

export interface HttpResult {
  readonly status: number;
  /** The body, only when asked for and at most 64 KiB. */
  readonly body?: Uint8Array;
}

export interface Http {
  get(url: string, opts?: { readonly body?: boolean }): Promise<HttpResult | { readonly error: string }>;
}

export interface Git {
  /** The full commit hash of HEAD. */
  head(): Promise<string>;
  /** Uncommitted or untracked paths under `paths` (porcelain). */
  dirty(paths: readonly string[]): Promise<string[]>;
  /** SHA-256 (hex) of the file `path` as committed at HEAD, or null when HEAD has no such file. */
  committedSha256(path: string): Promise<string | null>;
  /** A clean tree of `commit` (`git archive`), to upload. */
  archive(commit: string): Promise<{ readonly dir: string; dispose(): Promise<void> }>;
}

export const ONBOARD_STEPS = ['register', 'setAgentWallet', 'sessionKey', 'badge', 'role'] as const;
export type OnboardStep = (typeof ONBOARD_STEPS)[number];

/** An agent's onboarding progress, read from its register-agents.ts plan (public values only). */
export interface AgentProgress {
  readonly slug: AgentSlug;
  readonly role: 'buyer' | 'seller' | 'operator';
  readonly tokenId: string | null;
  /** The badged card setAgentURI pins. */
  readonly cardSha256: string | null;
  readonly cardUrl: string | null;
  readonly steps: Readonly<Record<OnboardStep, string>>;
  readonly registerTx: string | null;
  readonly consentUrl: string | null;
}

/** scripts/testnet/register-agents.ts and its plans. */
export interface Registrar {
  /** Problems that would stop `--execute` before it sends anything (missing key files). Read-only. */
  preflight(): Promise<string[]>;
  /** Runs `register-agents.ts --domain <domain> --execute`; resolves to its exit code. */
  run(domain: string): Promise<number>;
  /** Every agent's saved plan, null when it has none. Read-only. */
  progress(): Promise<ReadonlyMap<AgentSlug, AgentProgress | null>>;
  /** Where register-agents.ts writes an agent's cards (`<dir>/<sha256>.json`). */
  cardsDir(slug: AgentSlug): string;
}

/** scripts/deploy/railway-secrets.ts. */
export interface Secrets {
  /**
   * The secret variable names `set` would set for `service`, problems with their files (looked
   * up, never read: names and modes only), and the keyd keys that do not exist yet (`pending`:
   * register-agents.ts creates the agents' session keys).
   */
  check(service: string): Promise<{ readonly names: string[]; readonly problems: string[]; readonly pending: string[] }>;
  /** Runs `railway-secrets.ts --service <service>` (values on the CLI's stdin, never here). */
  set(service: string): Promise<void>;
}

export interface BadgeVerdict {
  readonly badge: string;
  readonly valid: boolean;
  readonly issues: readonly string[];
}

/** The hosted check-badge REST endpoint (`/v1/check-badge/<badge>?network=testnet`). */
export interface Badges {
  check(tokenId: string): Promise<BadgeVerdict>;
}

export interface Chain {
  /** Available balance of an account in microCCD. Read-only. */
  balance(address: string): Promise<bigint>;
}

export interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
}
