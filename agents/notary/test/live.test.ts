/**
 * LIVE_LLM=1 smoke test of the prose edit against the real API (needs ANTHROPIC_API_KEY; spends a
 * few cents). Skipped by default; tests never call the real API otherwise.
 */
import { createClaude } from '@opentab/agent-kit';
import { describe, expect, it } from 'vitest';
import { editProse } from '../src/index.js';
import { goodCardJson } from './fixtures.js';

describe.skipIf(process.env['LIVE_LLM'] !== '1')('prose edit against the live API', () => {
  it('returns a validated prose-only edit or keeps the prose', { timeout: 180_000 }, async () => {
    const card = goodCardJson({ description: 'TODO', capabilities: {} });
    const out = await editProse(createClaude(), card, ['badge.present']);
    expect(['edited', 'unchanged']).toContain(out.prose);
    expect(out.card['supportedInterfaces']).toEqual(card['supportedInterfaces']);
    expect(out.explanations.map((e) => e.ruleId)).toEqual(['badge.present']);
  });
});
