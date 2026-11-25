/**
 * The Railway port over the Railway CLI (5.54.x): `railway status --json` for the project, the CLI's
 * own commands for changes (`variable set --skip-deploys`, `add`, `volume add`, `domain`, `up`),
 * and `railway api` (GraphQL) for what the CLI does not show: shared variables, variable names,
 * a service's health check setting and a custom domain's DNS records and certificate.
 *
 * - Variable values: `variables` keeps a value only for the names the caller asks for (non-secret
 *   topology variables, unrendered, so references stay `${{...}}`); every other value is dropped as
 *   soon as the response is parsed and never logged. A dry run asks for none.
 * - `allowChanges: false` (a dry run) makes every changing method throw before it runs anything.
 * - Command output is captured, never printed; errors carry the CLI's stderr, cut short.
 */
import { spawn } from 'node:child_process';
import type { DeploymentInfo, DomainStatus, ProjectState, Railway, ServiceSettings, ServiceState } from './ports.js';

export interface CliOutput {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}
/** Runs `railway <args>` (in `cwd`, default the linked repository) and captures its output. */
export type CliRunner = (args: readonly string[], opts?: { readonly cwd?: string }) => Promise<CliOutput>;

/** The real runner: the `railway` CLI (or RAILWAY_BIN), stdin closed, output captured. */
export function railwayRunner(defaultCwd: string, bin: string = process.env.RAILWAY_BIN ?? 'railway', timeoutMs = 15 * 60_000): CliRunner {
  return (args, opts = {}) =>
    new Promise((resolve, reject) => {
      const child = spawn(bin, args, { cwd: opts.cwd ?? defaultCwd, stdio: ['ignore', 'pipe', 'pipe'], timeout: timeoutMs });
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      child.stdout.on('data', (d: Buffer) => out.push(d));
      child.stderr.on('data', (d: Buffer) => err.push(d));
      child.on('error', reject);
      child.on('close', (code) => resolve({ code: code ?? 1, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') }));
    });
}

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const edges = (v: unknown): Json[] => (isObj(v) ? arr(v.edges).flatMap((e) => (isObj(e) && isObj(e.node) ? [e.node] : [])) : []);
const stripDot = (v: string): string => v.trim().replace(/\.$/, '').toLowerCase();

/** Parses `railway status --json` for one environment. */
export function parseStatus(json: unknown, environment: string): ProjectState {
  if (!isObj(json)) throw new Error('railway status --json: not an object');
  const env = edges(json.environments).find((e) => e.name === environment);
  if (env === undefined) throw new Error(`railway status: no environment ${environment}`);
  const volumes = new Map<string, string[]>();
  for (const v of edges(env.volumeInstances)) {
    const sid = str(v.serviceId);
    const mount = str(v.mountPath);
    if (sid !== null && mount !== null && v.deletedAt == null) volumes.set(sid, [...(volumes.get(sid) ?? []), mount]);
  }
  const services: ServiceState[] = edges(env.serviceInstances).map((si) => {
    const id = str(si.serviceId) ?? '';
    const domains = isObj(si.domains) ? arr(si.domains.customDomains) : [];
    const latest = isObj(si.latestDeployment) ? si.latestDeployment : null;
    const deployment: DeploymentInfo | null =
      latest === null ? null : { id: str(latest.id) ?? '', status: str(latest.status) ?? 'UNKNOWN', message: isObj(latest.meta) ? str(latest.meta.cliMessage) : null };
    return {
      name: str(si.serviceName) ?? '',
      id,
      customDomains: domains.flatMap((d) => {
        const name = typeof d === 'string' ? d : isObj(d) ? str(d.domain) : null;
        return name === null ? [] : [stripDot(name)];
      }),
      volumes: volumes.get(id) ?? [],
      latestDeployment: deployment,
    };
  });
  return {
    project: { id: str(json.id) ?? '', name: str(json.name) ?? '' },
    environment: { id: str(env.id) ?? '', name: environment },
    services,
  };
}

const CERT: Record<string, DomainStatus['certificate']> = {
  CERTIFICATE_STATUS_TYPE_VALID: 'valid',
  CERTIFICATE_STATUS_TYPE_ISSUING: 'issuing',
  CERTIFICATE_STATUS_TYPE_VALIDATING_OWNERSHIP: 'issuing',
  CERTIFICATE_STATUS_TYPE_ISSUE_FAILED: 'failed',
};

/**
 * One custom domain from the GraphQL `domains` query. Railway lists the routing CNAME in
 * `status.dnsRecords` and the ownership token separately (`verificationDnsHost`,
 * `verificationToken`); both records are required.
 */
export function parseDomain(node: unknown, fqdn: string): DomainStatus | null {
  if (!isObj(node) || str(node.domain) === null || stripDot(str(node.domain) ?? '') !== fqdn) return null;
  const status = isObj(node.status) ? node.status : {};
  const records: (DomainStatus['records'][number] & { type: 'CNAME' | 'TXT' })[] = [];
  let zone: string | null = null;
  for (const r of arr(status.dnsRecords)) {
    if (!isObj(r)) continue;
    zone ??= str(r.zone);
    const type = r.recordType === 'DNS_RECORD_TYPE_CNAME' ? 'CNAME' : r.recordType === 'DNS_RECORD_TYPE_TXT' ? 'TXT' : null;
    const name = str(r.fqdn);
    const value = str(r.requiredValue);
    if (type === null || name === null || value === null) continue;
    records.push({ type, name: stripDot(name), value: type === 'CNAME' ? stripDot(value) : value, propagated: r.status === 'DNS_RECORD_STATUS_PROPAGATED' });
  }
  const host = str(status.verificationDnsHost);
  const token = str(status.verificationToken);
  if (token !== null && !records.some((r) => r.type === 'TXT' && r.value === token)) {
    const apex = zone !== null ? stripDot(zone) : fqdn.split('.').slice(1).join('.');
    const label = fqdn.endsWith(`.${apex}`) ? fqdn.slice(0, -apex.length - 1) : fqdn;
    const h = host === null ? `_railway-verify.${label}` : stripDot(host);
    const name = h === apex || h.endsWith(`.${apex}`) ? h : `${h}.${apex}`;
    records.push({ type: 'TXT', name, value: token, propagated: status.verified === true });
  }
  const cert = str(status.certificateStatus);
  return {
    fqdn,
    port: typeof node.targetPort === 'number' ? node.targetPort : null,
    records,
    verified: status.verified === true,
    certificate: cert === null ? 'unknown' : (CERT[cert] ?? 'unknown'),
    certificateError: str(status.certificateErrorMessage),
  };
}

interface Ids {
  readonly project: string;
  readonly environment: string;
  readonly services: Map<string, string>;
}

const DOMAINS_QUERY = `query($p: String!, $e: String!, $s: String!) { domains(projectId: $p, environmentId: $e, serviceId: $s) { customDomains { domain targetPort status { verified certificateStatus certificateErrorMessage verificationDnsHost verificationToken dnsRecords { recordType fqdn zone requiredValue status } } } } }`;

export class RailwayCli implements Railway {
  readonly #run: CliRunner;
  readonly #environment: string;
  readonly #allowChanges: boolean;
  #ids: Ids | null = null;

  constructor(opts: { readonly run: CliRunner; readonly environment: string; readonly allowChanges: boolean }) {
    this.#run = opts.run;
    this.#environment = opts.environment;
    this.#allowChanges = opts.allowChanges;
  }

  async #cli(args: readonly string[], cwd?: string): Promise<string> {
    const r = await this.#run(args, cwd === undefined ? {} : { cwd });
    if (r.code !== 0) throw new Error(`railway ${args.slice(0, 2).join(' ')} exited ${r.code}: ${r.stderr.trim().slice(0, 400)}`);
    return r.stdout;
  }

  #change(what: string): void {
    if (!this.#allowChanges) throw new Error(`refusing to ${what}: this Railway client is read-only (dry run)`);
  }

  async #api(query: string, variables: Json): Promise<Json> {
    const out = await this.#cli(['api', query, '--variables', JSON.stringify(variables), '--compact']);
    let json: unknown;
    try {
      json = JSON.parse(out);
    } catch {
      throw new Error('railway api: not JSON');
    }
    if (!isObj(json)) throw new Error('railway api: not an object');
    if (Array.isArray(json.errors) && json.errors.length > 0) {
      const first = json.errors[0];
      throw new Error(`railway api: ${isObj(first) ? (str(first.message) ?? 'error') : 'error'}`);
    }
    return isObj(json.data) ? json.data : {};
  }

  async project(): Promise<ProjectState> {
    const state = parseStatus(JSON.parse(await this.#cli(['status', '--json'])), this.#environment);
    this.#ids = { project: state.project.id, environment: state.environment.id, services: new Map(state.services.map((s) => [s.name, s.id])) };
    return state;
  }

  async #idsFor(service?: string): Promise<{ project: string; environment: string; service: string }> {
    if (this.#ids === null || (service !== undefined && !this.#ids.services.has(service))) await this.project();
    const ids = this.#ids as Ids;
    const sid = service === undefined ? '' : ids.services.get(service);
    if (sid === undefined) throw new Error(`no service ${service ?? ''} on Railway`);
    return { project: ids.project, environment: ids.environment, service: sid };
  }

  async sharedVariable(name: string): Promise<string | null> {
    const ids = await this.#idsFor();
    const data = await this.#api('query($p: String!, $e: String!) { variables(projectId: $p, environmentId: $e, unrendered: true) }', { p: ids.project, e: ids.environment });
    // Only the one value asked for leaves this function.
    return isObj(data.variables) ? str(data.variables[name]) : null;
  }

  async variables(service: string, keep: ReadonlySet<string>): Promise<ReadonlyMap<string, string | null>> {
    const ids = await this.#idsFor(service);
    const data = await this.#api('query($p: String!, $e: String!, $s: String!) { variables(projectId: $p, environmentId: $e, serviceId: $s, unrendered: true) }', {
      p: ids.project,
      e: ids.environment,
      s: ids.service,
    });
    const out = new Map<string, string | null>();
    if (isObj(data.variables)) for (const [k, v] of Object.entries(data.variables)) out.set(k, keep.has(k) ? str(v) : null);
    return out;
  }

  async serviceSettings(service: string): Promise<ServiceSettings> {
    const ids = await this.#idsFor(service);
    const data = await this.#api('query($e: String!, $s: String!) { serviceInstance(environmentId: $e, serviceId: $s) { healthcheckPath restartPolicyType } }', { e: ids.environment, s: ids.service });
    const si = isObj(data.serviceInstance) ? data.serviceInstance : {};
    return { healthcheckPath: str(si.healthcheckPath), restartPolicyType: str(si.restartPolicyType) };
  }

  async domainStatus(service: string, fqdn: string): Promise<DomainStatus | null> {
    const ids = await this.#idsFor(service);
    const data = await this.#api(DOMAINS_QUERY, { p: ids.project, e: ids.environment, s: ids.service });
    const domains = isObj(data.domains) ? arr(data.domains.customDomains) : [];
    for (const d of domains) {
      const parsed = parseDomain(d, stripDot(fqdn));
      if (parsed !== null) return parsed;
    }
    return null;
  }

  async setVariables(service: string, vars: Readonly<Record<string, string>>): Promise<void> {
    this.#change(`set variables on ${service}`);
    const pairs = Object.entries(vars).map(([k, v]) => `${k}=${v}`);
    if (pairs.length === 0) return;
    await this.#cli(['variable', 'set', ...pairs, '--service', service, '--environment', this.#environment, '--skip-deploys']);
  }

  async createService(name: string): Promise<void> {
    this.#change(`create service ${name}`);
    await this.#cli(['add', '--service', name, '--json']);
    this.#ids = null;
  }

  async configureService(name: string, settings: ServiceSettings): Promise<void> {
    this.#change(`configure ${name}`);
    const ids = await this.#idsFor(name);
    await this.#api('mutation($s: String!, $e: String, $i: ServiceInstanceUpdateInput!) { serviceInstanceUpdate(serviceId: $s, environmentId: $e, input: $i) }', {
      s: ids.service,
      e: ids.environment,
      i: { healthcheckPath: settings.healthcheckPath, restartPolicyType: settings.restartPolicyType },
    });
  }

  async addVolume(service: string, mountPath: string): Promise<void> {
    this.#change(`add a volume to ${service}`);
    // `railway volume` wants the service and environment IDs; with names, CLI 5.54.1 panics.
    const ids = await this.#idsFor(service);
    await this.#cli(['volume', '--service', ids.service, '--environment', ids.environment, 'add', '--mount-path', mountPath, '--json']);
  }

  async addDomain(service: string, fqdn: string, port: number): Promise<void> {
    this.#change(`attach ${fqdn}`);
    await this.#cli(['domain', fqdn, '--service', service, '--port', String(port), '--environment', this.#environment, '--json']);
  }

  async deploy(service: string, dir: string, message: string): Promise<void> {
    this.#change(`deploy ${service}`);
    const ids = await this.#idsFor(service);
    // The archive directory is not linked to the project, so the project is named explicitly.
    await this.#cli(['up', dir, '--path-as-root', '--detach', '--service', service, '--environment', this.#environment, '--project', ids.project, '--message', message], dir);
  }
}
