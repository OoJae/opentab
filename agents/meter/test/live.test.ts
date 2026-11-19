/**
 * LIVE_LLM=1 smoke test against the real API (needs ANTHROPIC_API_KEY; spends a few cents).
 * Skipped by default; tests never call the real API otherwise.
 */
import { createClaude } from '@opentab/agent-kit';
import { describe, expect, it } from 'vitest';
import { AskService, BadgeCache, MeterService } from '../src/index.js';
import { seeded, WALLET } from './fixtures.js';

describe.skipIf(process.env['LIVE_LLM'] !== '1')('ask against the live API', () => {
  it('turns a question into a validated check query', { timeout: 180_000 }, async () => {
    const data = seeded();
    const ask = new AskService(createClaude(), new MeterService({ data, badges: new BadgeCache({ data }) }));
    const out = await ask.ask(`Is it safe to pay ${WALLET} for agent token 5?`);
    expect(out.ok).toBe(true);
    if (out.ok) expect(out.query).toEqual({ kind: 'check', token: '5', payTo: WALLET });
  });
});
