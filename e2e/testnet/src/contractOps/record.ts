/**
 * The contract-ops run record: the `opentab-evidence/v1` bundle of a finished run, or of one that
 * stopped part way. closeLine and pruneExpired cannot be repeated (the line is Closed, the record
 * pruned), so a hash that went out must never be lost with the run: the run's journal (journal.ts)
 * notes each transaction before it is sent ({@link SentTx}) and keeps a partial record on disk until
 * the run finishes.
 *
 * A partial record is marked three ways: its file name ends in `-partial`, its `run.partial` says
 * where and why the run stopped, and its label starts with `PARTIAL`. It lists every transaction
 * that went out, in the order sent: the ones the run checked with their measurements, the others
 * with their sender only. `opentab verify demo` checks each of them and then refuses the record as
 * a whole. Pure: tests feed it values.
 */
import { type ContractAddress } from '@opentab/codec';
import { type BundleTx, type EvidenceBundle, TX_KINDS, type TxKind } from '@useopentab/cli/bundle';
import { type AccountName, ACCOUNTS } from '../config.js';
import { clip, evidenceBundle, explorerTx, type TxMeasure } from '../evidence.js';

/** A transaction the run signed and sent, noted before it was sent. */
export interface SentTx {
  readonly hash: string;
  readonly kind: TxKind;
  readonly sender: AccountName;
  /** What it was, in a few words. */
  readonly what: string;
}

/** Where a run stopped and why. */
export interface PartialRun {
  /** The step it was in: `preflight`, a leg (`close-line`, `prune`, `raise-limit`) or `evidence`. */
  readonly stoppedIn: string;
  readonly reason: string;
}

/** The bundle kind of a `tab_bureau` entrypoint (`tab_bureau.closeLine` → `closeLine`), else `other`. */
export function kindOfEntrypoint(receiveName: string): TxKind {
  const name = receiveName.startsWith('tab_bureau.') ? receiveName.slice('tab_bureau.'.length) : '';
  return (TX_KINDS as readonly string[]).includes(name) ? (name as TxKind) : 'other';
}

/** The record's files in e2e/runs: `<runId>.json` and `.md`, or `<runId>-partial.*` for a partial record. */
export function recordFiles(runId: string, partial: boolean): { readonly json: string; readonly md: string } {
  const base = partial ? `${runId}-partial` : runId;
  return { json: `${base}.json`, md: `${base}.md` };
}

/** The label of a transaction that went out but whose outcome the run did not record. */
export function unrecordedLabel(t: Pick<SentTx, 'hash' | 'what'>): string {
  const tail = ` | sent; outcome not recorded: the run stopped | ${explorerTx(t.hash)}`;
  return `${clip(t.what, 256 - tail.length)}${tail}`;
}

/**
 * The run record. Complete (`partial` null): the measured transactions. Partial: every sent
 * transaction in the order sent, measured or not, then any measured one not noted as sent.
 */
export function opsBundle(o: {
  readonly runId: string;
  readonly label: string;
  readonly genesis: Uint8Array;
  readonly bureau: ContractAddress;
  readonly generatedAt: string;
  readonly txs: readonly TxMeasure[];
  readonly sent: readonly SentTx[];
  readonly tabs: readonly { readonly tabId: bigint; readonly openTx: string; readonly settlements: readonly string[] }[];
  readonly partial: PartialRun | null;
}): EvidenceBundle {
  const base = evidenceBundle({
    runId: o.runId,
    label: o.partial === null ? o.label : `PARTIAL (stopped in ${o.partial.stoppedIn}): ${o.label}`,
    genesis: o.genesis,
    bureau: o.bureau,
    generatedAt: o.generatedAt,
    transactions: o.txs,
    lines: [],
    tabs: o.tabs,
    receipts: [],
  });
  if (o.partial === null) return base;
  const measured = new Map(base.transactions.map((t) => [t.hash, t]));
  const listed = new Set<string>();
  const transactions: BundleTx[] = [];
  for (const s of o.sent) {
    if (listed.has(s.hash)) continue;
    listed.add(s.hash);
    transactions.push(measured.get(s.hash) ?? { hash: s.hash, kind: s.kind, label: unrecordedLabel(s), expect: { sender: ACCOUNTS[s.sender] } });
  }
  for (const t of base.transactions) if (!listed.has(t.hash)) transactions.push(t);
  return {
    ...base,
    run: { ...base.run, partial: { stoppedIn: clip(o.partial.stoppedIn, 64), reason: clip(o.partial.reason.trim() === '' ? 'no reason was given' : o.partial.reason) } },
    transactions,
  };
}
