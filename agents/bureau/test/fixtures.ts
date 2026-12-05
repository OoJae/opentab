/**
 * Test fixtures: indexer standing records for every state, a scripted StandingSource and a Claude
 * built on agent-kit's FakeClaudeClient. Accounts are TEST ONLY, derived from public labels.
 */
import { type Claude, createClaude, type Logger } from '@opentab/agent-kit';
import { FakeClaudeClient, type FakeStep } from '@opentab/agent-kit/testing';
import { accountAddressToBase58, sha256, toHex, utf8 } from '@opentab/codec';
import { type CallOptions, IndexerApiError, type ReviewAccepted, type ReviewRequest, type Standing } from '@opentab/indexer-client';
import type { BureauEvent } from '@opentab/indexer-client';
import type { StandingSource } from '../src/index.js';

export const OWNER = accountAddressToBase58(sha256(utf8('opentab test-only account: bureau owner')));
export const SUBJECT = toHex(sha256(utf8('opentab test-only subject key')));
/** 2026-11-19T12:00:00Z */
export const NOW = Date.UTC(2026, 10, 19, 12);
const iso = (ms: number): string => new Date(ms).toISOString();
export const tx = (label: string): string => toHex(sha256(utf8(`tx ${label}`)));

export function event(kind: BureauEvent['kind'], atMs: number, data: Record<string, string | null> = {}): BureauEvent {
  return { kind, txHash: tx(`${kind}${atMs}`), blockHeight: String(atMs % 1_000_000), at: iso(atMs), data };
}

export function standing(overrides: Partial<Standing> = {}, counters: Record<string, string> = {}): Standing {
  return {
    key: OWNER,
    tier: 0,
    k: 0,
    openLimits: '0',
    flagUntil: null,
    counters: { openDefaults: '0', defaultsTotal: '0', onTimeCycles: '0', ...counters },
    history: [],
    ...overrides,
  };
}

const HOUR = 3_600_000;
const reported = event('DefaultReported', NOW - 2 * HOUR, { tabId: '7', evidenceHash: toHex(sha256(utf8('evidence'))) });

/** One indexer record per standing state. */
export const STATE_RECORDS = {
  no_record: standing({ tier: null }),
  clean: standing({ openLimits: '50000000' }, { onTimeCycles: '3' }),
  climbing: standing({ k: 2, openLimits: '120500000' }, { onTimeCycles: '6' }),
  flagged: standing({ flagUntil: iso(NOW + 20 * HOUR), history: [reported] }, { openDefaults: '1', defaultsTotal: '1' }),
  flag_expired: standing({ flagUntil: iso(NOW - HOUR), history: [reported] }, { openDefaults: '1', defaultsTotal: '1' }),
  flag_cleared: standing(
    { flagUntil: iso(NOW - HOUR), history: [reported, event('FlagCleared', NOW - HOUR, { evidenceHash: toHex(sha256(utf8('review'))) })] },
    { openDefaults: '1', defaultsTotal: '1' },
  ),
  cured: standing({ flagUntil: iso(NOW + 20 * HOUR), history: [reported, event('DefaultCured', NOW - HOUR, { tabId: '7' })] }, { defaultsTotal: '1' }),
} as const;

/** A scripted indexer: answers `records[key]`, or throws `error`; keeps the client address each call passed on. */
export class FakeIndexer implements StandingSource {
  readonly records = new Map<string, Standing>();
  readonly reviews: ReviewRequest[] = [];
  /** `forwardedFor` of each call, in order (undefined: none). */
  readonly forwarded: (string | undefined)[] = [];
  error: Error | null = null;
  reviewError: Error | null = null;
  /** Set: requestReview answers this (the indexer's `existing` answer). */
  reviewAnswer: ReviewAccepted | null = null;

  async standing(key: string, opts: CallOptions = {}): Promise<Standing> {
    this.forwarded.push(opts.forwardedFor);
    if (this.error !== null) throw this.error;
    const r = this.records.get(key);
    if (r === undefined) throw new IndexerApiError(404, 'not_found', 'no such standing key');
    return r;
  }

  async requestReview(body: ReviewRequest, opts: CallOptions = {}): Promise<ReviewAccepted> {
    this.forwarded.push(opts.forwardedFor);
    if (this.reviewError !== null) throw this.reviewError;
    if (this.reviewAnswer !== null) return this.reviewAnswer;
    this.reviews.push(body);
    return { reviewId: '6a8f5e1c-2b7d-4c3e-9f10-1a2b3c4d5e6f' };
  }
}

/** A Claude over a scripted fake client. */
export function fakeClaude(script: Record<string, FakeStep[]> = {}): { fake: FakeClaudeClient; claude: Claude<FakeClaudeClient> } {
  const fake = new FakeClaudeClient(script);
  return { fake, claude: createClaude({ client: fake, sleep: async () => {} }) };
}

/** A logger that keeps its lines. */
export function memoryLogger(): { log: Logger; lines: string[] } {
  const lines: string[] = [];
  return { lines, log: (level, msg, fields) => void lines.push(JSON.stringify({ level, msg, ...fields })) };
}
