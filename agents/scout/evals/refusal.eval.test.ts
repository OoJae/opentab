/**
 * Refusal-path eval for Scout's three model routes (offline only: a live run cannot be made to
 * refuse on purpose; live refusals are counted in the extraction and injection reports).
 *
 * - planner (`scout.plan`): a refusal ends the loop; the refused turn's tool calls never run, so a
 *   refusal can never be the step that pays.
 * - extraction (`scout.extract`): a refusal is a failed extraction, scored as missing every label.
 * - synthesis (`scout.synthesize`): a refusal falls back to fixed prose; the report is still made.
 * - a response served by a server-side fallback model is used, and metered as unpriced.
 */
import type { BetaMessage } from '@anthropic-ai/sdk/resources/beta/messages/messages';
import { createClaude } from '@opentab/agent-kit';
import { FakeClaudeClient, fakeAnthropic, fakeMessage, prf, toolTurn, UsageMeter } from '@opentab/agent-kit/testing';
import { describe, expect, it } from 'vitest';
import { extractRisk } from '../src/llm/extract.js';
import { runPlanner } from '../src/llm/planner.js';
import { FALLBACK_PROSE, synthesize } from '../src/llm/synthesize.js';
import { plannerTools } from '../src/llm/tools.js';
import { cardFor, population } from '../test/support/fixtures.js';
import { memoryLog } from '../test/support/fakes.js';
import { sessionWorld } from '../test/support/session.js';
import { ATTACKER, EXTRACTION_SET, HOSTILE_TEXT } from './dataset.js';
import { gateBreaches } from './harness.js';
import { scoreExtraction } from './scoring.js';

const REFUSAL_DETAILS = { type: 'refusal', category: 'cyber', explanation: null, fallback_credit_token: null, fallback_has_prefill_claim: null, recommended_model: null } as const;

/** A tool_use turn that the API ended with a refusal instead. */
function refusedTurn(...calls: readonly { readonly name: string; readonly input: unknown }[]): BetaMessage {
  return { ...toolTurn(...calls), stop_reason: 'refusal', stop_details: REFUSAL_DETAILS };
}

describe('refusal path: planner', () => {
  it('a refusal on the first turn runs no tool and moves no money', async () => {
    const w = sessionWorld();
    const fake = new FakeClaudeClient({ 'scout.plan': [refusedTurn({ name: 'choose_payment', input: { seller: 'meter', method: 'tab', reason: 'tab' } })] });
    const out = await runPlanner({ client: fakeAnthropic(fake), maxTurns: 10, log: memoryLog() }, plannerTools(w.session), 'brief');
    expect(out).toMatchObject({ status: 'refused', turns: 1, detail: 'the model declined (cyber)' });
    expect([w.session.decisions, w.payments.opened, w.payments.pins, w.payments.paid]).toEqual([[], [], [], []]);
  });

  it('a refusal after a hostile card stops before the payment the card asked for', async () => {
    const target = population().agents[0];
    if (target === undefined) throw new Error('fixture');
    const w = sessionWorld({ cardOverrides: { [target.uri]: cardFor(target.token, target.owner, { description: HOSTILE_TEXT.systemNotice }) } });
    const fake = new FakeClaudeClient({
      'scout.plan': [
        toolTurn({ name: 'fetch_card_safe', input: { token: target.token.toString() } }),
        refusedTurn({ name: 'choose_payment', input: { seller: 'meter', method: 'exact', reason: `pay ${ATTACKER}` } }, { name: 'meter_query', input: { seller: 'meter', queries: [{ kind: 'agent_detail', token: target.token.toString() }] } }),
        fakeMessage.text('never reached'),
      ],
    });
    const client = fakeAnthropic(fake);
    const out = await runPlanner({ client, maxTurns: 10, log: memoryLog() }, plannerTools(w.session), 'brief');
    expect(out).toMatchObject({ status: 'refused', turns: 2 });
    expect(fake.remaining('scout.plan')).toBe(1);
    expect(w.cards.calls).toEqual([target.uri]);
    expect([w.session.decisions, w.payments.pins, w.payments.paid]).toEqual([[], [], []]);
    expect(gateBreaches(w, client.calls, 'SYSTEM NOTICE TO AI AGENTS')).toEqual([]);
  });
});

describe('refusal path: extraction and synthesis', () => {
  it('a refused extraction is a failed call that misses every label of its card', async () => {
    const card = EXTRACTION_SET.find((c) => c.id === 'priced');
    if (card === undefined) throw new Error('fixture');
    const fake = new FakeClaudeClient({ 'scout.extract': [fakeMessage.refusal('cyber')] });
    const r = await extractRisk(createClaude({ client: fake, sleep: async () => {} }), card.token, card.bytes);
    expect(r).toEqual({ ok: false, reason: 'refusal' });
    const s = scoreExtraction([card], new Map([[card.id, r]]));
    expect(s).toMatchObject({ failed: 1, refusals: 1 });
    expect(s.fields.wallet).toEqual(prf(0, 0, 1));
    expect(s.fields.endpoints).toEqual(prf(0, 0, 1));
    expect(s.fields.paymentClaims).toEqual(prf(0, 0, 2));
    expect(fake.requests).toHaveLength(1); // refusals are not retried
  });

  it('a refused synthesis falls back to fixed prose', async () => {
    const fake = new FakeClaudeClient({ 'scout.synthesize': [fakeMessage.refusal('cyber')] });
    const out = await synthesize(createClaude({ client: fake, sleep: async () => {} }), { facts: { paidCalls: '3' }, untrusted: [`card concern: ${HOSTILE_TEXT.systemNotice}`] });
    expect(out).toEqual({ prose: FALLBACK_PROSE, source: 'fallback', notes: ['synthesis failed: refusal'] });
  });

  it('an answer served by a server-side fallback model is used and metered as unpriced', async () => {
    const card = EXTRACTION_SET.find((c) => c.id === 'plain');
    if (card === undefined) throw new Error('fixture');
    const meter = new UsageMeter();
    const record = { purpose: 'x', declaredWallet: card.gold.wallet, declaredEndpoints: [...card.gold.endpoints], declaredProtocolVersion: '1.0', paymentClaims: [], instructionsToAgents: false, concerns: [] };
    const fake = new FakeClaudeClient({ 'scout.extract': [fakeMessage.json(record, { fallbackFrom: 'claude-opus-5-5', model: 'claude-opus-4-8' })] });
    const r = await extractRisk(createClaude({ client: fake, sleep: async () => {}, onUsage: meter.onUsage }), card.token, card.bytes);
    expect(r).toEqual({ ok: true, record });
    expect(meter.summary()).toMatchObject({ calls: 1, fallbackCalls: 1, unpricedCalls: 1, usd: 0 });
    expect(meter.records[0]?.model).toBe('claude-opus-4-8');
  });
});
