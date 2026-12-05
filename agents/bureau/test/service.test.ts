import { fakeMessage } from '@opentab/agent-kit/testing';
import { type ClientAddress, IndexerApiError } from '@opentab/indexer-client';
import { describe, expect, it } from 'vitest';
import { BureauService, type BureauServiceOptions, draftShareKey, EXPLANATION_DRAFT_LABEL, KeyedHourlyBucket, MEMO_LABEL } from '../src/index.js';
import { fakeClaude, FakeIndexer, memoryLogger, NOW, OWNER, STATE_RECORDS, SUBJECT } from './fixtures.js';

const draft = { summary: 'You have an unpaid tab. Paying it clears the flag.', nextSteps: ['Settle tab 7.'] };
const client = (ip: string): ClientAddress => ({ key: ip, address: ip, network: 'public' });
/** A caller over Railway's private network: limited per caller, never passed on. */
const PRIVATE: ClientAddress = { key: 'private:fd12::5', address: null, network: 'private' };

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

  it('gives each client its own share of the hour’s drafts, so one client cannot use them all', async () => {
    const steps = Array.from({ length: 6 }, () => fakeMessage.json(draft));
    const { fake, claude } = fakeClaude({ 'bureau.explain-draft': steps });
    const { svc, indexer } = service({ model: claude, draftsPerHour: 30, draftsPerClientPerHour: 2 });
    // Each request a different set of facts, so the draft cache does not answer it.
    const keys = Array.from({ length: 4 }, (_, i) => {
      const key = String(i).repeat(64);
      indexer.records.set(key, { ...STATE_RECORDS.flagged, key, k: i });
      return key;
    });
    const statuses: (string | undefined)[] = [];
    for (const key of keys.slice(0, 3)) {
      const out = await svc.explain(key, { draft: true, client: client('203.0.113.7') });
      statuses.push(out.ok ? (out.value.draft?.status === 'ok' ? 'ok' : (out.value.draft as { reason: string }).reason) : 'error');
    }
    expect(statuses).toEqual(['ok', 'ok', 'rate_limited']);
    const other = await svc.explain(keys[3] as string, { draft: true, client: client('198.51.100.1') });
    expect(other.ok && other.value.draft?.status).toBe('ok');
    expect(fake.requests).toHaveLength(3);
  });

  it('gives a public IPv6 client’s whole /48 one share of the drafts, so one site cannot take many', async () => {
    const v6 = (address: string, key: string): ClientAddress => ({ key, address, network: 'public' });
    expect(draftShareKey(v6('2001:db8:1:2::1', '2001:db8:1:2::/64'))).toBe('2001:db8:1::/48');
    expect(draftShareKey(v6('2001:db8:1:ffff::9', '2001:db8:1:ffff::/64'))).toBe('2001:db8:1::/48');
    expect(draftShareKey(v6('2001:db8:2:2::1', '2001:db8:2:2::/64'))).toBe('2001:db8:2::/48');
    expect(draftShareKey(client('203.0.113.7'))).toBe('203.0.113.7');
    expect(draftShareKey(PRIVATE)).toBe(PRIVATE.key);

    const { claude } = fakeClaude({ 'bureau.explain-draft': Array.from({ length: 4 }, () => fakeMessage.json(draft)) });
    const { svc, indexer } = service({ model: claude, draftsPerHour: 30, draftsPerClientPerHour: 1 });
    const keys = Array.from({ length: 3 }, (_, i) => {
      const key = String(i + 4).repeat(64);
      indexer.records.set(key, { ...STATE_RECORDS.flagged, key, k: i + 4 });
      return key;
    });
    const status = async (key: string, c: ClientAddress): Promise<string | undefined> => {
      const out = await svc.explain(key, { draft: true, client: c });
      return out.ok ? (out.value.draft?.status === 'ok' ? 'ok' : (out.value.draft as { reason: string }).reason) : 'error';
    };
    expect(await status(keys[0] as string, v6('2001:db8:1:2::1', '2001:db8:1:2::/64'))).toBe('ok');
    // Another /64 of the same /48: the same share, already used.
    expect(await status(keys[1] as string, v6('2001:db8:1:3::1', '2001:db8:1:3::/64'))).toBe('rate_limited');
    expect(await status(keys[2] as string, v6('2001:db8:2:2::1', '2001:db8:2:2::/64'))).toBe('ok');
  });

  it('passes the client’s address on to the indexer, and nothing for a private or unknown caller', async () => {
    const { svc, indexer } = service();
    await svc.explain(OWNER, { client: client('203.0.113.7') });
    await svc.explain(OWNER, { client: PRIVATE });
    await svc.explain(OWNER);
    expect(indexer.forwarded).toEqual(['203.0.113.7', undefined, undefined]);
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

  it('limits each client’s review requests as well as all of them together', async () => {
    const { svc, indexer } = service({ reviewsPerHour: 100, reviewsPerClientPerHour: 2 });
    const from = (ip: string, reason: string) => svc.requestReview({ key: OWNER, reason }, { client: client(ip) });
    expect((await from('203.0.113.7', 'a')).status).toBe(202);
    expect((await from('203.0.113.7', 'b')).status).toBe(202);
    expect(await from('203.0.113.7', 'c')).toMatchObject({ ok: false, status: 429, error: 'too_many_requests' });
    // Another client still gets through: one client cannot shut the intake for everyone.
    expect((await from('198.51.100.1', 'd')).status).toBe(202);
    expect(indexer.reviews.map((r) => r.reason)).toEqual(['a', 'b', 'd']);
    // Each forwarded request names its own client to the indexer.
    expect(indexer.forwarded).toEqual(['203.0.113.7', '203.0.113.7', '198.51.100.1']);
  });

  it('keeps the shared hourly budget for calls the indexer cannot count against a client, so many clients cannot shut the intake', async () => {
    const { svc, indexer } = service({ reviewsPerHour: 2, reviewsPerClientPerHour: 5 });
    // Requests spread over many clients each reach the indexer, which limits each client itself.
    for (let i = 1; i <= 6; i++) expect((await svc.requestReview({ key: OWNER, reason: `r${i}` }, { client: client(`203.0.113.${i}`) })).status).toBe(202);
    // Calls without a forwardable client (a private-network caller, or none) share the hourly budget.
    expect((await svc.requestReview({ key: OWNER, reason: 'p1' }, { client: PRIVATE })).status).toBe(202);
    expect((await svc.requestReview({ key: OWNER, reason: 'p2' })).status).toBe(202);
    expect(await svc.requestReview({ key: OWNER, reason: 'p3' }, { client: PRIVATE })).toMatchObject({ ok: false, status: 429, error: 'too_many_requests' });
    // ... and a public client still gets through.
    expect((await svc.requestReview({ key: OWNER, reason: 'r7' }, { client: client('198.51.100.1') })).status).toBe(202);
    expect(indexer.reviews).toHaveLength(9);
  });

  it('answers 200 with the open request when the indexer says the key has used up its day', async () => {
    const { svc, indexer } = service();
    indexer.reviewAnswer = { reviewId: '7d9f2b1c-4a5e-4f3b-9c2d-1e2f3a4b5c6d', existing: true };
    expect(await svc.requestReview({ key: OWNER, reason: 'a' })).toEqual({ ok: true, status: 200, value: { reviewId: '7d9f2b1c-4a5e-4f3b-9c2d-1e2f3a4b5c6d', existing: true } });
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

describe('KeyedHourlyBucket', () => {
  it('gives each key its own bucket, refilled over the hour, and forgets the least recent key beyond maxKeys', () => {
    let t = 0;
    const b = new KeyedHourlyBucket(2, { maxKeys: 2, now: () => t });
    expect([b.take('a'), b.take('a'), b.take('a')]).toEqual([true, true, false]);
    expect(b.take('b')).toBe(true);
    t = 1_800_000;
    expect(b.take('a')).toBe(true);
    expect(b.take('a')).toBe(false);
    // A third key evicts the least recently used one ('b'), which starts full again.
    expect(b.take('c')).toBe(true);
    expect([b.take('b'), b.take('b')]).toEqual([true, true]);
    expect(() => new KeyedHourlyBucket(-1)).toThrow(RangeError);
  });
});
