/**
 * Uptime check of OpenTab's public endpoints. `.github/workflows/uptime.yml` runs it every 15
 * minutes; it needs no secret and sends nothing but HTTPS GETs:
 *
 *   node scripts/ops/uptime.ts [--domain useopentab.com] [--cards-dir infra/cards]
 *
 * For each public role (`https://<role>.<domain>`), `/healthz` must answer 200 within 15 s, and a
 * JSON `status` in it must not be `degraded` or `down`: the facilitator reports a sponsor or relay
 * balance below `LOW_FLOAT_CCD` there, the indexer a halted or lagging follower or a bureau module
 * other than the expected one. For each agent, the card its `/healthz` names must be served at
 * `/cards/<sha256>.json`, hash to that name and be one of the cards committed in
 * `infra/cards/<role>/` (the cards whose hashes are pinned on chain). For each seller, its private
 * tab-gate must serve the terms document through the agent's edge
 * (`/.well-known/ccd-tab/terms`, a JSON object).
 *
 * A failing endpoint is checked once more after 5 s before it counts, so one dropped connection
 * does not fail the run. Every failure is printed, written as a GitHub `::error` annotation and a
 * row of the job summary, and makes the exit code 1. Plain Node (24 or later) runs this file as it
 * is: it imports Node built-ins only and uses erasable TypeScript syntax only.
 */
import { createHash } from 'node:crypto';
import { appendFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';

/** A public endpoint: `https://<role>.<domain>`, served by one Railway service (infra/railway/topology.ts). */
export interface Endpoint {
  readonly role: string;
  readonly service: string;
  readonly health: string;
  /** Serves an A2A Agent Card at `/cards/<sha256>.json` and names the current one in `/healthz`. */
  readonly agent: boolean;
  /** A seller whose edge forwards the terms document from its private tab-gate. */
  readonly gate: boolean;
}

export const ENDPOINTS: readonly Endpoint[] = [
  { role: 'app', service: 'web', health: '/healthz', agent: false, gate: false },
  { role: 'index', service: 'indexer', health: '/healthz', agent: false, gate: false },
  { role: 'pay', service: 'facilitator', health: '/healthz', agent: false, gate: false },
  { role: 'verify', service: 'verifier', health: '/healthz', agent: false, gate: false },
  { role: 'meter', service: 'meter', health: '/healthz', agent: true, gate: true },
  { role: 'notary', service: 'notary', health: '/healthz', agent: true, gate: true },
  { role: 'scout', service: 'scout', health: '/healthz', agent: true, gate: false },
  { role: 'bureau', service: 'bureau', health: '/healthz', agent: true, gate: false },
  { role: 'lapse', service: 'lapse', health: '/healthz', agent: true, gate: false },
];

export const DEFAULT_DOMAIN = 'useopentab.com';
/** tab-gate's terms document (`services/tab-gate/src/terms.ts`), forwarded by the seller's edge. */
export const TERMS_PATH = '/.well-known/ccd-tab/terms';
const TIMEOUT_MS = 15_000;
const CARD_FILE = /^([0-9a-f]{64})\.json$/;
const HASH = /^[0-9a-f]{64}$/;

export interface Outcome {
  readonly endpoint: Endpoint;
  readonly url: string;
  /** Empty when the endpoint is up. */
  readonly problems: readonly string[];
  readonly ms: number;
  /** Whether the result is that of the second attempt. */
  readonly retried: boolean;
}

export interface CheckOptions {
  readonly domain: string;
  /** The committed card hashes of a role (`infra/cards/<role>/<sha256>.json`). */
  readonly committedCards: (role: string) => ReadonlySet<string>;
  readonly fetch?: typeof fetch;
  readonly retryDelayMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * Why a `/healthz` answer counts as down, or null when it is up. A JSON body with `status` must say
 * `ok`, and one with a boolean `ok` must say true; any other 200 body is up.
 */
export function judgeHealth(status: number, text: string): string | null {
  if (status !== 200) return `/healthz answered HTTP ${status}`;
  const body = parseJson(text);
  if (!isObject(body)) return null;
  if (typeof body.ok === 'boolean' && !body.ok) return '/healthz says ok: false';
  if (body.status === undefined || body.status === 'ok') return null;
  const why: string[] = [];
  if (Array.isArray(body.alarms) && body.alarms.length > 0) why.push(`alarms ${body.alarms.map(String).join(', ')}`);
  const follower = body.follower;
  if (isObject(follower)) {
    if (typeof follower.halted === 'string') why.push(`follower halted: ${follower.halted.slice(0, 160)}`);
    else if (typeof follower.lag === 'string') why.push(`follower lag ${follower.lag} blocks`);
  }
  if (isObject(body.bureauModule) && body.bureauModule.matches === false) why.push('the bureau runs an unexpected module');
  return `/healthz status ${String(body.status)}${why.length > 0 ? ` (${why.join('; ')})` : ''}`;
}

async function get(f: typeof fetch, url: string): Promise<{ status: number; bytes: Uint8Array }> {
  const res = await f(url, { redirect: 'manual', headers: { 'user-agent': 'opentab-uptime' }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  return { status: res.status, bytes: new Uint8Array(await res.arrayBuffer()) };
}

const errorText = (e: unknown): string => (e instanceof Error ? (e.name === 'TimeoutError' ? `no answer within ${TIMEOUT_MS / 1000} s` : e.message) : String(e));

/** One attempt at one endpoint: its health, an agent's current card, a seller's tab-gate. */
async function attempt(e: Endpoint, base: string, o: CheckOptions): Promise<string[]> {
  const f = o.fetch ?? fetch;
  let health: { status: number; bytes: Uint8Array };
  try {
    health = await get(f, `${base}${e.health}`);
  } catch (err) {
    return [`/healthz unreachable: ${errorText(err)}`];
  }
  const text = new TextDecoder().decode(health.bytes);
  const verdict = judgeHealth(health.status, text);
  const problems = verdict === null ? [] : [verdict];
  // A service that does not answer its health check is down; its other routes add nothing.
  if (health.status !== 200) return problems;
  if (e.agent) problems.push(...(await cardProblems(e, f, base, parseJson(text), o)));
  if (e.gate) problems.push(...(await gateProblems(f, base)));
  return problems;
}

/** The card an agent's `/healthz` names: served, hashing to its name, a JSON object, committed. */
async function cardProblems(e: Endpoint, f: typeof fetch, base: string, health: unknown, o: CheckOptions): Promise<string[]> {
  const sha = isObject(health) && typeof health.card === 'string' ? health.card : null;
  if (sha === null || !HASH.test(sha)) return ['/healthz names no card hash'];
  const name = `card ${sha.slice(0, 8)}…`;
  const problems: string[] = [];
  try {
    const card = await get(f, `${base}/cards/${sha}.json`);
    if (card.status !== 200) problems.push(`${name} answered HTTP ${card.status}`);
    else if (createHash('sha256').update(card.bytes).digest('hex') !== sha) problems.push(`${name} does not hash to its name`);
    else if (!isObject(parseJson(new TextDecoder().decode(card.bytes)))) problems.push(`${name} is not a JSON object`);
  } catch (err) {
    problems.push(`${name} unreachable: ${errorText(err)}`);
  }
  if (!o.committedCards(e.role).has(sha)) problems.push(`${name} is not committed in infra/cards/${e.role}/`);
  return problems;
}

/** The seller's private tab-gate, through the edge: the terms document is a JSON object. */
async function gateProblems(f: typeof fetch, base: string): Promise<string[]> {
  try {
    const terms = await get(f, `${base}${TERMS_PATH}`);
    if (terms.status !== 200) return [`tab-gate terms answered HTTP ${terms.status}`];
    return isObject(parseJson(new TextDecoder().decode(terms.bytes))) ? [] : ['tab-gate terms are not a JSON object'];
  } catch (err) {
    return [`tab-gate terms unreachable: ${errorText(err)}`];
  }
}

/** Checks one endpoint, once more after `retryDelayMs` (default 5 s) when the first attempt fails. */
export async function checkEndpoint(e: Endpoint, o: CheckOptions): Promise<Outcome> {
  const now = o.now ?? Date.now;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const base = `https://${e.role}.${o.domain}`;
  const started = now();
  let problems = await attempt(e, base, o);
  let retried = false;
  if (problems.length > 0) {
    await sleep(o.retryDelayMs ?? 5_000);
    problems = await attempt(e, base, o);
    retried = true;
  }
  return { endpoint: e, url: `${base}${e.health}`, problems, ms: now() - started, retried };
}

/** The card hashes committed for each role, read from `<cardsDir>/<role>/<sha256>.json` (none is fine). */
export async function committedCards(cardsDir: string, roles: readonly string[]): Promise<Map<string, Set<string>>> {
  const out = new Map<string, Set<string>>();
  for (const role of roles) {
    const names = await readdir(path.join(cardsDir, role)).catch(() => [] as string[]);
    out.set(role, new Set(names.flatMap((n) => CARD_FILE.exec(n)?.slice(1, 2) ?? [])));
  }
  return out;
}

/** The job summary: one row per endpoint. */
export function summary(outcomes: readonly Outcome[], domain: string, at: Date): string {
  const down = outcomes.filter((x) => x.problems.length > 0).length;
  const rows = outcomes.map((x) => {
    const state = x.problems.length === 0 ? 'up' : `**down**: ${x.problems.join('; ').replaceAll('|', '\\|')}`;
    return `| \`${x.endpoint.role}.${domain}\` | ${x.endpoint.service} | ${state}${x.retried ? ' (after a retry)' : ''} | ${x.ms} ms |`;
  });
  return [
    `### Uptime ${at.toISOString()}: ${down === 0 ? `all ${outcomes.length} endpoints up` : `${down} of ${outcomes.length} endpoints down`}`,
    '',
    '| Endpoint | Service | State | Time |',
    '|---|---|---|---|',
    ...rows,
    '',
  ].join('\n');
}

async function main(): Promise<number> {
  const { values } = parseArgs({ options: { domain: { type: 'string' }, 'cards-dir': { type: 'string' } }, strict: true });
  const domain = values.domain ?? DEFAULT_DOMAIN;
  const cardsDir = values['cards-dir'] ?? path.resolve(import.meta.dirname, '..', '..', 'infra', 'cards');
  const cards = await committedCards(cardsDir, ENDPOINTS.filter((e) => e.agent).map((e) => e.role));
  const outcomes = await Promise.all(ENDPOINTS.map((e) => checkEndpoint(e, { domain, committedCards: (role) => cards.get(role) ?? new Set() })));
  for (const x of outcomes) {
    const line = x.problems.length === 0 ? 'up' : `DOWN: ${x.problems.join('; ')}`;
    process.stdout.write(`${`${x.endpoint.role}.${domain}`.padEnd(28)} ${line}${x.retried ? ' (after a retry)' : ''} [${x.ms} ms]\n`);
    if (process.env.GITHUB_ACTIONS === 'true') {
      for (const p of x.problems) process.stdout.write(`::error title=${x.endpoint.role}.${domain} is down::${p.replaceAll('\n', ' ')}\n`);
    }
  }
  if (process.env.GITHUB_STEP_SUMMARY !== undefined) await appendFile(process.env.GITHUB_STEP_SUMMARY, summary(outcomes, domain, new Date()));
  return outcomes.some((x) => x.problems.length > 0) ? 1 : 0;
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  process.exitCode = await main();
}
