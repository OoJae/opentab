/**
 * The uptime check (scripts/ops/uptime.ts) and its workflow (.github/workflows/uptime.yml): what
 * counts as down, the agent card checks, the retry, and that the endpoint list cannot drift from
 * the topology. Fake fetches only; nothing here reaches a network.
 */
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  A2A_PATH,
  BUILDER_PAGES,
  CARD_KID_PREFIX,
  CCD_TAB_EXTENSION,
  cardSignatureProblem,
  checkEndpoint,
  committedCards,
  EMPTY_HELLO,
  ENDPOINTS,
  type Endpoint,
  judgeA2aHello,
  judgeHealth,
  listedTools,
  METER_TOOLS,
  pageAssets,
  summary,
  TOOLS_LIST,
  WEB_HEADS,
  WEB_JSON,
} from '../../scripts/ops/uptime.js';
import { SERVICES } from '../railway/topology.js';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const b64url = (v: unknown): string => Buffer.from(JSON.stringify(v), 'utf8').toString('base64url');
const KID = `${CARD_KID_PREFIX}ccd:4221332d34e1694168c2a0c0b3fd0f27:12801.0:${'11'.repeat(68)}`;
const SIGNATURE = { protected: b64url({ alg: 'EdDSA', kid: KID, typ: 'JOSE' }), signature: 'A'.repeat(86) };
const CARD = new TextEncoder().encode(JSON.stringify({ name: 'Meter', signatures: [SIGNATURE] }));
const SHA = createHash('sha256').update(CARD).digest('hex');
const SELLER_BASE = { health: '/healthz', agent: true, gate: true, a2a: true, pages: [], json: [], heads: [], assets: false } as const;
const METER: Endpoint = { role: 'meter', service: 'meter', ...SELLER_BASE, mcpTools: ['meter_agent', 'meter_ask'] };
const NOTARY: Endpoint = { role: 'notary', service: 'notary', ...SELLER_BASE, mcpTools: [] };
const NO_WEB = { json: [], heads: [], assets: false } as const;
const PAY: Endpoint = { role: 'pay', service: 'facilitator', health: '/healthz', agent: false, gate: false, a2a: false, mcpTools: [], pages: [], ...NO_WEB };
const APP: Endpoint = { role: 'app', service: 'web', health: '/healthz', agent: false, gate: false, a2a: false, mcpTools: [], pages: ['/build', '/guides/agent-wallet'], ...NO_WEB };
const TERMS = new Response('{"version":"ccd-tab/v1"}', { headers: { 'content-type': 'application/json' } });
const HTML = new Response('<!doctype html><div id="root"></div>', { headers: { 'content-type': 'text/html; charset=utf-8' } });

/** The gate's in-band answer to an empty hello, as Meter's and Notary's agents relay it (26 Nov 2026). */
function a2aAnswer(meta: Record<string, unknown> = { handshake: 'error', status: 400 }, error = 'invalid_hello', echo: string | null = CCD_TAB_EXTENSION): Response {
  const body = {
    jsonrpc: '2.0',
    id: 'uptime',
    result: {
      message: {
        messageId: 'm',
        role: 'ROLE_AGENT',
        parts: [{ data: { error, message: 'hello: Invalid input' }, mediaType: 'application/json' }],
        metadata: { [CCD_TAB_EXTENSION]: meta },
        extensions: [CCD_TAB_EXTENSION],
      },
    },
  };
  return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json', ...(echo === null ? {} : { 'a2a-extensions': echo }) } });
}

const toolsAnswer = (names: readonly string[]): Response => json({ jsonrpc: '2.0', id: 'uptime', result: { tools: names.map((name) => ({ name, inputSchema: { type: 'object' } })) } });

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

/**
 * A fetch answering from a table of URL → response (a function for per-call answers), recording the
 * URLs (a POST as `POST <url> <body>`).
 */
function fakeFetch(routes: Record<string, (() => Response) | Response>, calls: string[] = []): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push(init?.method === 'POST' ? `POST ${url} ${String(init.body)}` : url);
    const r = routes[url];
    if (r === undefined) throw new TypeError('fetch failed');
    return typeof r === 'function' ? r() : r.clone();
  }) as typeof fetch;
}

const json = (v: unknown, status = 200): Response => new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json' } });
const opts = (f: typeof fetch, committed: readonly string[] = [SHA]) => ({
  domain: 'example.test',
  fetch: f,
  committedCards: () => new Set(committed),
  retryDelayMs: 0,
  sleep: async () => {},
});

describe('judgeHealth', () => {
  it.each([
    ['an ok status', 200, { status: 'ok', name: 'meter', card: SHA }, null],
    ["the verifier's ok: true", 200, { ok: true }, null],
    ['a plain-text 200', 200, 'ok', null],
    ['a 503', 503, { status: 'down' }, '/healthz answered HTTP 503'],
    ['ok: false', 200, { ok: false }, '/healthz says ok: false'],
    ['a low float', 200, { status: 'degraded', alarms: ['sponsor_low_float'] }, '/healthz status degraded (alarms sponsor_low_float)'],
    ['a halted follower', 200, { status: 'degraded', follower: { halted: 'cis8 was upgraded', lag: null } }, '/healthz status degraded (follower halted: cis8 was upgraded)'],
    ['a lagging follower', 200, { status: 'degraded', follower: { halted: null, lag: '900' } }, '/healthz status degraded (follower lag 900 blocks)'],
    ['an unexpected bureau module', 200, { status: 'degraded', follower: { halted: null, lag: '1' }, bureauModule: { matches: false } }, '/healthz status degraded (follower lag 1 blocks; the bureau runs an unexpected module)'],
  ])('%s', (_name, status, body, expected) => {
    expect(judgeHealth(status, typeof body === 'string' ? body : JSON.stringify(body))).toBe(expected);
  });
});

describe('checkEndpoint', () => {
  const health = 'https://meter.example.test/healthz';
  const card = `https://meter.example.test/cards/${SHA}.json`;
  const terms = 'https://meter.example.test/.well-known/ccd-tab/terms';
  const a2a = `https://meter.example.test${A2A_PATH}`;
  const mcp = 'https://meter.example.test/mcp';
  /** A healthy Meter, with any route replaced. */
  const meter = (over: Record<string, (() => Response) | Response> = {}): Record<string, (() => Response) | Response> => ({
    [health]: json({ status: 'ok', card: SHA }),
    [card]: new Response(CARD),
    [terms]: TERMS,
    [a2a]: () => a2aAnswer(),
    [mcp]: () => toolsAnswer(['meter_agent', 'meter_ask', 'opentab_extra']),
    ...over,
  });

  it('passes a seller whose signed card is served and committed, whose gate serves its terms and answers the A2A hello, and whose MCP tools are listed', async () => {
    const calls: string[] = [];
    const x = await checkEndpoint(METER, opts(fakeFetch(meter(), calls)));
    expect(x.problems).toEqual([]);
    expect(x.retried).toBe(false);
    // After the health check, the others at once: card, terms, the A2A hello, the MCP listing.
    expect(calls).toEqual([health, card, terms, `POST ${a2a} ${EMPTY_HELLO}`, `POST ${mcp} ${TOOLS_LIST}`]);
  });

  it('sends the A2A hello and the MCP listing with the headers each protocol needs', async () => {
    const seen = new Map<string, Headers>();
    const routes = meter();
    const f = (async (input: string | URL | Request, init?: RequestInit) => {
      seen.set(String(input), new Headers(init?.headers));
      const r = routes[String(input)];
      if (r === undefined) throw new TypeError('fetch failed');
      return typeof r === 'function' ? r() : r.clone();
    }) as typeof fetch;
    expect((await checkEndpoint(METER, opts(f))).problems).toEqual([]);
    expect(seen.get(a2a)?.get('a2a-version')).toBe('1.0');
    expect(seen.get(a2a)?.get('a2a-extensions')).toBe(CCD_TAB_EXTENSION);
    expect(seen.get(a2a)?.get('content-type')).toBe('application/json');
    expect(seen.get(mcp)?.get('accept')).toBe('application/json, text/event-stream');
    // The hello carries no envelope: the gate refuses it while parsing, before any chain read.
    expect((JSON.parse(EMPTY_HELLO) as { params: { message: { parts: unknown } } }).params.message.parts).toEqual([{ data: {}, mediaType: 'application/json' }]);
  });

  it('fails a card that does not hash to its name, one that is not committed, and one without its one OpenTab signature', async () => {
    const f = fakeFetch(meter({ [card]: new Response('{"name":"Other"}') }));
    expect((await checkEndpoint(METER, opts(f))).problems).toEqual([`card ${SHA.slice(0, 8)}… does not hash to its name`]);
    expect((await checkEndpoint(METER, opts(fakeFetch(meter()), []))).problems).toEqual([`card ${SHA.slice(0, 8)}… is not committed in infra/cards/meter/`]);
    const unsigned = new TextEncoder().encode('{"name":"Meter"}');
    const sha = createHash('sha256').update(unsigned).digest('hex');
    const g = fakeFetch(meter({ [health]: json({ status: 'ok', card: sha }), [`https://meter.example.test/cards/${sha}.json`]: new Response(unsigned) }));
    expect((await checkEndpoint(METER, opts(g, [sha]))).problems).toEqual([`card ${sha.slice(0, 8)}… carries no signature`]);
  });

  it('fails a seller whose tab-gate does not answer behind the edge', async () => {
    const f = fakeFetch(meter({ [terms]: json({ error: 'bad_gateway' }, 502) }));
    expect((await checkEndpoint(METER, opts(f))).problems).toEqual(['tab-gate terms answered HTTP 502']);
  });

  it('fails an A2A endpoint that does not relay the hello to its gate, or does not echo the extension', async () => {
    const gateDown = fakeFetch(meter({ [a2a]: () => a2aAnswer({ handshake: 'error', status: 502 }, 'gate_unavailable') }));
    expect((await checkEndpoint(METER, opts(gateDown))).problems).toEqual([`A2A hello answered "error" 502 "gate_unavailable", not the gate's in-band invalid_hello 400`]);
    const noEcho = fakeFetch(meter({ [a2a]: () => a2aAnswer(undefined, undefined, null) }));
    expect((await checkEndpoint(METER, opts(noEcho))).problems).toEqual([`A2A hello answer does not echo A2A-Extensions: ${CCD_TAB_EXTENSION}`]);
    const busy = fakeFetch(meter({ [a2a]: json({ jsonrpc: '2.0', id: null, error: { code: -32603, message: 'busy, retry later' } }, 429) }));
    expect((await checkEndpoint(METER, opts(busy))).problems).toEqual(['A2A hello answered HTTP 429']);
    // Notary has no MCP tools: it is not asked for them.
    const calls: string[] = [];
    const n = (p: string): string => `https://notary.example.test${p}`;
    const notary = fakeFetch(
      { [n('/healthz')]: json({ status: 'ok', card: SHA }), [n(`/cards/${SHA}.json`)]: new Response(CARD), [n('/.well-known/ccd-tab/terms')]: TERMS, [n(A2A_PATH)]: () => a2aAnswer() },
      calls,
    );
    expect((await checkEndpoint(NOTARY, opts(notary))).problems).toEqual([]);
    expect(calls.some((c) => c.includes('/mcp'))).toBe(false);
  });

  it('fails an MCP endpoint that lacks a tool, or answers no listing', async () => {
    const lacking = fakeFetch(meter({ [mcp]: () => toolsAnswer(['meter_agent']) }));
    expect((await checkEndpoint(METER, opts(lacking))).problems).toEqual(['MCP tools/list lacks meter_ask']);
    const refused = fakeFetch(meter({ [mcp]: json({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } }, 400) }));
    expect((await checkEndpoint(METER, opts(refused))).problems).toEqual(['MCP tools/list answered HTTP 400']);
    const empty = fakeFetch(meter({ [mcp]: json({ jsonrpc: '2.0', id: 'uptime', result: {} }) }));
    expect((await checkEndpoint(METER, opts(empty))).problems).toEqual(['MCP tools/list answer lists no tools']);
  });

  it("checks the web app's builder pages", async () => {
    const ok = { 'https://app.example.test/healthz': json({ status: 'ok' }), 'https://app.example.test/build': HTML, 'https://app.example.test/guides/agent-wallet': HTML };
    expect((await checkEndpoint(APP, opts(fakeFetch(ok)))).problems).toEqual([]);
    const missing = fakeFetch({ ...ok, 'https://app.example.test/guides/agent-wallet': new Response('Not Found', { status: 404 }) });
    expect((await checkEndpoint(APP, opts(missing))).problems).toEqual(['/guides/agent-wallet answered HTTP 404']);
    const plain = fakeFetch({ ...ok, 'https://app.example.test/build': new Response('ok') });
    expect((await checkEndpoint(APP, opts(plain))).problems).toEqual(['/build is not HTML']);
  });

  it("checks the web app's configuration, agent reads, evidence record (HEAD) and every asset its page names", async () => {
    const WEB: Endpoint = { ...APP, pages: [], json: WEB_JSON, heads: WEB_HEADS, assets: true };
    const a = (p: string): string => `https://app.example.test${p}`;
    const INDEX = '<!doctype html><script type="module" crossorigin src="/assets/index-Bu.js"></script><link rel="modulepreload" href="/assets/rt-X.js"><link rel="stylesheet" href="/assets/index-Bg.css"><link rel="icon" href="/favicon.svg">';
    const routes: Record<string, (() => Response) | Response> = {
      [a('/healthz')]: json({ status: 'ok' }),
      [a('/config.json')]: json({ network: 'testnet', evidenceUrl: '/evidence/latest.json' }),
      [a('/agents.json')]: json({ format: 'opentab-agent-reads/v1', error: null, agents: [] }),
      [a('/evidence/latest.json')]: () => new Response(null, { headers: { 'content-type': 'application/json; charset=utf-8' } }),
      [a('/')]: () => new Response(INDEX, { headers: { 'content-type': 'text/html' } }),
      [a('/assets/index-Bu.js')]: () => new Response(null),
      [a('/assets/rt-X.js')]: () => new Response(null),
      [a('/assets/index-Bg.css')]: () => new Response(null),
    };
    const seen: string[] = [];
    const f = (async (input: string | URL | Request, init?: RequestInit) => {
      seen.push(`${init?.method ?? 'GET'} ${String(input).slice('https://app.example.test'.length)}`);
      const r = routes[String(input)];
      if (r === undefined) throw new TypeError('fetch failed');
      return typeof r === 'function' ? r() : r.clone();
    }) as typeof fetch;
    expect((await checkEndpoint(WEB, opts(f))).problems).toEqual([]);
    // The ~500 KB record and the hashed assets by HEAD only.
    expect(seen.sort()).toEqual(['GET /', 'GET /agents.json', 'GET /config.json', 'GET /healthz', 'HEAD /assets/index-Bg.css', 'HEAD /assets/index-Bu.js', 'HEAD /assets/rt-X.js', 'HEAD /evidence/latest.json']);

    const broken = { ...routes };
    broken[a('/agents.json')] = json({ format: 'opentab-agent-reads/v1', error: 'the node could not be read: timeout', agents: [] });
    broken[a('/evidence/latest.json')] = () => new Response('Not Found', { status: 404 });
    delete broken[a('/assets/index-Bg.css')];
    broken[a('/assets/rt-X.js')] = () => new Response(null, { status: 404 });
    broken[a('/config.json')] = new Response('<!doctype html>', { headers: { 'content-type': 'text/html' } });
    const g = (async (input: string | URL | Request) => {
      const r = broken[String(input)];
      if (r === undefined) throw new TypeError('fetch failed');
      return typeof r === 'function' ? r() : r.clone();
    }) as typeof fetch;
    expect([...(await checkEndpoint(WEB, opts(g))).problems].sort()).toEqual([
      '/agents.json reports error "the node could not be read: timeout"',
      '/assets/index-Bg.css unreachable: fetch failed',
      '/assets/rt-X.js answered HTTP 404',
      '/config.json is not a JSON object',
      'HEAD /evidence/latest.json answered HTTP 404',
    ]);
    expect(pageAssets(INDEX)).toEqual(['/assets/index-Bu.js', '/assets/rt-X.js', '/assets/index-Bg.css']);
    expect(pageAssets('<html></html>')).toEqual([]);
  });

  it('fails an agent whose /healthz names no card, and an unreachable endpoint', async () => {
    // The other checks run whatever the card check finds.
    expect((await checkEndpoint(METER, opts(fakeFetch({ [health]: json({ status: 'ok' }) })))).problems).toEqual([
      '/healthz names no card hash',
      'tab-gate terms unreachable: fetch failed',
      'A2A hello unreachable: fetch failed',
      'MCP tools/list unreachable: fetch failed',
    ]);
    expect((await checkEndpoint(METER, opts(fakeFetch(meter({ [health]: json({ status: 'ok' }) }))))).problems).toEqual(['/healthz names no card hash']);
    const down = await checkEndpoint(PAY, opts(fakeFetch({})));
    expect(down.problems).toEqual(['/healthz unreachable: fetch failed']);
    expect(down.retried).toBe(true);
  });

  it('counts an endpoint up when the second attempt passes', async () => {
    let n = 0;
    const f = fakeFetch({ 'https://pay.example.test/healthz': () => (++n === 1 ? json({ status: 'down' }, 503) : json({ status: 'ok', alarms: [] })) });
    const x = await checkEndpoint(PAY, opts(f));
    expect(x.problems).toEqual([]);
    expect(x.retried).toBe(true);
  });

  it('does not ask a non-agent for a card', async () => {
    const calls: string[] = [];
    await checkEndpoint(PAY, opts(fakeFetch({ 'https://pay.example.test/healthz': json({ status: 'ok' }) }, calls)));
    expect(calls).toEqual(['https://pay.example.test/healthz']);
  });
});

describe('the answers it checks', () => {
  it('a card signature: exactly one entry whose kid is an OpenTab CIS-8 key id', () => {
    expect(cardSignatureProblem({ signatures: [SIGNATURE] })).toBeNull();
    expect(cardSignatureProblem({})).toBe('carries no signature');
    expect(cardSignatureProblem({ signatures: [] })).toBe('carries no signature');
    expect(cardSignatureProblem({ signatures: [SIGNATURE, SIGNATURE] })).toBe('carries 2 signatures, not one');
    expect(cardSignatureProblem({ signatures: [{ protected: SIGNATURE.protected }] })).toBe('has a signature that is not { protected, signature }');
    // A stock A2A SDK's signature (a foreign key id) is not OpenTab's.
    const foreign = { protected: b64url({ alg: 'ES256', kid: 'did:web:example.com#key-1', jku: 'https://example.com/jwks.json' }), signature: 'x' };
    expect(cardSignatureProblem({ signatures: [foreign] })).toBe('has a signature whose kid "did:web:example.com#key-1" is not a urn:ccd-tab:cis8: key id');
    expect(cardSignatureProblem({ signatures: [{ protected: 'not base64url!', signature: 'x' }] })).toBe('has a signature whose kid null is not a urn:ccd-tab:cis8: key id');
  });

  it('an A2A hello answer: the in-band invalid_hello 400, with the extension echoed', async () => {
    const answer = async (r: Response): Promise<string[]> => judgeA2aHello(r.status, r.headers.get('a2a-extensions'), await r.text());
    expect(await answer(a2aAnswer())).toEqual([]);
    // The extension may be echoed among others.
    expect(await answer(a2aAnswer(undefined, undefined, `https://example.com/ext, ${CCD_TAB_EXTENSION}`))).toEqual([]);
    expect(await answer(a2aAnswer({ handshake: 'accept' }, 'x'))).toEqual([`A2A hello answered "accept" null "x", not the gate's in-band invalid_hello 400`]);
    expect(await answer(json({ jsonrpc: '2.0', id: 'uptime', error: { code: -32602, message: 'Invalid params' } }))).toEqual([
      `A2A hello answer does not echo A2A-Extensions: ${CCD_TAB_EXTENSION}`,
      'A2A hello answer is not an agent message (JSON-RPC error -32602: "Invalid params")',
    ]);
  });

  it('an MCP listing, as JSON or as a stream event', () => {
    expect(listedTools(JSON.stringify({ result: { tools: [{ name: 'meter_agent' }, { title: 'no name' }] } }))).toEqual(['meter_agent']);
    expect(listedTools(`event: message\ndata: ${JSON.stringify({ result: { tools: [{ name: 'meter_ask' }] } })}\n\n`)).toEqual(['meter_ask']);
    expect(listedTools('{"error":{}}')).toBeNull();
  });
});

describe('committed cards and the summary', () => {
  it('reads <sha256>.json names per role and ignores other files and missing roles', async () => {
    const d = await mkdtemp(path.join(tmpdir(), 'otuptime-'));
    dirs.push(d);
    await mkdir(path.join(d, 'meter'));
    await writeFile(path.join(d, 'meter', `${SHA}.json`), CARD);
    await writeFile(path.join(d, 'meter', 'README.md'), 'x');
    const cards = await committedCards(d, ['meter', 'scout']);
    expect([...(cards.get('meter') ?? [])]).toEqual([SHA]);
    expect(cards.get('scout')?.size).toBe(0);
  });

  it('every agent role has its pinned cards committed', async () => {
    const cards = await committedCards(path.join(ROOT, 'infra', 'cards'), ENDPOINTS.filter((e) => e.agent).map((e) => e.role));
    for (const e of ENDPOINTS.filter((x) => x.agent)) expect(cards.get(e.role)?.size ?? 0, e.role).toBeGreaterThan(0);
  });

  it('writes one row per endpoint and escapes table bars', () => {
    const text = summary(
      [
        { endpoint: PAY, url: 'https://pay.example.test/healthz', problems: [], ms: 120, retried: false },
        { endpoint: METER, url: 'https://meter.example.test/healthz', problems: ['a|b'], ms: 15_001, retried: true },
      ],
      'example.test',
      new Date('2026-12-09T00:00:00Z'),
    );
    expect(text).toContain('### Uptime 2026-12-09T00:00:00.000Z: 1 of 2 endpoints down');
    expect(text).toContain('| `pay.example.test` | facilitator | up | 120 ms |');
    expect(text).toContain('| `meter.example.test` | meter | **down**: a\\|b (after a retry) | 15001 ms |');
  });
});

describe('the endpoint list and the workflow', () => {
  it('covers every public service of the topology with its health check path, its gate, A2A relay and MCP tools', () => {
    const publicServices = SERVICES.filter((s) => s.publicRole !== null);
    expect(ENDPOINTS.map((e) => e.role).sort()).toEqual(publicServices.map((s) => s.publicRole).sort());
    for (const s of publicServices) {
      const e = ENDPOINTS.find((x) => x.role === s.publicRole);
      const gate = SERVICES.find((g) => g.name === `tab-gate-${s.name}`);
      const a2aUrl = gate?.env.HANDSHAKE_A2A_URL;
      const mcpTools = gate?.env.MCP_TOOLS === undefined ? [] : (JSON.parse(gate.env.MCP_TOOLS) as { name: string }[]).map((t) => t.name);
      expect(e, s.name).toEqual({
        role: s.publicRole,
        service: s.name,
        health: s.healthcheckPath,
        agent: s.env.CARDS_DIR !== undefined,
        gate: gate !== undefined,
        a2a: a2aUrl !== undefined,
        mcpTools,
        pages: s.name === 'web' ? BUILDER_PAGES : [],
        json: s.name === 'web' ? WEB_JSON : [],
        heads: s.name === 'web' ? WEB_HEADS : [],
        assets: s.name === 'web',
      });
      // The gate answers hellos at the agent's A2A endpoint, which is where the check sends one.
      if (a2aUrl !== undefined) expect(a2aUrl.endsWith(A2A_PATH), s.name).toBe(true);
    }
    // Meter's listing is the tools its gate serves.
    expect(ENDPOINTS.find((x) => x.role === 'meter')?.mcpTools).toEqual(METER_TOOLS);
    // The evidence record checked is the one the web app points `opentab verify demo` at.
    expect(WEB_HEADS).toContain(SERVICES.find((s) => s.name === 'web')?.env.EVIDENCE_URL);
  });

  it('checks pages the web app routes (not its not-found page)', async () => {
    // Loaded by path at run time: router.tsx is JSX, which this package's typecheck does not compile.
    const router = path.join(ROOT, 'apps', 'web', 'src', 'router.tsx');
    const { matchRoute } = (await import(router)) as { matchRoute: (pathname: string) => { readonly name: string } };
    for (const page of BUILDER_PAGES) expect(matchRoute(page).name, page).not.toBe('notFound');
    expect(matchRoute('/no-such-page').name).toBe('notFound');
  });

  it('runs the check every 30 minutes while the repository is private from a sparse checkout, with no secret', async () => {
    const wf = await readFile(path.join(ROOT, '.github', 'workflows', 'uptime.yml'), 'utf8');
    expect(wf).toContain("- cron: '*/30 * * * *'");
    expect(wf).toMatch(/permissions:\n {2}contents: read\n/);
    expect(wf).toContain('run: node scripts/ops/uptime.ts --domain useopentab.com');
    expect(wf).toMatch(/sparse-checkout: \|\n\s+scripts\/ops\n\s+infra\/cards\n/);
    expect(wf).not.toMatch(/secrets\./);
    // No install: the script runs on plain Node.
    expect(wf).not.toMatch(/pnpm|npm (ci|install)/);
    expect(wf).toContain('timeout-minutes: 5');
  });
});
