/**
 * The AgentCardSignatureV1 golden vector (spec §2.12, spec/vectors/offchain/AgentCardSignatureV1.json):
 * keyd's `signCard`, holding each case's TEST-ONLY seed, reproduces the committed file byte for
 * byte. `UPDATE_CARD_VECTOR=1` rewrites it from the build instead.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { buildCardVector, CARD_VECTOR_FILE, type CardVectorFile } from './cardVector.js';

const render = (v: CardVectorFile): string => `${JSON.stringify(v, null, 2)}\n`;

describe('AgentCardSignatureV1 golden vector (spec/vectors/offchain, TS-generated)', () => {
  it('is what keyd signs today', async () => {
    const built = await buildCardVector();
    if (process.env['UPDATE_CARD_VECTOR'] === '1') writeFileSync(CARD_VECTOR_FILE, render(built));
    const committed = readFileSync(CARD_VECTOR_FILE, 'utf8');
    expect(committed).toBe(render(built));
    expect(built.cases).toHaveLength(2);
    expect(built.cases.map((c) => c.unsigned_members)).toEqual([['registrations', 'services'], ['registrations']]);
  });
});
