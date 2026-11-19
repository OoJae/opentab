/**
 * Standing facts: the indexer's `GET /v1/standing/:key` answer, checked and normalized for the
 * templates. Only values with a known shape reach a template or a model (decimal ids, hex hashes,
 * ISO times); anything else in the indexer's event data is ignored.
 */
import { isAccountAddress } from '@opentab/codec';
import type { BureauEvent, IndexerClient, ReviewRequest, Standing } from '@opentab/indexer-client';

/** The indexer calls the Bureau makes (`IndexerClient` implements them). */
export type StandingSource = Pick<IndexerClient, 'standing' | 'requestReview'>;
export type { ReviewRequest, Standing };

/** A standing key as the API spells it: a base58 owner account (T0) or a 32-byte subject key (T1/T2). */
export function parseStandingKey(text: string): { readonly key: string; readonly kind: 'account' | 'subject' } | null {
  if (/^[0-9a-f]{64}$/.test(text)) return { key: text, kind: 'subject' };
  if (/^[1-9A-HJ-NP-Za-km-z]{50}$/.test(text) && isAccountAddress(text)) return { key: text, kind: 'account' };
  return null;
}

/** One history entry, reduced to the fields a template may show. */
export interface HistoryEntry {
  readonly kind: BureauEvent['kind'];
  readonly at: string;
  readonly txHash: string;
  readonly tabId: string | null;
  readonly evidenceHash: string | null;
}

export interface StandingFacts {
  readonly key: string;
  readonly kind: 'account' | 'subject';
  /** null when no line names the key yet. */
  readonly tier: number | null;
  readonly k: number;
  /** microCCD. */
  readonly openLimits: bigint;
  /** ms since the epoch, or null when no flag was ever set. */
  readonly flagUntil: number | null;
  readonly openDefaults: number;
  readonly defaultsTotal: number;
  readonly onTimeCycles: number;
  /** Oldest first. */
  readonly history: readonly HistoryEntry[];
}

/** The indexer's standing answer lacks a counter the templates need. */
export class IncompleteStandingError extends Error {
  override readonly name = 'IncompleteStandingError';
}

/** Counter names (the `Standing` fields of spec §3.3, as the codec spells them). */
export const REQUIRED_COUNTERS = ['openDefaults', 'defaultsTotal', 'onTimeCycles'] as const;

function counter(s: Standing, name: (typeof REQUIRED_COUNTERS)[number]): number {
  const v = s.counters[name];
  if (v === undefined) throw new IncompleteStandingError(`the standing answer has no ${name} counter`);
  const n = Number(v);
  if (!Number.isSafeInteger(n)) throw new IncompleteStandingError(`the ${name} counter is out of range`);
  return n;
}

const DECIMAL = /^(0|[1-9][0-9]{0,19})$/;
const HASH = /^[0-9a-f]{64}$/;

function field(data: Readonly<Record<string, string | null>>, name: string, shape: RegExp): string | null {
  const v = data[name];
  return typeof v === 'string' && shape.test(v) ? v : null;
}

/** Normalizes the indexer's answer for `key`. Throws {@link IncompleteStandingError}. */
export function standingFacts(key: { readonly key: string; readonly kind: 'account' | 'subject' }, s: Standing): StandingFacts {
  const flag = s.flagUntil === null ? null : Date.parse(s.flagUntil);
  return {
    key: key.key,
    kind: key.kind,
    tier: s.tier,
    k: s.k,
    openLimits: BigInt(s.openLimits),
    flagUntil: flag === null || flag <= 0 ? null : flag,
    openDefaults: counter(s, 'openDefaults'),
    defaultsTotal: counter(s, 'defaultsTotal'),
    onTimeCycles: counter(s, 'onTimeCycles'),
    history: [...s.history]
      .sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
      .map((e) => ({
        kind: e.kind,
        at: new Date(Date.parse(e.at)).toISOString(),
        txHash: e.txHash,
        tabId: field(e.data, 'tabId', DECIMAL),
        evidenceHash: field(e.data, 'evidenceHash', HASH),
      })),
  };
}

/** Facts of a key the indexer has never seen. */
export function emptyFacts(key: { readonly key: string; readonly kind: 'account' | 'subject' }): StandingFacts {
  return { key: key.key, kind: key.kind, tier: null, k: 0, openLimits: 0n, flagUntil: null, openDefaults: 0, defaultsTotal: 0, onTimeCycles: 0, history: [] };
}
