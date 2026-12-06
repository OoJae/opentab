/**
 * Uptime check of OpenTab's public endpoints. `.github/workflows/uptime.yml` runs it (scheduled
 * every 15 minutes), and the uptime monitor on Railway (`services/uptime`) runs `checkEndpoint` on
 * every endpoint once a minute. It needs no secret, installs nothing, reads no chain and sends HTTPS
 * GETs and HEADs, plus two read-only POSTs (an MCP `tools/list` and an empty A2A hello):
 *
 *   node scripts/ops/uptime.ts [--domain useopentab.com] [--cards-dir infra/cards]
 *
 * For each public role (`https://<role>.<domain>`), `/healthz` must answer 200 within 15 s, and a
 * JSON `status` in it must not be `degraded` or `down`: the facilitator reports a sponsor or relay
 * balance below `LOW_FLOAT_CCD` there, the indexer a halted or lagging follower or a bureau module
 * other than the expected one. Then, at once:
 *
 * - each agent: the card its `/healthz` names must be served at `/cards/<sha256>.json`, hash to that
 *   name, be one of the cards committed in `infra/cards/<role>/` (the cards whose hashes are pinned
 *   on chain) and carry exactly one signature entry whose `kid` starts with `urn:ccd-tab:cis8:`
 *   (spec §2.12). That is the shape only: whether the signature verifies under a key CIS-8 binds,
 *   Active, to the agent's owner needs the chain, and `opentab verify agents` checks it;
 * - each seller: its private tab-gate must serve the terms document through the agent's edge
 *   (`/.well-known/ccd-tab/terms`, a JSON object), and its agent must relay the handshake's A2A
 *   binding (spec §5.1) to that gate: an empty ccd-tab/v1 hello to `/a2a/v1` is answered in-band
 *   by the gate's responder with `invalid_hello` (status 400), and the answer echoes
 *   `A2A-Extensions: urn:ccd-tab:v1`. The gate refuses it before any chain read;
 * - Meter: `POST /mcp` `tools/list` (free; tab-gate's MCP endpoint through the edge) lists its
 *   `meter_*` tools;
 * - the web app: the builder pages `/build` and `/guides/agent-wallet` answer 200 with HTML. The
 *   server answers its single-page app for any path without an extension, so this shows the app is
 *   served at those paths; the pages render in the browser. `/config.json` and `/agents.json` (the
 *   runtime configuration and the server's reads of the agents) answer 200 with a JSON object, and
 *   one that carries an `error` must have it null; a HEAD of `/evidence/latest.json` (the record
 *   `opentab verify demo` checks; HEAD, because it is about 500 KB) answers 200 with JSON; and every
 *   `/assets/…` script and stylesheet the page `/` names answers a HEAD with 200, so a deployment
 *   whose page names assets it does not serve is caught.
 *
 * A failing endpoint is checked once more after 5 s before it counts, so one dropped connection
 * does not fail the run. Every failure is printed, written as a GitHub `::error` annotation and a
 * row of the job summary, and makes the exit code 1. Each request has 15 s, and an endpoint's checks
 * after its health run at once (the assets after the page that names them), so one endpoint takes
 * at most about 95 s (two attempts and the pause). Plain Node (24 or later) runs this file as it is:
 * it imports Node built-ins only and uses erasable TypeScript syntax only.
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
  /** A seller whose agent relays the handshake's A2A binding to its tab-gate (`HANDSHAKE_A2A_URL`). */
  readonly a2a: boolean;
  /** The MCP tools its tab-gate serves at `POST /mcp` through the edge (`MCP_TOOLS`), by name. */
  readonly mcpTools: readonly string[];
  /** Pages of the web app that must answer 200. */
  readonly pages: readonly string[];
  /** Routes that must answer a GET with 200 and a JSON object (whose `error`, if any, is null). */
  readonly json: readonly string[];
  /** Routes that must answer a HEAD with 200 and a JSON content type (large records). */
  readonly heads: readonly string[];
  /** Every `/assets/…` script and stylesheet the page `/` names must answer a HEAD with 200. */
  readonly assets: boolean;
}

/** Meter's paid tools (`meterMcpToolsJson()` in agents/meter/src/mcp.ts; infra/test/uptime.test.ts keeps them in step). */
export const METER_TOOLS: readonly string[] = ['meter_list_agents', 'meter_agent', 'meter_wallet_history', 'meter_badge', 'meter_list_keys', 'meter_key', 'meter_check', 'meter_ask'];
/** The web app's builder pages (apps/web/src/router.tsx). */
export const BUILDER_PAGES: readonly string[] = ['/build', '/guides/agent-wallet'];
/** The web app's runtime configuration and its reads of the agents (apps/web/server/app.ts). */
export const WEB_JSON: readonly string[] = ['/config.json', '/agents.json'];
/** The evidence record `opentab verify demo` checks (the web app's `EVIDENCE_URL`). */
export const WEB_HEADS: readonly string[] = ['/evidence/latest.json'];
/** At most this many assets of the page are checked. */
const MAX_ASSETS = 20;

const none = { a2a: false, mcpTools: [], pages: [], json: [], heads: [], assets: false } as const;

export const ENDPOINTS: readonly Endpoint[] = [
  { role: 'app', service: 'web', health: '/healthz', agent: false, gate: false, ...none, pages: BUILDER_PAGES, json: WEB_JSON, heads: WEB_HEADS, assets: true },
  { role: 'index', service: 'indexer', health: '/healthz', agent: false, gate: false, ...none },
  { role: 'pay', service: 'facilitator', health: '/healthz', agent: false, gate: false, ...none },
  { role: 'verify', service: 'verifier', health: '/healthz', agent: false, gate: false, ...none },
  { role: 'meter', service: 'meter', health: '/healthz', agent: true, gate: true, ...none, a2a: true, mcpTools: METER_TOOLS },
  { role: 'notary', service: 'notary', health: '/healthz', agent: true, gate: true, ...none, a2a: true },
  { role: 'scout', service: 'scout', health: '/healthz', agent: true, gate: false, ...none },
  { role: 'bureau', service: 'bureau', health: '/healthz', agent: true, gate: false, ...none },
  { role: 'lapse', service: 'lapse', health: '/healthz', agent: true, gate: false, ...none },
];

export const DEFAULT_DOMAIN = 'useopentab.com';
/** tab-gate's terms document (`services/tab-gate/src/terms.ts`), forwarded by the seller's edge. */
export const TERMS_PATH = '/.well-known/ccd-tab/terms';
/** Where OpenTab's agents serve A2A JSON-RPC, as their cards and `HANDSHAKE_A2A_URL` name it. */
export const A2A_PATH = '/a2a/v1';
/** tab-gate's MCP endpoint, forwarded by the seller's edge. */
export const MCP_PATH = '/mcp';
/** The ccd-tab/v1 A2A extension (spec §5.1). */
export const CCD_TAB_EXTENSION = 'urn:ccd-tab:v1';
/** The kid prefix of an OpenTab card signature (spec §2.12). */
export const CARD_KID_PREFIX = 'urn:ccd-tab:cis8:';
const TIMEOUT_MS = 15_000;
const CARD_FILE = /^([0-9a-f]{64})\.json$/;
const HASH = /^[0-9a-f]{64}$/;
const BASE64URL = /^[A-Za-z0-9_-]+$/;

/** A hello with no envelope: the agent relays it, and the gate refuses it while parsing (no chain read). */
export const EMPTY_HELLO = JSON.stringify({
  jsonrpc: '2.0',
  id: 'uptime',
  method: 'SendMessage',
  params: {
    message: {
      messageId: 'uptime',
      role: 'ROLE_USER',
      extensions: [CCD_TAB_EXTENSION],
      metadata: { [CCD_TAB_EXTENSION]: { handshake: 'hello' } },
      parts: [{ data: {}, mediaType: 'application/json' }],
    },
  },
});
export const TOOLS_LIST = JSON.stringify({ jsonrpc: '2.0', id: 'uptime', method: 'tools/list', params: {} });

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

/** A served string quoted for a report: JSON escapes control characters, and it is cut short. */
const quote = (v: unknown): string => JSON.stringify(typeof v === 'string' ? v.slice(0, 80) : (v ?? null));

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

/**
 * Why a served card's signatures are not one OpenTab entry, or null: `signatures` must hold exactly
 * one `{ protected, signature }` whose base64url protected header names a `kid` starting with
 * `urn:ccd-tab:cis8:`. The shape only; `opentab verify agents` verifies the signature on chain.
 * Exactly one, because each of OpenTab's cards carries one: a foreign entry next to it, which spec
 * §2.12 allows, fails this check, so relax it before re-pinning a card that carries one.
 */
export function cardSignatureProblem(card: unknown): string | null {
  const list = isObject(card) ? card.signatures : undefined;
  if (!Array.isArray(list) || list.length === 0) return 'carries no signature';
  if (list.length !== 1) return `carries ${list.length} signatures, not one`;
  const entry: unknown = list[0];
  if (!isObject(entry) || typeof entry.protected !== 'string' || typeof entry.signature !== 'string') return 'has a signature that is not { protected, signature }';
  const header = BASE64URL.test(entry.protected) ? parseJson(Buffer.from(entry.protected, 'base64url').toString('utf8')) : undefined;
  const kid = isObject(header) ? header.kid : undefined;
  if (typeof kid !== 'string' || !kid.startsWith(CARD_KID_PREFIX)) return `has a signature whose kid ${quote(kid)} is not a ${CARD_KID_PREFIX} key id`;
  return null;
}

/**
 * Why the agent's answer to {@link EMPTY_HELLO} is not the gate's in-band `invalid_hello` (400) with
 * `A2A-Extensions` echoed; empty when it is. Another in-band error is reported with its code, for
 * example `gate_unavailable` 502: the agent could not reach its gate.
 */
export function judgeA2aHello(status: number, extensions: string | null, text: string): string[] {
  if (status !== 200) return [`A2A hello answered HTTP ${status}`];
  const problems: string[] = [];
  const echoed = (extensions ?? '').split(',').map((s) => s.trim());
  if (!echoed.includes(CCD_TAB_EXTENSION)) problems.push(`A2A hello answer does not echo A2A-Extensions: ${CCD_TAB_EXTENSION}`);
  const body = parseJson(text);
  const result = isObject(body) ? body.result : undefined;
  const message = isObject(result) ? result.message : undefined;
  if (!isObject(message)) {
    const error = isObject(body) && isObject(body.error) ? ` (JSON-RPC error ${quote(body.error.code)}: ${quote(body.error.message)})` : '';
    return [...problems, `A2A hello answer is not an agent message${error}`];
  }
  const meta = isObject(message.metadata) ? message.metadata[CCD_TAB_EXTENSION] : undefined;
  const parts = Array.isArray(message.parts) ? message.parts : [];
  const data = isObject(parts[0]) && isObject(parts[0].data) ? parts[0].data : undefined;
  const code = data?.error;
  const inBand = isObject(meta) ? meta : {};
  if (inBand.handshake !== 'error' || inBand.status !== 400 || code !== 'invalid_hello') {
    problems.push(`A2A hello answered ${quote(inBand.handshake)} ${quote(inBand.status)} ${quote(code)}, not the gate's in-band invalid_hello 400`);
  }
  return problems;
}

/** The tools a `tools/list` answer names (JSON, or the first `data:` event of a stream). */
export function listedTools(text: string): string[] | null {
  const event = /^data: ?(.*)$/m.exec(text);
  const body = parseJson(event === null ? text : (event[1] ?? ''));
  const result = isObject(body) ? body.result : undefined;
  const tools = isObject(result) && Array.isArray(result.tools) ? result.tools : null;
  return tools === null ? null : tools.flatMap((t) => (isObject(t) && typeof t.name === 'string' ? [t.name] : []));
}

interface Answer {
  readonly status: number;
  readonly headers: Headers;
  readonly bytes: Uint8Array;
}

async function request(f: typeof fetch, url: string, post?: { readonly body: string; readonly headers: Record<string, string> }): Promise<Answer> {
  const res = await f(url, {
    method: post === undefined ? 'GET' : 'POST',
    redirect: 'manual',
    headers: { 'user-agent': 'opentab-uptime', ...(post === undefined ? {} : { 'content-type': 'application/json', ...post.headers }) },
    ...(post === undefined ? {} : { body: post.body }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  return { status: res.status, headers: res.headers, bytes: new Uint8Array(await res.arrayBuffer()) };
}

/** A HEAD: the status and headers only. */
async function head(f: typeof fetch, url: string): Promise<{ readonly status: number; readonly headers: Headers }> {
  const res = await f(url, { method: 'HEAD', redirect: 'manual', headers: { 'user-agent': 'opentab-uptime' }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  await res.body?.cancel().catch(() => undefined);
  return { status: res.status, headers: res.headers };
}

/** The `/assets/…` scripts and stylesheets an HTML page names (`src` and `href`), once each. */
export function pageAssets(html: string): string[] {
  const out = new Set<string>();
  for (const m of html.matchAll(/\b(?:src|href)="(\/assets\/[A-Za-z0-9._/-]+)"/g)) out.add(m[1] as string);
  return [...out];
}

const text = (a: Answer): string => new TextDecoder().decode(a.bytes);
const errorText = (e: unknown): string => (e instanceof Error ? (e.name === 'TimeoutError' ? `no answer within ${TIMEOUT_MS / 1000} s` : e.message) : String(e));

/** One attempt at one endpoint: its health, then its other checks at once. */
async function attempt(e: Endpoint, base: string, o: CheckOptions): Promise<string[]> {
  const f = o.fetch ?? fetch;
  let health: Answer;
  try {
    health = await request(f, `${base}${e.health}`);
  } catch (err) {
    return [`/healthz unreachable: ${errorText(err)}`];
  }
  const verdict = judgeHealth(health.status, text(health));
  // A service that does not answer its health check is down; its other routes add nothing.
  if (health.status !== 200) return verdict === null ? [] : [verdict];
  const checks = await Promise.all([
    e.agent ? cardProblems(e, f, base, parseJson(text(health)), o) : [],
    e.gate ? gateProblems(f, base) : [],
    e.a2a ? a2aProblems(f, base) : [],
    e.mcpTools.length > 0 ? mcpProblems(f, base, e.mcpTools) : [],
    pageProblems(f, base, e.pages),
    jsonProblems(f, base, e.json),
    headProblems(f, base, e.heads),
    e.assets ? assetProblems(f, base) : [],
  ]);
  return [...(verdict === null ? [] : [verdict]), ...checks.flat()];
}

/** Routes that answer a JSON object; one with an `error` must have it null. */
async function jsonProblems(f: typeof fetch, base: string, paths: readonly string[]): Promise<string[]> {
  const out = await Promise.all(
    paths.map(async (p) => {
      try {
        const res = await request(f, `${base}${p}`);
        if (res.status !== 200) return [`${p} answered HTTP ${res.status}`];
        const body = parseJson(text(res));
        if (!isObject(body)) return [`${p} is not a JSON object`];
        return body.error === undefined || body.error === null ? [] : [`${p} reports error ${quote(body.error)}`];
      } catch (err) {
        return [`${p} unreachable: ${errorText(err)}`];
      }
    }),
  );
  return out.flat();
}

/** Large records, by HEAD: 200 with a JSON content type. */
async function headProblems(f: typeof fetch, base: string, paths: readonly string[]): Promise<string[]> {
  const out = await Promise.all(
    paths.map(async (p) => {
      try {
        const res = await head(f, `${base}${p}`);
        if (res.status !== 200) return [`HEAD ${p} answered HTTP ${res.status}`];
        return (res.headers.get('content-type') ?? '').startsWith('application/json') ? [] : [`HEAD ${p} is not JSON`];
      } catch (err) {
        return [`HEAD ${p} unreachable: ${errorText(err)}`];
      }
    }),
  );
  return out.flat();
}

/** The page `/` and every `/assets/…` file it names (HEAD, 200). */
async function assetProblems(f: typeof fetch, base: string): Promise<string[]> {
  let names: string[];
  try {
    const page = await request(f, `${base}/`);
    if (page.status !== 200) return [`/ answered HTTP ${page.status}`];
    names = pageAssets(text(page));
  } catch (err) {
    return [`/ unreachable: ${errorText(err)}`];
  }
  if (names.length === 0) return ['/ names no /assets/ script or stylesheet'];
  const out = await Promise.all(
    names.slice(0, MAX_ASSETS).map(async (a) => {
      try {
        const res = await head(f, `${base}${a}`);
        return res.status === 200 ? [] : [`${a} answered HTTP ${res.status}`];
      } catch (err) {
        return [`${a} unreachable: ${errorText(err)}`];
      }
    }),
  );
  return out.flat();
}

/** The card an agent's `/healthz` names: served, hashing to its name, a JSON object with one OpenTab signature, committed. */
async function cardProblems(e: Endpoint, f: typeof fetch, base: string, health: unknown, o: CheckOptions): Promise<string[]> {
  const sha = isObject(health) && typeof health.card === 'string' ? health.card : null;
  if (sha === null || !HASH.test(sha)) return ['/healthz names no card hash'];
  const name = `card ${sha.slice(0, 8)}…`;
  const problems: string[] = [];
  try {
    const card = await request(f, `${base}/cards/${sha}.json`);
    const json = parseJson(text(card));
    if (card.status !== 200) problems.push(`${name} answered HTTP ${card.status}`);
    else if (createHash('sha256').update(card.bytes).digest('hex') !== sha) problems.push(`${name} does not hash to its name`);
    else if (!isObject(json)) problems.push(`${name} is not a JSON object`);
    else {
      const unsigned = cardSignatureProblem(json);
      if (unsigned !== null) problems.push(`${name} ${unsigned}`);
    }
  } catch (err) {
    problems.push(`${name} unreachable: ${errorText(err)}`);
  }
  if (!o.committedCards(e.role).has(sha)) problems.push(`${name} is not committed in infra/cards/${e.role}/`);
  return problems;
}

/** The seller's private tab-gate, through the edge: the terms document is a JSON object. */
async function gateProblems(f: typeof fetch, base: string): Promise<string[]> {
  try {
    const terms = await request(f, `${base}${TERMS_PATH}`);
    if (terms.status !== 200) return [`tab-gate terms answered HTTP ${terms.status}`];
    return isObject(parseJson(text(terms))) ? [] : ['tab-gate terms are not a JSON object'];
  } catch (err) {
    return [`tab-gate terms unreachable: ${errorText(err)}`];
  }
}

/** The agent's A2A endpoint relays an empty hello to its tab-gate, which refuses it in-band. */
async function a2aProblems(f: typeof fetch, base: string): Promise<string[]> {
  try {
    const res = await request(f, `${base}${A2A_PATH}`, { body: EMPTY_HELLO, headers: { 'a2a-version': '1.0', 'a2a-extensions': CCD_TAB_EXTENSION } });
    return judgeA2aHello(res.status, res.headers.get('a2a-extensions'), text(res));
  } catch (err) {
    return [`A2A hello unreachable: ${errorText(err)}`];
  }
}

/** tab-gate's MCP endpoint, through the edge: `tools/list` names every expected tool. */
async function mcpProblems(f: typeof fetch, base: string, expected: readonly string[]): Promise<string[]> {
  try {
    const res = await request(f, `${base}${MCP_PATH}`, { body: TOOLS_LIST, headers: { accept: 'application/json, text/event-stream' } });
    if (res.status !== 200) return [`MCP tools/list answered HTTP ${res.status}`];
    const names = listedTools(text(res));
    if (names === null) return ['MCP tools/list answer lists no tools'];
    const missing = expected.filter((t) => !names.includes(t));
    return missing.length === 0 ? [] : [`MCP tools/list lacks ${missing.join(', ')}`];
  } catch (err) {
    return [`MCP tools/list unreachable: ${errorText(err)}`];
  }
}

/** Pages of the web app: 200 with HTML. */
async function pageProblems(f: typeof fetch, base: string, pages: readonly string[]): Promise<string[]> {
  const out = await Promise.all(
    pages.map(async (page) => {
      try {
        const res = await request(f, `${base}${page}`);
        if (res.status !== 200) return [`${page} answered HTTP ${res.status}`];
        return (res.headers.get('content-type') ?? '').startsWith('text/html') ? [] : [`${page} is not HTML`];
      } catch (err) {
        return [`${page} unreachable: ${errorText(err)}`];
      }
    }),
  );
  return out.flat();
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
