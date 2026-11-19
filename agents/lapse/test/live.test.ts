/**
 * Live smoke test of Lapse's planner against the real Claude API. Skipped unless LIVE_LLM=1 (and
 * ANTHROPIC_API_KEY is set); it spends a few cents.
 * Run: LIVE_LLM=1 pnpm --dir agents/lapse exec vitest run test/live.test.ts
 */
import { createClaude } from '@opentab/agent-kit';
import { describe, expect, it } from 'vitest';
import { DEFAULT_METER_QUERIES, planPurchases } from '../src/index.js';

describe.skipIf(process.env['LIVE_LLM'] !== '1')('live Lapse planner', () => {
  it('plans menu purchases only', async () => {
    const plan = await planPurchases(createClaude(), { agentToken: 41n, menu: DEFAULT_METER_QUERIES, history: [], lastAnswer: null, maxSteps: 5 });
    expect(plan.source).toBe('model');
    for (const s of plan.steps) expect(DEFAULT_METER_QUERIES.map((q) => q.id)).toContain(s.query);
  }, 180_000);
});
