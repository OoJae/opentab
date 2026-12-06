/**
 * Follows a submitted transaction through the indexer until it appears, then reports whether the
 * expected bureau event was recorded. Gives up politely after a bounded number of polls.
 */
import { type ReactNode, useEffect, useState } from 'react';
import type { TxDetail } from '../api/indexer.js';
import { ApiError } from '../lib/http.js';
import { useServices } from '../services.js';
import { Notice, Progress, TxLink } from './ui.js';

/** Polls at most this many times, `POLL_INTERVAL_MS` apart. */
const MAX_POLLS = 40;
const POLL_INTERVAL_MS = 3_000;

type Outcome =
  | { readonly status: 'waiting' }
  | { readonly status: 'found'; readonly tx: TxDetail }
  | { readonly status: 'unknown' };

export function TxConfirmation({
  hash,
  expectKind,
  describe,
  more,
}: {
  hash: string;
  /** The bureau event kind that marks success, e.g. `LineOpened`. */
  expectKind: string;
  /** Success text from the event's decoded data. */
  describe: (data: Readonly<Record<string, string | null>>) => string;
  /** More to show on success, from the same data. */
  more?: (data: Readonly<Record<string, string | null>>) => ReactNode;
}) {
  const { indexer, sleep } = useServices();
  const [outcome, setOutcome] = useState<Outcome>({ status: 'waiting' });

  useEffect(() => {
    let alive = true;
    void (async () => {
      for (let i = 0; i < MAX_POLLS && alive; i++) {
        try {
          const tx = await indexer.tx(hash);
          if (alive) setOutcome({ status: 'found', tx });
          return;
        } catch (e) {
          if (!(e instanceof ApiError && e.status === 404)) break;
        }
        await sleep(POLL_INTERVAL_MS);
      }
      if (alive) setOutcome({ status: 'unknown' });
    })();
    return () => {
      alive = false;
    };
  }, [hash, indexer, sleep]);

  if (outcome.status === 'waiting') return <Progress>Waiting for the transaction to be finalized and indexed…</Progress>;
  if (outcome.status === 'unknown') {
    return (
      <Notice tone="info" title="The indexer has not reported this transaction yet.">
        <p>
          Check it on CCDExplorer: <TxLink hash={hash} full />
        </p>
      </Notice>
    );
  }
  const event = outcome.tx.events.find((e) => e.kind === expectKind);
  if (event === undefined) {
    return (
      <Notice tone="warning" title={`The transaction is on chain, but no ${expectKind} event was recorded. It may have been rejected.`}>
        <p>
          Details on CCDExplorer: <TxLink hash={hash} full />
        </p>
      </Notice>
    );
  }
  return (
    <Notice tone="success" title={describe(event.data)}>
      <p>
        Finalized in block {outcome.tx.blockHeight}: <TxLink hash={hash} full />
      </p>
      {more?.(event.data)}
    </Notice>
  );
}
