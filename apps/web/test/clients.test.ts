import { describe, expect, it } from 'vitest';
import { httpFacilitatorClient } from '../src/api/facilitator.js';
import { httpIndexerClient, isStandingKey, metricsSchema, standingSchema } from '../src/api/indexer.js';
import { httpVerifierClient } from '../src/api/verifier.js';
import { ApiError } from '../src/lib/http.js';
import { OWNER, SPONSOR, verifierConfig } from './fakes.js';

function recorder(answer: unknown, status = 200) {
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  const fetchFn = async (url: string, init?: RequestInit): Promise<Response> => {
    calls.push({ url, init });
    return new Response(JSON.stringify(answer), { status, headers: { 'content-type': 'application/json' } });
  };
  return { calls, fetchFn };
}

const metrics = {
  sellers: '2',
  buyers: '1',
  lines: '1',
  tabs: '2',
  settledCycles: '4',
  settledMicroCcd: '1200000',
  settledCalls: '1200',
  defaults: '1',
  cures: '0',
  vouchersReported: '3',
  notaryPaidRepairs: '0',
  notaryRepairs: '0',
  sponsoredTx: '9',
  sponsorSpendMicroCcd: '45000',
  paidCallsPerSponsoredTx: null,
};

describe('httpIndexerClient', () => {
  it('builds the documented paths from the configured base', async () => {
    const { calls, fetchFn } = recorder({ ours: metrics, external: metrics, generatedAt: '2026-11-19T12:00:00Z' });
    await httpIndexerClient('https://indexer.opentab.example/', fetchFn).metricsSummary();
    expect(calls[0]?.url).toBe('https://indexer.opentab.example/v1/metrics/summary');
  });

  it('reads the bureau module from /v1/bureau/module and validates it', async () => {
    const record = { contract: '<13064,0>', expected: null, live: null, matches: null, error: null, history: [], historyThrough: null };
    const { calls, fetchFn } = recorder(record);
    await expect(httpIndexerClient('https://indexer.opentab.example', fetchFn).bureauModule()).resolves.toEqual(record);
    expect(calls[0]?.url).toBe('https://indexer.opentab.example/v1/bureau/module');
    const bad = recorder({ ...record, live: { moduleRef: 'XYZ', height: '1', checkedAt: '2026-11-19T12:00:00Z' } });
    await expect(httpIndexerClient('https://indexer.opentab.example', bad.fetchFn).bureauModule()).rejects.toBeInstanceOf(ApiError);
  });

  it('reads a seller and pages of bureau events from their documented routes', async () => {
    const page = { items: [], next: null };
    const { calls, fetchFn } = recorder(page);
    const client = httpIndexerClient('https://indexer.opentab.example', fetchFn);
    await expect(client.bureauEvents({ kind: 'SellerRegistered', limit: 500 })).resolves.toEqual(page);
    await client.bureauEvents({ kind: 'SellerRegistered', since: 'WyI1MTczNjI1OSIsIjAiLCIwIl0', limit: 500 });
    await client.bureauEvents({});
    expect(calls.map((c) => c.url)).toEqual([
      'https://indexer.opentab.example/v1/bureau/events?kind=SellerRegistered&limit=500',
      'https://indexer.opentab.example/v1/bureau/events?kind=SellerRegistered&since=WyI1MTczNjI1OSIsIjAiLCIwIl0&limit=500',
      'https://indexer.opentab.example/v1/bureau/events',
    ]);
    await expect(client.bureauEvents({ since: '../x' })).rejects.toThrow('invalid events cursor');
    await expect(client.bureauEvents({ limit: 501 })).rejects.toThrow('invalid events limit');
    await expect(client.seller('../1')).rejects.toThrow('invalid token id');
    await expect(client.seller('1494')).rejects.toBeInstanceOf(ApiError);
    expect(calls.at(-1)?.url).toBe('https://indexer.opentab.example/v1/bureau/sellers/1494');
    expect(calls).toHaveLength(4);
  });

  it('validates path parameters before building a URL', async () => {
    const { calls, fetchFn } = recorder({});
    const client = httpIndexerClient('https://indexer.opentab.example', fetchFn);
    await expect(client.agent('../admin')).rejects.toThrow(TypeError);
    await expect(client.tx('ABC')).rejects.toThrow(TypeError);
    await expect(client.standing('x/../../y')).rejects.toThrow(TypeError);
    expect(calls).toHaveLength(0);
  });

  it('posts review requests without an empty contact', async () => {
    const reviewId = '0b5d3c8e-4a6f-4c2e-9d1a-7f3e2b1c0a99';
    const { calls, fetchFn } = recorder({ reviewId }, 202);
    const client = httpIndexerClient('https://indexer.opentab.example', fetchFn);
    await expect(client.requestReview({ key: OWNER, reason: 'The default was cured.' })).resolves.toEqual({ reviewId });
    expect(calls[0]?.url).toBe('https://indexer.opentab.example/v1/review');
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ key: OWNER, reason: 'The default was cured.' });
  });

  it('fails closed on a malformed answer', async () => {
    const { fetchFn } = recorder({ ...metrics, sellers: -1 });
    const client = httpIndexerClient('https://indexer.opentab.example', fetchFn);
    await expect(client.metricsSummary()).rejects.toBeInstanceOf(ApiError);
  });

  it('recognizes standing keys', () => {
    expect(isStandingKey(OWNER)).toBe(true);
    expect(isStandingKey('ab'.repeat(32))).toBe(true);
    expect(isStandingKey('AB'.repeat(32))).toBe(false);
    expect(isStandingKey('ab'.repeat(31))).toBe(false);
    expect(isStandingKey('')).toBe(false);
  });

  it('reads tier and ladder step as the indexer contract types them (numbers; tier null before any line)', () => {
    const s = standingSchema.parse({ key: OWNER, tier: 1, k: 3, openLimits: '0', flagUntil: null, counters: { onTime: '4' }, history: [] });
    expect(s.tier).toBe(1);
    expect(s.k).toBe(3);
    expect(standingSchema.parse({ ...s, tier: null }).tier).toBeNull();
    expect(standingSchema.safeParse({ ...s, tier: '1' }).success).toBe(false);
  });

  it('reads an indexer deployed before settledCalls and notaryPaidRepairs, and no unpublished figure', () => {
    // An indexer deployed before settledCalls and notaryPaidRepairs still parses; a malformed one does not.
    const { settledCalls: _calls, notaryPaidRepairs: _paid, ...older } = metrics;
    expect(metricsSchema.parse(older).settledCalls).toBeUndefined();
    expect(metricsSchema.safeParse({ ...metrics, settledCalls: '-1' }).success).toBe(false);
    // Registry checks per paid call is not published by the indexer, so the dashboard no longer reads it.
    expect('registryChecksPerCall' in metricsSchema.parse({ ...metrics, registryChecksPerCall: '2.50' })).toBe(false);
  });
});

describe('httpVerifierClient and httpFacilitatorClient', () => {
  it('call the documented routes', async () => {
    const v = recorder(verifierConfig);
    await expect(httpVerifierClient('https://verifier.opentab.example', v.fetchFn).config()).resolves.toEqual(verifierConfig);
    expect(v.calls[0]?.url).toBe('https://verifier.opentab.example/config');

    const f = recorder({ sponsoredTransaction: {}, transaction: 'ab', expiry: 1, nonce: '7', energy: '3790', sponsor: SPONSOR });
    await httpFacilitatorClient('https://facilitator.opentab.example', f.fetchFn).sponsorBuild({
      sender: OWNER,
      contract: { index: '13064', subindex: '0' },
      entrypoint: 'openLine',
      parameter: 'ab',
    });
    expect(f.calls[0]?.url).toBe('https://facilitator.opentab.example/sponsor/build');
    expect(f.calls[0]?.init?.method).toBe('POST');
  });

  it('surface the service error codes', async () => {
    const v = recorder({ error: 'presentation_rejected', message: 'no', upstreamCode: 'x' }, 422);
    const e = await httpVerifierClient('https://verifier.opentab.example', v.fetchFn)
      .verify({ presentation: {}, verificationRequest: {} })
      .catch((err: unknown) => err);
    expect(e).toBeInstanceOf(ApiError);
    expect((e as ApiError).code).toBe('presentation_rejected');
    expect((e as ApiError).details).toEqual({ upstreamCode: 'x' });
  });
});
