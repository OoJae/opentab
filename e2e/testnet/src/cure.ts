/**
 * The cure of a default a run provoked itself (tab D, and tab D2 of the drp leg), when the run stops
 * between the report and its own cure step. The run calls {@link cureLeftDefaults} in its `finally`,
 * while its keyd, tab-gates and facilitator still run: the buyer's lane state and the seller gate's
 * receipt store needed for the cure exist only there in CI (a nightly's runner is thrown away), so no
 * later CI run could cure the default and every nightly after it would stop at its cleanup step.
 *
 * A process that is killed (a cancelled job, the job's timeout) runs no `finally`. A nightly that
 * fails or is cancelled keeps its state as the `golden-path-state` artifact for 7 days, and a local
 * run with that state restored as its GP_STATE_DIR cures the default in its cleanup step. Otherwise
 * the default stays until an admin resolves it after review ({@link resolveDefaultRemedy}); the
 * next run then closes the tab, which is Active again.
 */
import { ExpectationError, expectThat, stepName } from './expect.js';

/** A tab of the run that may be Defaulted when the run stops. */
export interface LeftDefault {
  /** How the run names it (`tab D`). */
  readonly name: string;
  readonly tabId: bigint;
  /** The tab's status on chain (after any report the gate has submitted is final); null when it could not be read. */
  readonly status: () => Promise<string | null>;
  /** Settles everything receipted on the tab (`Tab.settle({ through: 'current' })`). */
  readonly settle: () => Promise<{ readonly txHash: string; readonly amount: bigint } | null>;
}

export interface CureOutcome {
  readonly name: string;
  readonly tabId: bigint;
  /** `not-defaulted`: nothing to cure; `cured`: a settlement was sent; `failed`: still Defaulted, or unknown. */
  readonly outcome: 'not-defaulted' | 'cured' | 'failed';
  readonly attempts: number;
  readonly txHash?: string;
  readonly error?: string;
  /** For `failed`: what to do instead. */
  readonly remedy?: string;
}

export interface CureDeps {
  readonly log: (msg: string, fields: Record<string, unknown>) => void;
  readonly sleep: (ms: number) => Promise<void>;
  /** Settlement attempts per tab. Default 3. */
  readonly attempts?: number;
  /** Wait between attempts, ms (times the attempt number). Default 10 000. */
  readonly retryMs?: number;
}

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/**
 * What an operator does about a CI default the run could not cure: a local run cures it from the
 * stopped run's state (keyd lane state and gate receipt store), which a CI runner does not keep
 * past its job, so for a nightly that is its `golden-path-state` artifact; failing that, the admin
 * resolves it after review.
 */
export function resolveDefaultRemedy(tabId: bigint): string {
  return (
    `tab ${tabId} stays Defaulted and its line's owner flagged. A local run cures it from the state of the run that left it (keyd lane state and gate store): ` +
    "the same machine's GP_STATE_DIR, or for a nightly its golden-path-state artifact (kept 7 days) restored as GP_STATE_DIR (e2e/testnet/README.md); " +
    'a CI run cannot, as each starts on a fresh runner. Otherwise the admin resolves it after review (docs/runbooks/review.md): ' +
    `pnpm exec tsx scripts/ops/review.ts resolve-default --tab ${tabId} --decision <record>, then the same with --execute; the next run closes the tab.`
  );
}

/**
 * The cleanup step's cure of a Defaulted tab an earlier run left open: settles it from this
 * machine's keyd lane state and gate store, or fails the step with {@link resolveDefaultRemedy}
 * when it cannot (the settlement fails, or nothing here is receipted on the tab, as after a CI run
 * whose state went with its runner).
 */
export async function cureEarlierDefault<T>(tabId: bigint, settle: () => Promise<T | null>): Promise<T> {
  let cured: T | null;
  try {
    cured = await settle();
  } catch (e) {
    throw new ExpectationError(stepName(), `tab ${tabId} from an earlier run is Defaulted and could not be cured here (${errorText(e)}). ${resolveDefaultRemedy(tabId)}`);
  }
  expectThat(cured !== null, `nothing to settle on Defaulted tab ${tabId} from this machine's state. ${resolveDefaultRemedy(tabId)}`);
  return cured;
}

/** Whether a second read of `t`'s status shows it is not Defaulted (false when it cannot be read). */
async function notDefaulted(t: LeftDefault, deps: CureDeps): Promise<boolean> {
  try {
    const again = await t.status();
    return again !== null && again !== 'Defaulted';
  } catch (e) {
    deps.log('left default: status not read', { tab: t.name, tabId: t.tabId, error: errorText(e) });
    return false;
  }
}

/**
 * Cures each tab of `tabs` that is Defaulted (or whose status cannot be read), with retries. Never
 * throws: the run's own error stays the one it reports.
 */
export async function cureLeftDefaults(tabs: readonly LeftDefault[], deps: CureDeps): Promise<CureOutcome[]> {
  const max = deps.attempts ?? 3;
  const wait = deps.retryMs ?? 10_000;
  const out: CureOutcome[] = [];
  for (const t of tabs) {
    let status: string | null;
    try {
      status = await t.status();
    } catch (e) {
      deps.log('left default: status not read', { tab: t.name, tabId: t.tabId, error: errorText(e) });
      status = null;
    }
    if (status !== null && status !== 'Defaulted') {
      out.push({ name: t.name, tabId: t.tabId, outcome: 'not-defaulted', attempts: 0 });
      continue;
    }
    deps.log('the run stopped before its cure: curing its default now', { tab: t.name, tabId: t.tabId, status });
    let last = '';
    let tried = 0;
    let done: CureOutcome | null = null;
    for (let attempt = 1; attempt <= max && done === null; attempt++) {
      tried = attempt;
      try {
        const settled = await t.settle();
        if (settled === null) {
          last = 'nothing to settle on the tab';
          // Nothing due: the tab is not Defaulted after all (its status was not read), or its
          // receipts are gone. Only a status read now tells which; unread, it counts as failed.
          if (status === null && (await notDefaulted(t, deps))) done = { name: t.name, tabId: t.tabId, outcome: 'not-defaulted', attempts: attempt };
          else break;
        } else {
          done = { name: t.name, tabId: t.tabId, outcome: 'cured', attempts: attempt, txHash: settled.txHash };
          deps.log('left default cured', { tab: t.name, tabId: t.tabId, tx: settled.txHash, amount: settled.amount, attempt });
        }
      } catch (e) {
        last = errorText(e);
        deps.log('left default: cure failed', { tab: t.name, tabId: t.tabId, attempt, error: last });
        if (attempt < max) await deps.sleep(wait * attempt);
      }
    }
    if (done === null) {
      const remedy = resolveDefaultRemedy(t.tabId);
      done = { name: t.name, tabId: t.tabId, outcome: 'failed', attempts: tried, error: last, remedy };
      deps.log('left default NOT cured', { tab: t.name, tabId: t.tabId, error: last, remedy });
    }
    out.push(done);
  }
  return out;
}
