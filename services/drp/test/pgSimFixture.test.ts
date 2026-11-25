/**
 * sim/pg-offline's input: a DRP-1 pack built by this service from the fake chain of fixtures.ts
 * (TEST ONLY: two owner accounts derived from public labels, no real data) with a key derived from
 * a public label. The LOCAL SIMULATION of Privacy Guardian disclosure reads it as the Authority's
 * request, so the committed file must stay a pack this service builds and verifies: when DRP-1
 * changes, this test fails until the file is regenerated.
 * Regenerate: UPDATE_PG_SIM_FIXTURE=1 pnpm --dir services/drp exec vitest run test/pgSimFixture.test.ts
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { sha256, utf8 } from '@opentab/codec';
import { describe, expect, it } from 'vitest';
import { buildPack, parseCase, verifyPack } from '../src/index.js';
import { BUREAU, NOW, world } from './fixtures.js';

const FIXTURE_PATH = new URL('../../../sim/pg-offline/test/fixtures/drp-1.test-fixture.json', import.meta.url);
/** Public label: anyone can recompute the root, which is the point of a fixture. */
const FIXTURE_KEY = sha256(utf8('opentab test-only seed: drp pg-offline fixture pack'));

async function render(): Promise<string> {
  const { chain, caseFile } = world();
  const { pack } = await buildPack(parseCase(caseFile), { chain, key: FIXTURE_KEY, bureau: BUREAU, now: () => NOW });
  return `${JSON.stringify(pack, null, 2)}\n`;
}

if (process.env.UPDATE_PG_SIM_FIXTURE === '1') writeFileSync(FIXTURE_PATH, await render());

describe('sim/pg-offline/test/fixtures/drp-1.test-fixture.json', () => {
  const text = readFileSync(FIXTURE_PATH, 'utf8');

  it('is the pack this service builds from the test-only fake chain', async () => {
    expect(text).toBe(await render());
  });

  it('verifies against its public-label key and is not anchored', async () => {
    const result = await verifyPack(text, FIXTURE_KEY);
    expect(result.issues).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.pack?.integrity.anchor.txHash).toBeNull();
  });

  it('names two owner accounts with normal credentials, threshold 2 of Privacy Guardians 1, 2 and 3', async () => {
    const { pack } = await verifyPack(text, FIXTURE_KEY);
    expect(pack?.readyForAuthority).toBe(true);
    expect(pack?.pattern.ownerAccounts).toBe(2);
    expect(pack?.subjects).toHaveLength(2);
    for (const s of pack?.subjects ?? []) {
      expect(s.credentials.map((c) => [c.type, c.revocationThreshold, c.arData.map((a) => a.arIdentity)])).toEqual([['normal', 2, [1, 2, 3]]]);
    }
  });
});
