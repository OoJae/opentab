/**
 * The eval helpers of `@opentab/agent-kit/testing` (src/testingEvals.ts): the live-mode switch, the
 * usage meter and its prices, precision/recall and the report formatting. Every number is computed
 * by hand from list prices in USD per million tokens (input 4, output 20, cache read 0.2, cache write 5).
 */
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createClaude } from '../src/index.js';
import {
  type CostSummary,
  FakeClaudeClient,
  fakeApiError,
  fakeMessage,
  formatCost,
  liveLlmEnabled,
  LLM_PRICES_USD_PER_MTOK,
  type MeteredUsage,
  pct,
  prf,
  usageCostUsd,
  UsageMeter,
} from '../src/testing.js';

const MODEL = 'claude-opus-5-5';

function usage(over: Partial<MeteredUsage> = {}): MeteredUsage {
  return { route: 'test.route', model: MODEL, fallback: false, inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, ...over };
}

describe('liveLlmEnabled', () => {
  it('is on only with LIVE_LLM=1 and a non-empty ANTHROPIC_API_KEY', () => {
    expect(liveLlmEnabled({ LIVE_LLM: '1', ANTHROPIC_API_KEY: 'sk-ant-test' })).toBe(true);
    for (const env of [
      {},
      { LIVE_LLM: '1' },
      { LIVE_LLM: '1', ANTHROPIC_API_KEY: '' },
      { LIVE_LLM: '1', ANTHROPIC_API_KEY: '   ' },
      { LIVE_LLM: 'true', ANTHROPIC_API_KEY: 'sk-ant-test' },
      { LIVE_LLM: '0', ANTHROPIC_API_KEY: 'sk-ant-test' },
      { ANTHROPIC_API_KEY: 'sk-ant-test' },
    ]) {
      expect(liveLlmEnabled(env), JSON.stringify(env)).toBe(false);
    }
  });
});

describe('usageCostUsd', () => {
  it('prices each token kind at the list price of the model that served the call', () => {
    expect(usageCostUsd(usage({ inputTokens: 1_000_000 }))).toBe(4);
    expect(usageCostUsd(usage({ outputTokens: 1_000_000 }))).toBe(20);
    expect(usageCostUsd(usage({ cacheReadInputTokens: 1_000_000 }))).toBe(0.2);
    expect(usageCostUsd(usage({ cacheCreationInputTokens: 1_000_000 }))).toBe(5);
    // (1000 × 4 + 500 × 20 + 2000 × 0.2 + 300 × 5) / 1e6 = 0.0159
    expect(usageCostUsd(usage({ inputTokens: 1000, outputTokens: 500, cacheReadInputTokens: 2000, cacheCreationInputTokens: 300 }))).toBeCloseTo(0.0159, 12);
    expect(usageCostUsd(usage())).toBe(0);
  });

  it('leaves a fallback-served call and an unknown model unpriced', () => {
    expect(usageCostUsd(usage({ inputTokens: 1000, fallback: true }))).toBeNull();
    expect(usageCostUsd(usage({ inputTokens: 1000, model: 'claude-other' }))).toBeNull();
  });

  it('takes another price table', () => {
    const prices = { 'claude-other': { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 1.5 } };
    expect(usageCostUsd(usage({ model: 'claude-other', inputTokens: 2_000_000, outputTokens: 1_000_000 }), prices)).toBe(4);
    expect(usageCostUsd(usage({ inputTokens: 1000 }), prices)).toBeNull();
  });

  it('lists only the model the agents request, frozen', () => {
    expect(Object.keys(LLM_PRICES_USD_PER_MTOK)).toEqual([MODEL]);
    expect(LLM_PRICES_USD_PER_MTOK[MODEL]).toEqual({ input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 });
    expect(Object.isFrozen(LLM_PRICES_USD_PER_MTOK)).toBe(true);
    expect(Object.isFrozen(LLM_PRICES_USD_PER_MTOK[MODEL])).toBe(true);
  });
});

describe('UsageMeter', () => {
  it('records every call that got a response through onUsage, and sums tokens and cost per route', async () => {
    const fake = new FakeClaudeClient({
      'eval.extract': [
        fakeMessage.json({ ok: true }, { inputTokens: 1000, outputTokens: 500, cacheReadInputTokens: 2000, cacheCreationInputTokens: 300 }),
        fakeMessage.refusal('cyber', null, { inputTokens: 100, outputTokens: 0 }),
      ],
      'eval.plan': [fakeApiError(400), fakeMessage.json({ ok: true }, { model: 'claude-fallback', fallbackFrom: MODEL, inputTokens: 200, outputTokens: 40 })],
    });
    const meter = new UsageMeter();
    const claude = createClaude({ client: fake, maxRetries: 0, onUsage: meter.onUsage });
    const ask = (route: string) => claude.structured({ route, system: 'S', input: ['Q'], schema: z.object({ ok: z.boolean() }), effort: 'low', maxTokens: 1000 });
    expect((await ask('eval.extract')).ok).toBe(true);
    expect(await ask('eval.extract')).toMatchObject({ ok: false, reason: 'refusal' });
    expect(await ask('eval.plan')).toMatchObject({ ok: false, reason: 'api_error' }); // no response: nothing to record
    expect((await ask('eval.plan')).ok).toBe(true);

    expect(meter.records.map((r) => [r.route, r.model, r.fallback])).toEqual([
      ['eval.extract', MODEL, false],
      ['eval.extract', MODEL, false],
      ['eval.plan', 'claude-fallback', true],
    ]);
    const s = meter.summary();
    // The fallback call sums both attempts: input 200 + 200, output 0 + 40.
    expect(s.tokens).toEqual({ input: 1000 + 100 + 400, output: 500 + 0 + 40, cacheRead: 2000, cacheWrite: 300 });
    expect(s).toMatchObject({ calls: 3, fallbackCalls: 1, unpricedCalls: 1 });
    // Priced: 0.0159 (first call) + 100 × 4 / 1e6 (the refusal); the fallback call is left out.
    expect(s.usd).toBeCloseTo(0.0159 + 0.0004, 12);
    expect(s.byRoute['eval.extract']?.calls).toBe(2);
    expect(s.byRoute['eval.extract']?.usd).toBeCloseTo(0.0163, 12);
    expect(s.byRoute['eval.plan']).toEqual({ calls: 1, usd: 0 });
  });

  it('records a raw response (a tool-runner turn) under a route', () => {
    const meter = new UsageMeter();
    meter.recordMessage('eval.plan', fakeMessage.text('done', { inputTokens: 3000, outputTokens: 1000, cacheReadInputTokens: 10_000 }));
    expect(meter.records[0]).toMatchObject({ route: 'eval.plan', requestedModel: MODEL, model: MODEL, fallback: false, inputTokens: 3000, outputTokens: 1000, cacheReadInputTokens: 10_000 });
    // (3000 × 4 + 1000 × 20 + 10000 × 0.2) / 1e6 = 0.034
    expect(meter.summary().usd).toBeCloseTo(0.034, 12);
  });

  it('summarises nothing as zero, and prices with the table it is given', () => {
    expect(new UsageMeter().summary()).toEqual({ calls: 0, unpricedCalls: 0, fallbackCalls: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, usd: 0, byRoute: {} });
    const meter = new UsageMeter();
    meter.record(usage({ inputTokens: 1_000_000 }));
    expect(meter.summary({}).usd).toBe(0);
    expect(meter.summary({}).unpricedCalls).toBe(1);
    expect(meter.summary().usd).toBe(4);
  });
});

describe('prf', () => {
  it('computes precision, recall and F1 from counts', () => {
    expect(prf(8, 2, 2)).toMatchObject({ tp: 8, fp: 2, fn: 2, precision: 0.8, recall: 0.8 });
    expect(prf(8, 2, 2).f1).toBeCloseTo(0.8, 12);
    const r = prf(3, 1, 3);
    expect(r.precision).toBe(0.75);
    expect(r.recall).toBe(0.5);
    expect(r.f1).toBeCloseTo(0.6, 12);
  });

  it('answers null where a denominator is 0', () => {
    expect(prf(0, 0, 0)).toEqual({ tp: 0, fp: 0, fn: 0, precision: null, recall: null, f1: null });
    expect(prf(0, 3, 0)).toMatchObject({ precision: 0, recall: null, f1: null });
    expect(prf(0, 0, 4)).toMatchObject({ precision: null, recall: 0, f1: null });
    expect(prf(0, 1, 1)).toMatchObject({ precision: 0, recall: 0, f1: null });
  });
});

describe('pct', () => {
  it('formats a share with one decimal, and null as n/a', () => {
    expect(pct(0.917)).toBe('91.7%');
    expect(pct(1)).toBe('100.0%');
    expect(pct(0)).toBe('0.0%');
    expect(pct(2 / 3)).toBe('66.7%');
    expect(pct(null)).toBe('n/a');
  });
});

describe('formatCost', () => {
  const summary: CostSummary = {
    calls: 3,
    unpricedCalls: 1,
    fallbackCalls: 1,
    tokens: { input: 1500, output: 540, cacheRead: 2000, cacheWrite: 300 },
    usd: 0.0163,
    byRoute: { 'eval.extract': { calls: 2, usd: 0.0163 }, 'eval.plan': { calls: 1, usd: 0 } },
  };

  it('prints calls, tokens, the priced total and each route', () => {
    expect(formatCost(summary).split('\n')).toEqual([
      'Claude calls: 3 (1 served by a fallback model, 1 unpriced)',
      'Tokens: input 1500, output 540, cache read 2000, cache write 300',
      'Cost (priced calls, list prices): $0.0163',
      '  eval.extract: 2 calls, $0.0163',
      '  eval.plan: 1 calls, $0.0000',
      'Unpriced calls are not in the total; see the console of the API key for their charge.',
    ]);
  });

  it('says nothing about unpriced calls when every call was priced', () => {
    const text = formatCost({ ...summary, unpricedCalls: 0, fallbackCalls: 0 });
    expect(text).not.toContain('Unpriced');
    expect(text.split('\n')[0]).toBe('Claude calls: 3 (0 served by a fallback model, 0 unpriced)');
  });
});
