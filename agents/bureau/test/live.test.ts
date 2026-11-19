/**
 * Live smoke test of the Bureau's explanation draft against the real Claude API. Skipped unless
 * LIVE_LLM=1 (and ANTHROPIC_API_KEY is set); it spends a few cents.
 * Run: LIVE_LLM=1 pnpm --dir agents/bureau exec vitest run test/live.test.ts
 */
import { createClaude } from '@opentab/agent-kit';
import { describe, expect, it } from 'vitest';
import { draftExplanation, explainStanding, standingFacts, usesBannedWording } from '../src/index.js';
import { NOW, OWNER, STATE_RECORDS } from './fixtures.js';

describe.skipIf(process.env['LIVE_LLM'] !== '1')('live explanation draft', () => {
  it('drafts a plain-language explanation of a flagged record', async () => {
    const template = explainStanding(standingFacts({ key: OWNER, kind: 'account' }, STATE_RECORDS.flagged), NOW);
    const r = await draftExplanation(createClaude(), template);
    expect(r.ok, JSON.stringify(r)).toBe(true);
    if (r.ok) expect(usesBannedWording(r.value.summary)).toBe(false);
  }, 180_000);
});
