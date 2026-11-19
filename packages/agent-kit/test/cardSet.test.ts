import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { agentCards, envFields, loadEnv } from '../src/index.js';

const sha = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex');
const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

describe('agentCards', () => {
  const dev = new TextEncoder().encode('{"name":"dev"}');

  it('serves the development card when no card directory is configured', async () => {
    expect(await agentCards({}, () => dev)).toEqual({ current: dev, previous: [] });
  });

  it("serves onboarding's pinned card and keeps the others at their hashes", async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cards-'));
    dirs.push(dir);
    const pinned = new TextEncoder().encode('{"name":"pinned"}');
    const old = new TextEncoder().encode('{"name":"old"}');
    for (const c of [pinned, old]) await writeFile(join(dir, `${sha(c)}.json`), c);
    let built = false;
    const set = await agentCards({ cardsDir: dir, cardSha256: sha(pinned) }, () => {
      built = true;
      return dev;
    });
    expect(set.current).toEqual(pinned);
    expect(set.previous).toEqual([old]);
    expect(built).toBe(false);
  });

  it('refuses half a configuration', async () => {
    await expect(agentCards({ cardsDir: '/x' }, () => dev)).rejects.toThrow('CARDS_DIR and CARD_SHA256 go together');
    await expect(agentCards({ cardSha256: 'ab'.repeat(32) }, () => dev)).rejects.toThrow('go together');
  });

  it('reads CARDS_DIR and CARD_SHA256 with envFields', () => {
    const shape = { CARDS_DIR: envFields.cardsDir(), CARD_SHA256: envFields.cardSha256() };
    expect(loadEnv(shape, {})).toEqual({});
    expect(loadEnv(shape, { CARDS_DIR: '/repo/infra/cards/meter', CARD_SHA256: 'ab'.repeat(32) })).toEqual({ CARDS_DIR: '/repo/infra/cards/meter', CARD_SHA256: 'ab'.repeat(32) });
    expect(() => loadEnv(shape, { CARD_SHA256: 'AB' })).toThrow('CARD_SHA256');
  });
});
