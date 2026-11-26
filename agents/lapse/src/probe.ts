/**
 * `probeLapse`: the STAGED check that a default follows its owner. At T0, standing is keyed to the
 * owner account: Lapse-3 is the defaulted Lapse-1's owner's (O3) second agent with a line of its
 * own, so its handshake with any seller that reads the bureau is refused (403 `owner_defaulted`);
 * the probe records that refusal. Lapse-2 sits under the same person's other account (O3p), a
 * separate T0 standing key, so only the unique tier (T1, one standing per identity document) would
 * refuse it; with T1 the owner's `openLine` is refused first, in the owner's own wallet flow.
 *
 * A probe that is not refused opens a real tab, so it dials only when it can show something: the
 * line's standing must be flagged (read from the chain first; otherwise `owner_not_flagged` and
 * nothing is sent), and no earlier probe of this agent may have opened a tab (`probe_tab_held`).
 * A tab it opens anyway (a seller that does not read the bureau, or a flag that ended in between)
 * is recorded in the state file, so a restart with `RUN_ON_START=probe` does not open another.
 */
import { type Logger, silentLogger } from '@opentab/agent-kit';
import { isFlagged, type Standing } from '@opentab/codec';
import type { LapseChain, LapseTabs, LineStanding } from './ports.js';
import { type LapseAgent, type Staged, staged, stagedLogger } from './staged.js';
import type { LapseStateStore } from './state.js';

/**
 * - `owner_defaulted`: the seller's handshake answered 403 `owner_defaulted`, the evidence the probe is after;
 * - `seller_refused_other`: the seller refused for another reason;
 * - `stopped_before_seller`: the tab stopped in the buyer client's own reads and checks (`no_room`,
 *   `line_full`, ...), the chain or the facilitator: no evidence either way;
 * - `opened`: the seller opened a tab (it does not read the bureau, or the flag ended);
 * - `owner_not_flagged`, `probe_tab_held`: nothing was sent (see the module comment).
 */
export type ProbeVerdict = 'owner_defaulted' | 'seller_refused_other' | 'stopped_before_seller' | 'opened' | 'owner_not_flagged' | 'probe_tab_held';

export type ProbeReport = Staged<
  | {
      readonly verdict: 'owner_not_flagged' | 'probe_tab_held';
      readonly attempted: false;
      readonly ownerFlagged: boolean | null;
      /** When the flag ends (ISO), null when not flagged or not read. */
      readonly ownerFlagUntil: string | null;
      /** The tab an earlier probe opened (`probe_tab_held`). */
      readonly tabId: string | null;
    }
  | {
      readonly verdict: 'owner_defaulted' | 'seller_refused_other' | 'stopped_before_seller';
      readonly attempted: true;
      readonly refused: true;
      /**
       * Whether the seller's handshake answered with the refusal: the evidence the probe is after.
       * False when the tab stopped elsewhere: the buyer client's own reads and checks before the
       * handshake (`no_room`, `line_full`, `standing_too_low`, ...), the chain or the facilitator.
       */
      readonly bySeller: boolean;
      readonly code: string;
      readonly remoteStatus: number | null;
      readonly remoteCode: string | null;
      /** The seller's `message` (its 403 body is `{ error, message }`), cut to 512 characters. */
      readonly remoteMessage: string | null;
      readonly ownerFlagged: true;
      readonly ownerFlagUntil: string | null;
    }
  | {
      readonly verdict: 'opened';
      readonly attempted: true;
      readonly refused: false;
      readonly tabId: string;
      readonly limitMicroCcd: string;
      readonly ownerFlagged: true;
      readonly ownerFlagUntil: string | null;
    }
>;

export interface ProbeOptions {
  readonly agent: LapseAgent;
  readonly tabs: LapseTabs;
  readonly chain: Pick<LapseChain, 'lineStanding'>;
  readonly store: LapseStateStore;
  readonly now?: () => number;
  readonly log?: Logger;
}

/**
 * The most a probe proposes as its tab limit (1 CCD), whatever `TAB_LIMIT_MICROCCD` says. The probe
 * expects a refusal; if a tab opens anyway (a cure lands between its standing read and the seller's,
 * or a seller does not read the bureau), it holds this much of the line's per-seller room, not all of it.
 */
export const PROBE_MAX_TAB_LIMIT_MICROCCD = 1_000_000n;

const CODE = /^[a-z][a-z0-9_]{0,63}$/;
const MAX_MESSAGE = 512;

function refusalOf(e: unknown): { bySeller: boolean; code: string; remoteStatus: number | null; remoteCode: string | null; remoteMessage: string | null } {
  const o = (e ?? {}) as { code?: unknown; status?: unknown; remote?: { status?: unknown; code?: unknown; message?: unknown } };
  const code = typeof o.code === 'string' && CODE.test(o.code) ? o.code : 'error';
  // A HandshakeError's `remote` is the seller's responder answering; a ClientError's `status` can be
  // the facilitator's, and a refusal the buyer client raised itself has neither.
  const bySeller = typeof o.remote === 'object' && o.remote !== null && typeof o.remote.status === 'number';
  const remoteStatus = typeof o.remote?.status === 'number' ? o.remote.status : typeof o.status === 'number' ? o.status : null;
  const remoteCode = typeof o.remote?.code === 'string' && CODE.test(o.remote.code) ? o.remote.code : null;
  const remoteMessage = bySeller && typeof o.remote?.message === 'string' ? o.remote.message.slice(0, MAX_MESSAGE) : null;
  return { bySeller, code, remoteStatus, remoteCode, remoteMessage };
}

/** Whether a seller reading `s` at `nowMs` refuses the line (`lineSpendDecision`'s OwnerDefaulted), and until when. */
export function ownerFlag(s: LineStanding, nowMs: number): { flagged: boolean; until: string | null } {
  const now = BigInt(nowMs);
  const flagged = [s.own, s.linked].filter((x): x is Standing => x !== null && isFlagged(x, now));
  if (flagged.length === 0) return { flagged: false, until: null };
  const until = flagged.reduce((a, b) => (b.flagUntil > a ? b.flagUntil : a), 0n);
  return { flagged: true, until: new Date(Number(until)).toISOString() };
}

/** Tries to open a tab while the owner is flagged and reports how it ended. */
export async function probeLapse(o: ProbeOptions): Promise<ProbeReport> {
  const log = stagedLogger(o.log ?? silentLogger, o.agent);
  const state = await o.store.load();
  if (state.probeTabId !== null) {
    log('warn', 'an earlier probe opened a tab; not probing again until it is closed and the state cleared', { tabId: state.probeTabId });
    return staged(o.agent, { verdict: 'probe_tab_held' as const, attempted: false as const, ownerFlagged: null, ownerFlagUntil: null, tabId: state.probeTabId });
  }
  const flag = ownerFlag(await o.chain.lineStanding(), (o.now ?? Date.now)());
  if (!flag.flagged) {
    log('info', 'the line owner is not flagged: a seller would open the tab, so the probe sends nothing');
    return staged(o.agent, { verdict: 'owner_not_flagged' as const, attempted: false as const, ownerFlagged: false, ownerFlagUntil: null, tabId: null });
  }
  try {
    const tab = await o.tabs.openTab();
    const opened = { tabId: tab.tabId.toString(), limitMicroCcd: tab.view.limit.toString() };
    await o.store.save({ ...(await o.store.load()), probeTabId: opened.tabId });
    log('warn', 'the seller opened a tab although the owner is flagged; it does not read the bureau, or the flag ended', opened);
    return staged(o.agent, { verdict: 'opened' as const, attempted: true as const, refused: false as const, ...opened, ownerFlagged: true as const, ownerFlagUntil: flag.until });
  } catch (e) {
    const r = refusalOf(e);
    const verdict = !r.bySeller ? 'stopped_before_seller' : r.remoteStatus === 403 && r.remoteCode === 'owner_defaulted' ? 'owner_defaulted' : 'seller_refused_other';
    if (verdict === 'owner_defaulted') log('info', 'the seller refused the tab: 403 owner_defaulted', r);
    else if (r.bySeller) log('warn', 'the seller refused the tab, but not as owner_defaulted', r);
    else log('warn', 'the tab did not open, but the seller did not refuse it: no evidence either way', r);
    return staged(o.agent, { verdict, attempted: true as const, refused: true as const, ...r, ownerFlagged: true as const, ownerFlagUntil: flag.until });
  }
}
