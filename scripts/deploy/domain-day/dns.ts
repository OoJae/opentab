/**
 * DNS for domain day: lookups through public resolvers (node:dns), and the two ways the records
 * Railway asks for reach the domain's DNS:
 *
 * - `ManualRecords`: prints each record for a person to add at the DNS provider; the orchestrator
 *   then polls until they resolve.
 * - `VercelRecords`: Vercel's REST API (`GET /v4/domains/<domain>/records`,
 *   `POST /v2/domains/<domain>/records`), with a token from the environment (VERCEL_TOKEN, and
 *   VERCEL_TEAM_ID for a team). The token is sent in the Authorization header only; it is never
 *   logged and never part of an error message. A record that exists with another value is a
 *   conflict, reported and left alone.
 */
import { Resolver } from 'node:dns/promises';
import type { Dns, DnsRecord, DnsRecordsProvider } from './ports.js';

const stripDot = (v: string): string => v.trim().replace(/\.$/, '').toLowerCase();
const NO_ANSWER = new Set(['ENOTFOUND', 'ENODATA', 'ESERVFAIL', 'ENONAME', 'NXDOMAIN', 'EREFUSED']);

/** Lookups through public resolvers, so a local cache does not hide a change. */
export class NodeDns implements Dns {
  readonly #r: Resolver;

  constructor(servers: readonly string[] = ['1.1.1.1', '8.8.8.8']) {
    this.#r = new Resolver({ timeout: 5_000, tries: 2 });
    this.#r.setServers([...servers]);
  }

  async #empty<T>(fn: () => Promise<T[]>): Promise<T[]> {
    try {
      return await fn();
    } catch (e) {
      if (NO_ANSWER.has((e as NodeJS.ErrnoException).code ?? '')) return [];
      throw e;
    }
  }

  async ns(domain: string): Promise<string[]> {
    return (await this.#empty(() => this.#r.resolveNs(domain))).map(stripDot);
  }

  async soa(domain: string): Promise<{ nsname: string; hostmaster: string; serial: number } | null> {
    try {
      const s = await this.#r.resolveSoa(domain);
      return { nsname: stripDot(s.nsname), hostmaster: s.hostmaster, serial: s.serial };
    } catch (e) {
      if (NO_ANSWER.has((e as NodeJS.ErrnoException).code ?? '')) return null;
      throw e;
    }
  }

  async cname(fqdn: string): Promise<string[]> {
    return (await this.#empty(() => this.#r.resolveCname(fqdn))).map(stripDot);
  }

  async txt(fqdn: string): Promise<string[]> {
    return (await this.#empty(() => this.#r.resolveTxt(fqdn))).map((chunks) => chunks.join(''));
  }
}

async function resolves(dns: Dns, r: DnsRecord): Promise<boolean> {
  try {
    if (r.type === 'CNAME') return (await dns.cname(r.name)).includes(stripDot(r.value));
    return (await dns.txt(r.name)).includes(r.value);
  } catch {
    return false;
  }
}

/** A person adds the records; `missing` is what does not resolve yet. */
export class ManualRecords implements DnsRecordsProvider {
  readonly name = 'manual';
  readonly #dns: Dns;
  readonly #out: (line: string) => void;
  readonly #where: () => string;

  constructor(dns: Dns, out: (line: string) => void, where: () => string = () => 'your DNS provider') {
    this.#dns = dns;
    this.#out = out;
    this.#where = where;
  }

  async missing(records: readonly DnsRecord[]): Promise<DnsRecord[]> {
    const out: DnsRecord[] = [];
    for (const r of records) if (!(await resolves(this.#dns, r))) out.push(r);
    return out;
  }

  async create(records: readonly DnsRecord[]): Promise<void> {
    this.#out(`    Add these records at ${this.#where()} (DNS only, no proxy), exactly as written; the script waits until they resolve:`);
    this.#out('    | Type | Name | Value |');
    this.#out('    |---|---|---|');
    for (const r of records) this.#out(`    | ${r.type} | ${r.name} | ${r.type === 'TXT' ? JSON.stringify(r.value) : r.value} |`);
    this.#out('    Railway shows the same records with: railway domain status <name> --service <service>');
  }
}

interface VercelRecord {
  readonly id: string;
  readonly name: string;
  readonly type: string;
  readonly value: string;
}

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

/** Creates the records through Vercel's DNS API. */
export class VercelRecords implements DnsRecordsProvider {
  readonly name = 'vercel';
  readonly #token: string;
  readonly #team: string | null;
  readonly #apex: string;
  readonly #fetch: FetchLike;
  readonly #base: string;

  constructor(opts: { readonly token: string; readonly teamId?: string | null; readonly apex: string; readonly fetch?: FetchLike; readonly baseUrl?: string }) {
    if (opts.token.trim() === '') throw new Error('VERCEL_TOKEN is empty');
    this.#token = opts.token;
    this.#team = opts.teamId ?? null;
    this.#apex = stripDot(opts.apex);
    this.#fetch = opts.fetch ?? ((url, init) => fetch(url, init));
    this.#base = opts.baseUrl ?? 'https://api.vercel.com';
  }

  /** The record name relative to the domain (`app` for `app.<domain>`). */
  relative(fqdn: string): string {
    const n = stripDot(fqdn);
    if (n === this.#apex) return '';
    if (!n.endsWith(`.${this.#apex}`)) throw new Error(`${fqdn} is not under ${this.#apex}`);
    return n.slice(0, -this.#apex.length - 1);
  }

  #url(path: string, query: Record<string, string> = {}): string {
    const q = new URLSearchParams(query);
    if (this.#team !== null) q.set('teamId', this.#team);
    const s = q.toString();
    return `${this.#base}${path}${s === '' ? '' : `?${s}`}`;
  }

  async #call(method: string, url: string, body?: unknown): Promise<unknown> {
    const res = await this.#fetch(url, {
      method,
      headers: { authorization: `Bearer ${this.#token}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(30_000),
    });
    let json: unknown = null;
    try {
      json = await res.json();
    } catch {
      json = null;
    }
    if (!res.ok) {
      const err = typeof json === 'object' && json !== null && 'error' in json ? (json as { error?: { code?: unknown; message?: unknown } }).error : undefined;
      const code = typeof err?.code === 'string' ? err.code : '';
      const message = typeof err?.message === 'string' ? err.message.slice(0, 200) : '';
      throw new Error(`Vercel ${method} ${url.replace(/\?.*$/, '')}: HTTP ${res.status}${code === '' ? '' : ` ${code}`}${message === '' ? '' : `: ${message}`}`);
    }
    return json;
  }

  async list(): Promise<VercelRecord[]> {
    const out: VercelRecord[] = [];
    let until: string | null = null;
    for (let page = 0; page < 20; page++) {
      const json = (await this.#call('GET', this.#url(`/v4/domains/${encodeURIComponent(this.#apex)}/records`, { limit: '100', ...(until === null ? {} : { until }) }))) as {
        records?: unknown[];
        pagination?: { next?: number | null } | null;
      };
      for (const r of json.records ?? []) {
        if (typeof r !== 'object' || r === null) continue;
        const x = r as Record<string, unknown>;
        if (typeof x.id === 'string' && typeof x.name === 'string' && typeof x.type === 'string' && typeof x.value === 'string') out.push({ id: x.id, name: x.name, type: x.type, value: x.value });
      }
      const next = json.pagination?.next;
      if (typeof next !== 'number') break;
      until = String(next);
    }
    return out;
  }

  async #plan(records: readonly DnsRecord[]): Promise<{ missing: DnsRecord[]; conflicts: string[] }> {
    const existing = await this.list();
    const missing: DnsRecord[] = [];
    const conflicts: string[] = [];
    for (const r of records) {
      const name = this.relative(r.name);
      const same = existing.filter((e) => e.name === name && e.type === r.type);
      const want = r.type === 'CNAME' ? stripDot(r.value) : r.value;
      if (same.some((e) => (r.type === 'CNAME' ? stripDot(e.value) : e.value) === want)) continue;
      if (r.type === 'CNAME' && same.length > 0) conflicts.push(`CNAME ${r.name} is ${same[0]?.value ?? ''}, Railway asks for ${r.value}`);
      else missing.push(r);
    }
    return { missing, conflicts };
  }

  async missing(records: readonly DnsRecord[]): Promise<DnsRecord[]> {
    return (await this.#plan(records)).missing;
  }

  async create(records: readonly DnsRecord[]): Promise<void> {
    const { missing, conflicts } = await this.#plan(records);
    if (conflicts.length > 0) throw new Error(`Vercel already has other records (left alone; fix them by hand): ${conflicts.join('; ')}`);
    for (const r of missing) {
      await this.#call('POST', this.#url(`/v2/domains/${encodeURIComponent(this.#apex)}/records`), {
        name: this.relative(r.name),
        type: r.type,
        value: r.type === 'CNAME' ? stripDot(r.value) : r.value,
        ttl: 60,
        comment: 'OpenTab domain day (Railway custom domain)',
      });
    }
  }
}
