/**
 * The server's run records (`/evidence/*`): `latest.json` is the newest hosted record, else the
 * newest default-path record, `index.json` lists every record, and `<id>.json` opens one record by
 * its run id, from one allow-listed directory and nothing else.
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { contentSecurityPolicy, createWebServer, routeClass } from '../server/app.js';
import { connectOrigins, DEFAULT_EVIDENCE_DIR, DEFAULT_NODE_URL, loadServerConfig } from '../server/config.js';
import { listEvidence } from '../server/evidence.js';
import { jsonLogger } from '../server/log.js';
import { evidenceIndexSchema, evidenceKind, isEvidenceId, latestOf, newestFirst } from '../src/lib/evidence.js';
import { runtimeConfig } from './fakes.js';

const env = {
  INDEXER_URL: 'https://indexer.opentab.example',
  FACILITATOR_URL: 'https://facilitator.opentab.example',
  VERIFIER_URL: 'https://verifier.opentab.example',
  BUREAU_INDEX: '13064',
};

const SECRET = 'SECRET-OUTSIDE-THE-EVIDENCE-DIRECTORY';
const record = (id: string): string => JSON.stringify({ format: 'opentab-evidence/v1', run: { id } });

/** Run ids the golden-path runner writes, oldest first: two default-path runs and two extended ones. */
const DEFAULT_OLD = '2026-11-19-golden-path-222502Z';
const EXTENDED_SAME_DAY = '2026-11-20-golden-path-extended-082242Z';
const DEFAULT_NEW = '2026-11-20-golden-path-083936Z';
const EXTENDED_NEWER = '2026-11-21-golden-path-extended-010101Z';
/** A hosted record (scripts/evidence/hosted-bundle.ts), older than EXTENDED_NEWER. */
const HOSTED = '2026-11-20-hosted-203920Z';
/** A contract-ops record (e2e/testnet/contract-ops.ts): CI's closeLine, pruneExpired, raiseLimit and closeTab. */
const OPS = '2026-11-25-contract-ops-223956Z';
/** An EVM line record (e2e/testnet/evm-line.ts). */
const EVM = '2026-12-07-evm-line-190501Z';
/** A kill-switch record (e2e/testnet/kill-switch.ts). */
const KILL = '2026-12-06-kill-switch-165316Z';

describe('run record ids', () => {
  it('accepts the golden-path, hosted, repair and contract-ops runners’ ids only', () => {
    for (const id of [DEFAULT_OLD, DEFAULT_NEW, EXTENDED_SAME_DAY, EXTENDED_NEWER, HOSTED, OPS, EVM, KILL, '2026-11-26-notary-repair-071734Z']) expect(isEvidenceId(id), id).toBe(true);
    for (const id of [
      // A partial record and another runner's file are never served.
      `${OPS}-partial`,
      '2026-11-25-contract-ops-extended-223956Z',
      `${EVM}-partial`,
      '2026-12-07-evm-line-extended-190501Z',
      `${KILL}-partial`,
      '2026-12-06-kill-switch-extended-165316Z',
      '2026-11-28-euro-reconcile-190458Z',
      '2026-11-20-hosted-extended-203920Z',
      '2026-11-20-golden-path-hosted-203920Z',
      '2026-11-20-hosted-20392Z',
      '2026-11-20-HOSTED-203920Z',
      `${HOSTED}.json`,
      '',
      'latest',
      'index',
      '../2026-11-20-golden-path-083936Z',
      '2026-11-20-golden-path-083936Z.json',
      '2026-11-20-golden-path-083936Z.tmp',
      '2026-11-20-GOLDEN-PATH-083936Z',
      '2026-11-20-golden-path-83936Z',
      '2026-11-20-golden-path-other-083936Z',
      '2026-11-20-golden-path-083936Z/x',
      '2026-11-20-golden-path-083936Z\u0000',
      ` ${DEFAULT_NEW}`,
    ]) {
      expect(isEvidenceId(id), JSON.stringify(id)).toBe(false);
    }
  });

  it('tells default-path records from extended and hosted ones', () => {
    expect(evidenceKind(DEFAULT_NEW)).toBe('default');
    expect(evidenceKind(EXTENDED_SAME_DAY)).toBe('extended');
    expect(evidenceKind(HOSTED)).toBe('hosted');
    expect(evidenceKind(OPS)).toBe('ops');
    expect(evidenceKind(EVM)).toBe('evm');
    expect(evidenceKind(KILL)).toBe('kill');
    expect(evidenceKind('2026-11-26-notary-repair-071734Z')).toBe('repair');
  });

  it('orders a contract-ops record by its date and time, and never serves it as latest', () => {
    const ids = [DEFAULT_NEW, OPS, HOSTED].sort(newestFirst);
    expect(ids).toEqual([OPS, HOSTED, DEFAULT_NEW]);
    expect(latestOf(ids)).toBe(HOSTED);
    expect(latestOf([OPS])).toBeNull();
    expect([OPS, EVM, HOSTED].sort(newestFirst)).toEqual([EVM, OPS, HOSTED]);
    expect(latestOf([EVM])).toBeNull();
    expect([KILL, EVM, OPS].sort(newestFirst)).toEqual([EVM, KILL, OPS]);
    expect(latestOf([KILL])).toBeNull();
  });

  it('orders by date and time whatever the kind, and picks the newest hosted record as latest, else the newest default-path one', () => {
    const ids = [DEFAULT_OLD, HOSTED, EXTENDED_SAME_DAY, DEFAULT_NEW, EXTENDED_NEWER].sort(newestFirst);
    expect(ids).toEqual([EXTENDED_NEWER, HOSTED, DEFAULT_NEW, EXTENDED_SAME_DAY, DEFAULT_OLD]);
    expect(latestOf(ids)).toBe(HOSTED);
    expect(latestOf(ids.filter((id) => id !== HOSTED))).toBe(DEFAULT_NEW);
    expect(latestOf([EXTENDED_NEWER])).toBeNull();
    // A newer default-path record does not replace a hosted one: the hosted agents' activity is the demo.
    expect(latestOf(['2026-11-30-golden-path-000000Z', HOSTED].sort(newestFirst))).toBe(HOSTED);
  });
});

describe('server configuration for evidence and the node', () => {
  it('defaults to the repository’s e2e/runs and the public testnet node', () => {
    const c = loadServerConfig(env);
    expect(c.evidenceDir).toBe(DEFAULT_EVIDENCE_DIR);
    expect(DEFAULT_EVIDENCE_DIR.endsWith(join('e2e', 'runs'))).toBe(true);
    expect(c.runtime.nodeUrl).toBe(DEFAULT_NODE_URL);
    expect(DEFAULT_NODE_URL).toBe('https://grpc.testnet.concordium.com:20000');
  });

  it('reads EVIDENCE_DIR and NODE_URL', () => {
    const c = loadServerConfig({ ...env, EVIDENCE_DIR: '/srv/runs', NODE_URL: 'https://node.opentab.example:20000/' });
    expect(c.evidenceDir).toBe('/srv/runs');
    expect(c.runtime.nodeUrl).toBe('https://node.opentab.example:20000');
  });

  it('refuses a node URL that is not https and names only the variable', () => {
    expect(() => loadServerConfig({ ...env, NODE_URL: 'http://node.opentab.example:20000' })).toThrow(/NODE_URL/);
    expect(() => loadServerConfig({ ...env, NODE_URL: 'https://node.opentab.example/?x=1' })).toThrow(/NODE_URL/);
  });

  it('lets the browser reach the node and nothing else new (connect-src)', () => {
    expect(connectOrigins({ ...runtimeConfig, nodeUrl: 'https://node.opentab.example:20000' })).toContain('https://node.opentab.example:20000');
    const csp = contentSecurityPolicy({ ...runtimeConfig, nodeUrl: 'https://node.opentab.example:20000' });
    expect(csp).toContain(
      "connect-src 'self' https://facilitator.opentab.example https://indexer.opentab.example https://node.opentab.example:20000 https://verifier.opentab.example",
    );
    expect(csp).toContain("script-src 'self' 'wasm-unsafe-eval'");
    expect(csp).not.toContain('unsafe-inline');
    expect(csp).not.toMatch(/'unsafe-eval'/);
  });
});

describe('/evidence/* from the evidence directory', () => {
  let root: string;
  let dir: string;
  let dist: string;
  let app: ReturnType<typeof createWebServer>;

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'opentab-evidence-'));
    dir = join(root, 'runs');
    dist = join(root, 'dist');
    mkdirSync(dir);
    mkdirSync(join(dist, 'evidence'), { recursive: true });
    writeFileSync(join(dist, 'index.html'), '<!doctype html><title>OpenTab</title><div id="root"></div>');
    writeFileSync(join(dist, 'evidence', 'latest.json'), '{"from":"the build"}');
    writeFileSync(join(root, 'secret.json'), SECRET);
    for (const id of [DEFAULT_OLD, EXTENDED_SAME_DAY, DEFAULT_NEW, EXTENDED_NEWER]) writeFileSync(join(dir, `${id}.json`), record(id));
    // A second directory that also holds a hosted record.
    mkdirSync(join(root, 'with-hosted'));
    for (const id of [DEFAULT_NEW, EXTENDED_NEWER, HOSTED]) writeFileSync(join(root, 'with-hosted', `${id}.json`), record(id));
    // Never served: the runner's summary, a half-written record, other names, a directory, a link out.
    writeFileSync(join(dir, `${DEFAULT_NEW}.md`), SECRET);
    writeFileSync(join(dir, '2026-11-22-golden-path-000000Z.tmp.json'), SECRET);
    writeFileSync(join(dir, 'notes.json'), SECRET);
    mkdirSync(join(dir, '2026-11-23-golden-path-000000Z.json'));
    symlinkSync(join(root, 'secret.json'), join(dir, '2026-11-24-golden-path-000000Z.json'));
    app = createWebServer({ runtime: runtimeConfig, distDir: dist, evidenceDir: dir, logger: jsonLogger(() => undefined), now: () => 0 });
  });

  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it('serves the newest default-path record as latest.json, not a newer extended one', async () => {
    const res = await app.request('/evidence/latest.json');
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(record(DEFAULT_NEW));
    expect(res.headers.get('content-type')).toContain('application/json');
    expect(res.headers.get('cache-control')).toBe('no-cache');
    expect(res.headers.get('content-security-policy')).toBe(contentSecurityPolicy(runtimeConfig));
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
  });

  it('lists every record newest first, with the latest default-path one named', async () => {
    const res = await app.request('/evidence/index.json');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-cache');
    const index = evidenceIndexSchema.parse(await res.json());
    expect(index.latest).toBe(DEFAULT_NEW);
    expect(index.records.map((r) => [r.id, r.kind])).toEqual([
      [EXTENDED_NEWER, 'extended'],
      [DEFAULT_NEW, 'default'],
      [EXTENDED_SAME_DAY, 'extended'],
      [DEFAULT_OLD, 'default'],
    ]);
    expect(index.records[1]?.bytes).toBe(record(DEFAULT_NEW).length);
  });

  it('serves the newest hosted record as latest.json when there is one, and lists it as hosted', async () => {
    const hosted = createWebServer({ runtime: runtimeConfig, distDir: dist, evidenceDir: join(root, 'with-hosted'), logger: jsonLogger(() => undefined) });
    const res = await hosted.request('/evidence/latest.json');
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(record(HOSTED));
    const index = evidenceIndexSchema.parse(await (await hosted.request('/evidence/index.json')).json());
    expect(index.latest).toBe(HOSTED);
    expect(index.records.map((r) => [r.id, r.kind])).toEqual([
      [EXTENDED_NEWER, 'extended'],
      [HOSTED, 'hosted'],
      [DEFAULT_NEW, 'default'],
    ]);
    expect(await (await hosted.request(`/evidence/${HOSTED}.json`)).text()).toBe(record(HOSTED));
  });

  it('opens a record by id, an extended one included', async () => {
    for (const id of [EXTENDED_SAME_DAY, DEFAULT_OLD]) {
      const res = await app.request(`/evidence/${id}.json`);
      expect(res.status, id).toBe(200);
      expect(await res.text()).toBe(record(id));
      expect(res.headers.get('cache-control')).toBe('public, max-age=3600');
    }
  });

  it.each([
    '/evidence/..%2Fsecret.json',
    '/evidence/%2e%2e%2fsecret.json',
    '/evidence/%2E%2E/secret.json',
    '/evidence/..%5csecret.json',
    '/evidence/....%2F%2Fsecret.json',
    '/evidence/%252e%252e%252fsecret.json',
    `/evidence/${DEFAULT_NEW}.md`,
    `/evidence/${DEFAULT_NEW}.json%00.md`,
    `/evidence/${DEFAULT_NEW}`,
    `/evidence/${DEFAULT_NEW.toUpperCase()}.json`,
    '/evidence/2026-11-22-golden-path-000000Z.tmp.json',
    '/evidence/notes.json',
    '/evidence/2026-11-23-golden-path-000000Z.json',
    '/evidence/2026-11-24-golden-path-000000Z.json',
    `/evidence/sub/${DEFAULT_NEW}.json`,
    '/evidence/',
    '/evidence',
  ])('never serves anything else: %s', async (path) => {
    const res = await app.request(path);
    const body = await res.text();
    expect(body).not.toContain(SECRET);
    expect(body).not.toContain('"from":"the build"');
    if (path !== '/evidence') expect(res.status, path).toBe(404);
  });

  it('refuses other methods', async () => {
    const res = await app.request('/evidence/latest.json', { method: 'POST' });
    expect(res.status).toBe(405);
  });

  it('logs the route class only', () => {
    expect(routeClass(`/evidence/${DEFAULT_NEW}.json`)).toBe('/evidence');
  });

  it('lists nothing from a directory without records, and 404s latest.json', async () => {
    const empty = join(root, 'empty');
    mkdirSync(empty);
    const bare = createWebServer({ runtime: runtimeConfig, distDir: dist, evidenceDir: empty, logger: jsonLogger(() => undefined) });
    expect((await bare.request('/evidence/latest.json')).status).toBe(404);
    expect(evidenceIndexSchema.parse(await (await bare.request('/evidence/index.json')).json())).toEqual({
      format: 'opentab-evidence-index/v1',
      latest: null,
      records: [],
    });
  });

  it('serves the build’s own /evidence files when the evidence directory does not exist', async () => {
    const built = createWebServer({ runtime: runtimeConfig, distDir: dist, evidenceDir: join(root, 'missing'), logger: jsonLogger(() => undefined) });
    const res = await built.request('/evidence/latest.json');
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('{"from":"the build"}');
  });
});

describe('the repository’s own run records (e2e/runs)', () => {
  it('serves the newest hosted record as latest, and still lists the default-path record the nightly workflow picks', async () => {
    const files = readdirSync(DEFAULT_EVIDENCE_DIR).filter((f) => !f.endsWith('.tmp.json'));
    // scripts/evidence/hosted-bundle.ts: <date>-hosted-<HHMMSS>Z.json
    const newest = files
      .filter((f) => /^\d{4}-\d{2}-\d{2}-hosted-\d{6}Z\.json$/.test(f))
      .sort()
      .at(-1);
    expect(newest).toBeDefined();
    // .github/workflows/nightly-testnet.yml: ls e2e/runs/*-golden-path-[0-9]*Z.json | sort | tail -n 1
    const nightly = files
      .filter((f) => /-golden-path-[0-9].*Z\.json$/.test(f))
      .sort()
      .at(-1);
    const listed = await listEvidence(DEFAULT_EVIDENCE_DIR);
    expect(listed.latest).toBe(newest?.replace(/\.json$/, ''));
    expect(listed.records.find((r) => `${r.id}.json` === nightly)?.kind).toBe('default');
    expect(listed.records.some((r) => r.kind === 'extended')).toBe(true);
    // The contract-ops records (closeLine, pruneExpired, raiseLimit, closeTab) are listed and opened by id.
    const ops = files.filter((f) => /^\d{4}-\d{2}-\d{2}-contract-ops-\d{6}Z\.json$/.test(f)).map((f) => f.replace(/\.json$/, ''));
    expect(ops.length).toBeGreaterThan(0);
    for (const id of ops) expect(listed.records.find((r) => r.id === id)?.kind, id).toBe('ops');
    const dist = mkdtempSync(join(tmpdir(), 'opentab-web-'));
    try {
      writeFileSync(join(dist, 'index.html'), '<!doctype html><div id="root"></div>');
      const app = createWebServer({ runtime: runtimeConfig, distDir: dist, evidenceDir: DEFAULT_EVIDENCE_DIR, logger: jsonLogger(() => undefined) });
      const res = await app.request('/evidence/latest.json');
      expect(res.status).toBe(200);
      expect(await res.text()).toBe(readFileSync(join(DEFAULT_EVIDENCE_DIR, newest ?? ''), 'utf8'));
      const opsRes = await app.request(`/evidence/${ops[0] ?? ''}.json`);
      expect(opsRes.status).toBe(200);
      expect(await opsRes.text()).toBe(readFileSync(join(DEFAULT_EVIDENCE_DIR, `${ops[0] ?? ''}.json`), 'utf8'));
    } finally {
      rmSync(dist, { recursive: true, force: true });
    }
  });
});
