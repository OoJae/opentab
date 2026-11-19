import { fakeMessage } from '@opentab/agent-kit/testing';
import { IndexerApiError } from '@opentab/indexer-client';
import { describe, expect, it } from 'vitest';
import { BureauService, type BureauServiceOptions, EXPLANATION_DRAFT_LABEL, MEMO_LABEL } from '../src/index.js';
import { fakeClaude, FakeIndexer, memoryLogger, NOW, OWNER, STATE_RECORDS, SUBJECT } from './fixtures.js';

const draft = { summary: 'You have an unpaid tab. Paying it clears the flag.', nextSteps: ['Settle tab 7.'] };

function service(extra: Partial<BureauServiceOptions> = {}): { svc: BureauService; indexer: FakeIndexer; lines: string[] } {
  const indexer = new FakeIndexer();
  indexer.records.set(OWNER, STATE_RECORDS.flagged);
  const { log, lines } = memoryLogger();
  const svc = new BureauService({ standing: indexer, drp: async () => new Response('{}'), now: () => NOW, log, ...extra });
  return { svc, indexer, lines };
}

describe('BureauService.explain', () => {
  it('answers the deterministic explanation without a draft by default', async () => {
    const { svc } = service();
    const out = await svc.explain(OWNER);
    expect(out).toMatchObject({ ok: true, status: 200, value: { key: OWNER, state: 'flagged', generatedBy: 'template', draft: null, asOf: '2026-11-19T12:00:00.000Z' } });
  });

  it('answers no_record for a key the indexer does not know', async () => {
    const { svc } = service();
    expect(await svc.explain(SUBJECT)).toMatchObject({ ok: true, value: { state: 'no_record', key: SUBJECT } });
  });

  it('refuses a malformed key before asking the indexer', async () => {
    const { svc, indexer } = service();
    indexer.error = new Error('must not be called');
    expect(await svc.explain('not-a-key')).toMatchObject({ ok: false, status: 400, error: 'invalid_key' });
  });

  it('maps indexer failures', async () => {
    const { svc, indexer } = service();
    indexer.error = new IndexerApiError(0, 'network_error', 'down');
    expect(await svc.explain(OWNER)).toMatchObject({ ok: false, status: 503, error: 'indexer_unavailable' });
    indexer.error = new IndexerApiError(200, 'invalid_response', 'bad');
    expect(await svc.explain(OWNER)).toMatchObject({ ok: false, status: 502, error: 'indexer_invalid' });
    indexer.error = null;
    indexer.records.set(OWNER, { ...STATE_RECORDS.flagged, counters: {} });
    expect(await svc.explain(OWNER)).toMatchObject({ ok: false, status: 502, error: 'incomplete_standing' });
  });

  it('adds a labelled draft when asked and a model is configured', async () => {
    const { claude } = fakeClaude({ 'bureau.explain-draft': [fakeMessage.json(draft)] });
    const { svc } = service({ model: claude });
    const out = await svc.explain(OWNER, { draft: true });
    expect(out.ok && out.value.draft).toEqual({ status: 'ok', generatedBy: 'llm-draft', label: EXPLANATION_DRAFT_LABEL, ...draft });
    expect(out.ok && out.value.generatedBy).toBe('template');
  });

  it('caches one draft per set of facts', async () => {
    const { fake, claude } = fakeClaude({ 'bureau.explain-draft': [fakeMessage.json(draft)] });
    const { svc } = service({ model: claude });
    await svc.explain(OWNER, { draft: true });
    const again = await svc.explain(OWNER, { draft: true });
    expect(again.ok && again.value.draft?.status).toBe('ok');
    expect(fake.requests).toHaveLength(1);
  });

  it('marks the draft unavailable when drafts are off, rate limited or refused', async () => {
    const off = await service().svc.explain(OWNER, { draft: true });
    expect(off.ok && off.value.draft).toEqual({ status: 'unavailable', reason: 'drafts_disabled' });

    const { claude } = fakeClaude({ 'bureau.explain-draft': [fakeMessage.refusal()] });
    const limited = service({ model: claude, draftsPerHour: 0 });
    const r1 = await limited.svc.explain(OWNER, { draft: true });
    expect(r1.ok && r1.value.draft).toEqual({ status: 'unavailable', reason: 'rate_limited' });

    const refused = service({ model: claude });
    const r2 = await refused.svc.explain(OWNER, { draft: true });
    expect(r2.ok && r2.value.draft).toEqual({ status: 'unavailable', reason: 'refusal' });
    expect(refused.lines.some((l) => l.includes('explanation draft unavailable'))).toBe(true);
  });

  it('never logs the standing key', async () => {
    const { svc, lines } = service();
    await svc.explain(OWNER);
    await svc.explain('garbage');
    expect(lines.join('\n')).not.toContain(OWNER);
  });
});

describe('BureauService.requestReview', () => {
  it('forwards a valid request to the indexer and answers 202', async () => {
    const { svc, indexer, lines } = service();
    const out = await svc.requestReview({ key: OWNER, reason: 'The tab was settled before the report.', contact: 'ops@opentab.example' });
    expect(out).toMatchObject({ ok: true, status: 202, value: { reviewId: expect.any(String) } });
    expect(indexer.reviews).toEqual([{ key: OWNER, reason: 'The tab was settled before the report.', contact: 'ops@opentab.example' }]);
    const logged = lines.join('\n');
    expect(logged).not.toContain('ops@opentab.example');
    expect(logged).not.toContain('settled before');
    expect(logged).not.toContain(OWNER);
  });

  it.each([
    ['an unknown field', { key: OWNER, reason: 'x', extra: 1 }],
    ['an empty reason', { key: OWNER, reason: '   ' }],
    ['a long reason', { key: OWNER, reason: 'x'.repeat(2001) }],
    ['a bad key', { key: 'nope', reason: 'x' }],
    ['a long contact', { key: OWNER, reason: 'x', contact: 'x'.repeat(201) }],
    ['no body', undefined],
  ])('refuses %s', async (_name, body) => {
    const { svc, indexer } = service();
    expect(await svc.requestReview(body)).toMatchObject({ ok: false, status: 400, error: 'invalid_review' });
    expect(indexer.reviews).toEqual([]);
  });

  it('limits the intake rate', async () => {
    const { svc } = service({ reviewsPerHour: 1 });
    expect((await svc.requestReview({ key: OWNER, reason: 'a' })).ok).toBe(true);
    expect(await svc.requestReview({ key: OWNER, reason: 'b' })).toMatchObject({ ok: false, status: 429 });
  });

  it('passes indexer refusals through and maps outages', async () => {
    const { svc, indexer } = service();
    indexer.reviewError = new IndexerApiError(429, 'rate_limited', 'slow down');
    expect(await svc.requestReview({ key: OWNER, reason: 'a' })).toMatchObject({ ok: false, status: 429, error: 'rate_limited' });
    indexer.reviewError = new IndexerApiError(502, 'http_error', 'bad gateway');
    expect(await svc.requestReview({ key: OWNER, reason: 'a' })).toMatchObject({ ok: false, status: 503, error: 'indexer_unavailable' });
  });
});

describe('BureauService.reviewMemo', () => {
  const memo = {
    summary: 'The requester says the tab was settled.',
    relevantFacts: ['Open defaults: 1.'],
    requesterClaims: ['The tab was settled.'],
    questionsForReviewer: ['Is there a TabSettled event before the report?'],
    options: [{ action: 'no_change', considerations: 'If no settlement precedes the report.' }],
  };

  it('drafts a labelled, non-binding memo from the facts and the quoted reason', async () => {
    const { fake, claude } = fakeClaude({ 'bureau.review-memo': [fakeMessage.json(memo)] });
    const { svc } = service({ model: claude });
    const out = await svc.reviewMemo({ key: OWNER, reason: 'The tab was settled.' });
    expect(out).toMatchObject({ ok: true, value: { key: OWNER, state: 'flagged', memo: { label: MEMO_LABEL, ...memo } } });
    expect(fake.requests).toHaveLength(1);
  });

  it('answers the facts without a memo when drafts are off', async () => {
    const out = await service().svc.reviewMemo({ key: OWNER, reason: 'x' });
    expect(out).toMatchObject({ ok: true, value: { memo: { status: 'unavailable', reason: 'drafts_disabled' } } });
  });

  it('refuses a malformed memo request', async () => {
    expect(await service().svc.reviewMemo({ key: OWNER })).toMatchObject({ ok: false, status: 400 });
    expect(await service().svc.reviewMemo({ key: 'x', reason: 'y' })).toMatchObject({ ok: false, status: 400, error: 'invalid_key' });
  });
});
