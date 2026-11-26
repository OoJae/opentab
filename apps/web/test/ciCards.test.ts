/**
 * The server's CI agent cards (`/ci/cards/*`): the exact committed bytes a CI agent pinned with
 * setAgentURI, from one allow-listed directory and nothing else; and the repair runner's record ids
 * among the run records.
 */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createWebServer, routeClass } from '../server/app.js';
import { isCiCardName, listCiCards, MAX_CI_CARD_BYTES } from '../server/ciCards.js';
import { DEFAULT_CI_CARDS_DIR, loadServerConfig } from '../server/config.js';
import { jsonLogger } from '../server/log.js';
import { evidenceKind, isEvidenceId, latestOf, newestFirst } from '../src/lib/evidence.js';
import { runtimeConfig } from './fakes.js';

const NAME = 'agent-1307-2026-11-26-120000Z';
const CARD = '{"name":"opentab-ci-probe","capabilities":{"extensions":[]}}';

let root: string;
let cards: string;
let dist: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'opentab-ci-cards-'));
  cards = join(root, 'cards');
  dist = join(root, 'dist');
  mkdirSync(cards);
  mkdirSync(dist);
  writeFileSync(join(dist, 'index.html'), '<!doctype html><title>app</title>');
  writeFileSync(join(cards, `${NAME}.json`), CARD);
  writeFileSync(join(cards, 'agent-1307-2026-11-26-130000Z.json'), 'x'.repeat(MAX_CI_CARD_BYTES + 1));
  writeFileSync(join(cards, 'README.md'), 'not a card');
  writeFileSync(join(root, 'secret.json'), 'SECRET');
  symlinkSync(join(root, 'secret.json'), join(cards, 'agent-1-2026-11-26-120000Z.json'));
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

function server(dir: string | null = cards) {
  return createWebServer({ runtime: runtimeConfig, distDir: dist, evidenceDir: null, ciCardsDir: dir, logger: jsonLogger(() => {}) });
}

describe('CI card names', () => {
  it('accepts one file per agent and repair run only', () => {
    expect(isCiCardName(NAME)).toBe(true);
    for (const name of ['agent-1307', `${NAME}.json`, '../agent-1307-2026-11-26-120000Z', 'agent-01307-2026-11-26-120000Z', 'AGENT-1307-2026-11-26-120000Z', 'agent-1307-2026-11-26-12000Z', '']) {
      expect(isCiCardName(name), name).toBe(false);
    }
  });

  it('lists only regular files with such a name', async () => {
    expect((await listCiCards(cards)).sort()).toEqual([NAME, 'agent-1307-2026-11-26-130000Z']);
    expect(await listCiCards(join(root, 'missing'))).toEqual([]);
  });
});

describe('GET /ci/cards/*', () => {
  it('serves the committed bytes unchanged, as JSON', async () => {
    const res = await server().request(`/ci/cards/${NAME}.json`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/json');
    expect(res.headers.get('cache-control')).toBe('public, max-age=3600');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(await res.text()).toBe(CARD);
  });

  it('answers 404 for anything else: another name, a link, an oversized file, a path', async () => {
    const app = server();
    for (const path of [
      '/ci/cards/agent-1307-2026-11-27-120000Z.json',
      '/ci/cards/agent-1-2026-11-26-120000Z.json',
      '/ci/cards/agent-1307-2026-11-26-130000Z.json',
      '/ci/cards/README.md',
      `/ci/cards/${NAME}`,
      '/ci/cards/..%2Fsecret.json',
      '/ci/cards/../secret.json',
    ]) {
      const res = await app.request(path);
      expect(res.status, path).toBe(404);
      expect(await res.text()).not.toContain('SECRET');
    }
  });

  it('is 404 when the directory is not configured or missing', async () => {
    expect((await server(null).request(`/ci/cards/${NAME}.json`)).status).toBe(404);
    expect((await server(join(root, 'missing')).request(`/ci/cards/${NAME}.json`)).status).toBe(404);
  });

  it('logs the route class only', () => {
    expect(routeClass(`/ci/cards/${NAME}.json`)).toBe('/ci');
  });

  it('defaults to the repository’s e2e/testnet/cards, or CI_CARDS_DIR', () => {
    const env = { INDEXER_URL: 'https://i.example', FACILITATOR_URL: 'https://f.example', VERIFIER_URL: 'https://v.example', BUREAU_INDEX: '13064' };
    expect(DEFAULT_CI_CARDS_DIR.endsWith(join('e2e', 'testnet', 'cards'))).toBe(true);
    expect(loadServerConfig(env).ciCardsDir).toBe(DEFAULT_CI_CARDS_DIR);
    expect(loadServerConfig({ ...env, CI_CARDS_DIR: '/srv/cards' }).ciCardsDir).toBe('/srv/cards');
  });
});

describe('repair run records', () => {
  const REPAIR = '2026-11-26-notary-repair-120000Z';

  it('are run records of their own kind, never the latest', () => {
    expect(isEvidenceId(REPAIR)).toBe(true);
    expect(evidenceKind(REPAIR)).toBe('repair');
    expect(isEvidenceId('2026-11-26-notary-repair-120000Z-partial')).toBe(false);
    expect(isEvidenceId('2026-11-26-notary-120000Z')).toBe(false);
    const ids = [REPAIR, '2026-11-20-golden-path-083936Z'].sort(newestFirst);
    expect(ids[0]).toBe(REPAIR);
    expect(latestOf(ids)).toBe('2026-11-20-golden-path-083936Z');
    expect(latestOf([REPAIR])).toBeNull();
  });
});
