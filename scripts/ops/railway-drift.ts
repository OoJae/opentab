/**
 * Names-only drift check between the live Railway services and infra/railway/services.json (the
 * topology rendered from infra/railway/topology.ts), for the freeze checklist: a variable set by
 * hand on Railway and never declared means a service rebuilt from the repository would run
 * differently (Scout's schedule and limits were such variables until 29 Nov 2026).
 *
 *   pnpm exec tsx scripts/ops/railway-drift.ts [--environment production] [--service scout,bureau]
 *   pnpm exec tsx scripts/ops/railway-drift.ts --names <file.json>
 *
 * A human runs it, logged in to the Railway CLI and linked to the project. It reads each service's
 * variables with `railway variables --service <name> --environment <env> --json` (RAILWAY_BIN to
 * use another binary), keeps their names and drops the values at once: nothing it prints or writes
 * holds a value. `--names` reads `{ "<service>": ["NAME", ...] }` instead, for example made with
 * `railway variables --service scout --json | jq keys`, and runs no CLI at all. It changes nothing.
 *
 * Per service it reports:
 * - missing: declared (a variable, a variable set after registration, or a required secret) but not
 *   set on Railway;
 * - extra: set on Railway but not declared (Railway's own `RAILWAY_*` variables are left out);
 * - optional secrets not set (for example ALERT_WEBHOOK): listed, not counted as drift;
 * - variables a person sets by hand (`operatorVariables`: a drill's, such as Lapse's DRILL_ID, or an
 *   opt-in feature's, such as AAUTH_ISSUERS): listed when set, never drift.
 * A service declared in services.json that Railway does not have is drift too (the CLI's "service
 * not found" answer); any other CLI failure (no project, not logged in, no binary) is an error.
 * Exit 0 without drift, 1 with drift, 2 on a usage or Railway CLI error.
 *
 * It does not compare values (a value differs on purpose where a person sets it, such as LINE_ID),
 * and it cannot read the restart policy, which the Railway CLI does not show: check that one in each
 * service's settings (infra/railway/README.md).
 */
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';

const SERVICES_JSON = path.resolve(import.meta.dirname, '..', '..', 'infra', 'railway', 'services.json');

/** What services.json declares for one service: names Railway must have, and names it may have. */
export interface Declared {
  readonly required: ReadonlySet<string>;
  /** Optional secrets: reported when not set. */
  readonly optional: ReadonlySet<string>;
  /** Variables a person sets by hand (a drill, an opt-in feature): reported when set. */
  readonly operator: ReadonlySet<string>;
}

interface ServicesJsonShape {
  readonly services: readonly {
    readonly name: string;
    readonly variables: Readonly<Record<string, string>>;
    readonly variablesAfterAgents: Readonly<Record<string, string>>;
    readonly operatorVariables?: readonly { readonly name: string }[];
    readonly secretVariables: readonly { readonly name: string; readonly required: boolean }[];
  }[];
}

/** The names each service of services.json declares. */
export function declaredNames(servicesJson: string): Map<string, Declared> {
  const parsed = JSON.parse(servicesJson) as ServicesJsonShape;
  const out = new Map<string, Declared>();
  for (const s of parsed.services) {
    const required = new Set([...Object.keys(s.variables), ...Object.keys(s.variablesAfterAgents), ...s.secretVariables.filter((v) => v.required).map((v) => v.name)]);
    const optional = new Set(s.secretVariables.filter((v) => !v.required).map((v) => v.name));
    const operator = new Set((s.operatorVariables ?? []).map((v) => v.name));
    out.set(s.name, { required, optional, operator });
  }
  return out;
}

/** Railway's own variables (project, service, domains, volume, deployment), which no one declares. */
export const railwayProvided = (name: string): boolean => name.startsWith('RAILWAY_') && name !== 'RAILWAY_DOCKERFILE_PATH';

export interface ServiceDrift {
  readonly service: string;
  /** Railway has no such service (nothing else is compared). */
  readonly absent: boolean;
  readonly missing: readonly string[];
  readonly extra: readonly string[];
  readonly optionalUnset: readonly string[];
  /** Drill variables set by hand (not drift). */
  readonly operatorSet: readonly string[];
}

/** Compares the declared names with the live ones, service by service (names only). */
export function variableDrift(declared: ReadonlyMap<string, Declared>, live: ReadonlyMap<string, ReadonlySet<string> | null>): ServiceDrift[] {
  const out: ServiceDrift[] = [];
  for (const [service, d] of declared) {
    if (!live.has(service)) continue;
    const names = live.get(service) ?? null;
    if (names === null) {
      out.push({ service, absent: true, missing: [], extra: [], optionalUnset: [], operatorSet: [] });
      continue;
    }
    const sorted = (xs: Iterable<string>): string[] => [...xs].sort();
    out.push({
      service,
      absent: false,
      missing: sorted([...d.required].filter((n) => !names.has(n))),
      extra: sorted([...names].filter((n) => !d.required.has(n) && !d.optional.has(n) && !d.operator.has(n) && !railwayProvided(n))),
      optionalUnset: sorted([...d.optional].filter((n) => !names.has(n))),
      operatorSet: sorted([...d.operator].filter((n) => names.has(n))),
    });
  }
  return out;
}

export const hasDrift = (d: ServiceDrift): boolean => d.absent || d.missing.length > 0 || d.extra.length > 0;

/** The report's lines: one per service, then a summary. */
export function driftLines(drift: readonly ServiceDrift[]): string[] {
  const lines: string[] = [];
  for (const d of drift) {
    if (d.absent) {
      lines.push(`${d.service}: DRIFT: not a service on Railway`);
      continue;
    }
    const parts = [
      ...(d.missing.length > 0 ? [`missing ${d.missing.join(', ')}`] : []),
      ...(d.extra.length > 0 ? [`extra ${d.extra.join(', ')}`] : []),
    ];
    const optional = d.optionalUnset.length > 0 ? ` (optional, not set: ${d.optionalUnset.join(', ')})` : '';
    const operator = d.operatorSet.length > 0 ? ` (set by hand: ${d.operatorSet.join(', ')})` : '';
    lines.push(`${d.service}: ${parts.length === 0 ? 'ok' : `DRIFT: ${parts.join('; ')}`}${optional}${operator}`);
  }
  const drifted = drift.filter(hasDrift).length;
  lines.push(drifted === 0 ? `no drift in ${drift.length} service(s) (names only; values are not compared)` : `${drifted} of ${drift.length} service(s) drift from infra/railway/services.json`);
  return lines;
}

/**
 * Whether the CLI's error says that the environment has no service `service`, and nothing else: its
 * "Service '<name>' not found" (quoted with ', " or `) or "Service not found in the (selected)
 * environment". "Project not found", "Environment not found", a shell's "command not found" and the
 * like are errors, not an absent service.
 */
export function serviceNotFound(stderr: string, service: string): boolean {
  const name = service.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`\\bservice\\s+["'\`]${name}["'\`]\\s+(?:was\\s+)?not found`, 'i').test(stderr) || /\bservice not found in the (?:selected )?environment\b/i.test(stderr);
}

/** The names of one service's variables, from the Railway CLI; null when Railway has no such service. */
export async function railwayNames(service: string, environment: string, bin: string = process.env.RAILWAY_BIN ?? 'railway'): Promise<Set<string> | null> {
  const { code, stdout, stderr } = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(bin, ['variables', '--service', service, '--environment', environment, '--json'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (d: Buffer) => (out += d.toString()));
    child.stderr.on('data', (d: Buffer) => (err += d.toString()));
    child.on('error', reject);
    child.on('close', (c) => resolve({ code: c, stdout: out, stderr: err }));
  });
  if (code !== 0) {
    // The CLI's message, cut short; it names the service, never a value.
    if (serviceNotFound(stderr, service)) return null;
    throw new Error(`railway variables --service ${service} exited ${code}: ${stderr.trim().split('\n')[0]?.slice(0, 200) ?? ''}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new Error(`railway variables --service ${service} --json did not print JSON`);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(`railway variables --service ${service} --json did not print an object`);
  // Only the names are kept.
  return new Set(Object.keys(parsed));
}

/** `--names` file: `{ "<service>": ["NAME", ...] }` (a service missing from it is not checked; null: not on Railway). */
export function namesFile(text: string): Map<string, Set<string> | null> {
  const parsed = JSON.parse(text) as Record<string, unknown>;
  const out = new Map<string, Set<string> | null>();
  for (const [service, names] of Object.entries(parsed)) {
    if (names === null) out.set(service, null);
    else if (Array.isArray(names) && names.every((n) => typeof n === 'string')) out.set(service, new Set(names as string[]));
    else throw new Error(`--names: ${service} must be a list of variable names (or null)`);
  }
  return out;
}

async function main(): Promise<number> {
  let values;
  try {
    ({ values } = parseArgs({ options: { environment: { type: 'string', default: 'production' }, service: { type: 'string' }, names: { type: 'string' } }, strict: true }));
  } catch (e) {
    process.stderr.write(`${e instanceof Error ? e.message : String(e)}\nusage: railway-drift.ts [--environment production] [--service a,b] | --names <file.json>\n`);
    return 2;
  }
  const declared = declaredNames(await readFile(SERVICES_JSON, 'utf8'));
  const wanted = values.service === undefined ? null : values.service.split(',');
  const unknown = (wanted ?? []).filter((s) => !declared.has(s));
  if (unknown.length > 0) {
    process.stderr.write(`not in services.json: ${unknown.join(', ')}\n`);
    return 2;
  }
  const services = [...declared.keys()].filter((s) => wanted === null || wanted.includes(s));
  let live: Map<string, Set<string> | null>;
  try {
    if (values.names !== undefined) {
      live = namesFile(await readFile(values.names, 'utf8'));
      for (const s of [...live.keys()]) if (!services.includes(s)) live.delete(s);
    } else {
      live = new Map();
      for (const s of services) live.set(s, await railwayNames(s, values.environment));
    }
  } catch (e) {
    process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
    return 2;
  }
  const drift = variableDrift(declared, live);
  for (const line of driftLines(drift)) process.stdout.write(`${line}\n`);
  return drift.some(hasDrift) ? 1 : 0;
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  process.exitCode = await main();
}
