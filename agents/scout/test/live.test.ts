/**
 * Live Claude smoke tests, skipped unless LIVE_LLM=1 (they use ANTHROPIC_API_KEY and cost a few
 * cents). They check that the API accepts Scout's request shapes on claude-opus-5-5: structured
 * extraction at effort low, and planner turns with strict tools, adaptive thinking, effort medium
 * and server-side fallbacks. The planner runs over a dry-run session, so nothing is bought.
 */
import Anthropic from '@anthropic-ai/sdk';
import { createClaude, silentLogger } from '@opentab/agent-kit';
import { describe, expect, it } from 'vitest';
import { extractRisk } from '../src/llm/extract.js';
import { runPlanner } from '../src/llm/planner.js';
import { plannerTools } from '../src/llm/tools.js';
import { buildBrief } from '../src/run.js';
import { addr, makeAgent } from './support/fixtures.js';
import { runConfig } from './support/fakes.js';
import { METER, sessionWorld } from './support/session.js';

describe.skipIf(process.env['LIVE_LLM'] !== '1')('live Claude (LIVE_LLM=1)', () => {
  it('extracts a RiskRecord from a card', async () => {
    const a = makeAgent(1000n, addr('owner A'));
    const r = await extractRisk(createClaude(), a.token, a.card);
    expect(r.ok).toBe(true);
  }, 180_000);

  it('runs planner turns with the real tool runner over a dry-run session', async () => {
    const w = sessionWorld({ dryRun: true });
    const brief = buildBrief('20261119T120000Z-abc123', true, runConfig([METER]), w.inScope.slice(0, 3), false);
    const out = await runPlanner({ client: new Anthropic({ maxRetries: 2 }), maxTurns: 4, log: silentLogger }, plannerTools(w.session), brief);
    expect(['completed', 'turn_limit']).toContain(out.status);
    expect(w.payments.paid).toEqual([]);
  }, 600_000);
});
