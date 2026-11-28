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
 *
 * With `waitMs` (`PROBE_WAIT_MS`) the probe reads the standing again every `pollMs` until the owner
 * is flagged, then dials at once: armed before the default is reported, it is refused within
 * seconds of `DefaultReported`, and the report says when it saw the flag. With the handshake
 * exchanges the drill's client records (`exchanges`), the report carries the request it sent and
 * the seller's answer, with a curl of the same request.
 */
import { type Logger, silentLogger } from '@opentab/agent-kit';
import { isFlagged, type Standing } from '@opentab/codec';
import { curlOf, HANDSHAKE_REQUEST_HEADERS, type HandshakeExchange } from './exchange.js';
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

/** The last handshake exchange of a probe, as sent and answered (HTTP binding). */
export interface ProbeExchange {
  readonly url: string;
  /** When the answer arrived (ISO). */
  readonly at: string;
  readonly status: number;
  /** The signed hello envelope, as sent. */
  readonly requestBody: string;
  /** The seller's answer, cut to 4096 characters. */
  readonly responseBody: string;
  /** A curl that sends the same request again (a replay is refused as such; see exchange.ts). */
  readonly curl: string;
}

export type ProbeReport = Staged<
  | {
      readonly verdict: 'owner_not_flagged' | 'probe_tab_held';
      readonly attempted: false;
      readonly ownerFlagged: boolean | null;
      /** When the flag ends (ISO), null when not flagged or not read. */
      readonly ownerFlagUntil: string | null;
      /** The tab an earlier probe opened (`probe_tab_held`). */
      readonly tabId: string | null;
      /** How long the probe waited for the flag (`PROBE_WAIT_MS`), 0 when it did not wait. */
      readonly waitedMs: number;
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
      /** When the probe read the standing as flagged (ISO), just before it dialled. */
      readonly flagSeenAt: string;
      readonly waitedMs: number;
      /** The handshake exchange, when the client recorded one (null: it stopped before the seller). */
      readonly exchange: ProbeExchange | null;
    }
  | {
      readonly verdict: 'opened';
      readonly attempted: true;
      readonly refused: false;
      readonly tabId: string;
      readonly limitMicroCcd: string;
      readonly ownerFlagged: true;
      readonly ownerFlagUntil: string | null;
      readonly flagSeenAt: string;
      readonly waitedMs: number;
      readonly exchange: ProbeExchange | null;
    }
>;

export interface ProbeOptions {
  readonly agent: LapseAgent;
  readonly tabs: LapseTabs;
  readonly chain: Pick<LapseChain, 'lineStanding'>;
  readonly store: LapseStateStore;
  readonly now?: () => number;
  readonly log?: Logger;
  /** The exchanges the drill's handshake transport records ({@link recordingTransport}). */
  readonly exchanges?: readonly HandshakeExchange[];
  /** Wait up to this long for the owner to be flagged (default 0: read once). */
  readonly waitMs?: number;
  /** Between standing reads while waiting (default 2 s). */
  readonly pollMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly signal?: AbortSignal;
}

/**
 * The most a probe proposes as its tab limit (1 CCD), whatever `TAB_LIMIT_MICROCCD` says. The probe
 * expects a refusal; if a tab opens anyway (a cure lands between its standing read and the seller's,
 * or a seller does not read the bureau), it holds this much of the line's per-seller room, not all of it.
 */
export const PROBE_MAX_TAB_LIMIT_MICROCCD = 1_000_000n;

const CODE = /^[a-z][a-z0-9_]{0,63}$/;
const MAX_MESSAGE = 512;
const MAX_RESPONSE = 4096;

function exchangeOf(e: HandshakeExchange | undefined): ProbeExchange | null {
  if (e === undefined) return null;
  return {
    url: e.url,
    at: new Date(e.at).toISOString(),
    status: e.status,
    requestBody: e.requestBody,
    responseBody: e.responseBody.slice(0, MAX_RESPONSE),
    curl: curlOf({ url: e.url, headers: HANDSHAKE_REQUEST_HEADERS, body: e.requestBody }),
  };
}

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
  const now = o.now ?? Date.now;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const waitMs = o.waitMs ?? 0;
  const pollMs = o.pollMs ?? 2_000;
  const state = await o.store.load();
  if (state.probeTabId !== null) {
    log('warn', 'an earlier probe opened a tab; not probing again until it is closed and the state cleared', { tabId: state.probeTabId });
    return staged(o.agent, { verdict: 'probe_tab_held' as const, attempted: false as const, ownerFlagged: null, ownerFlagUntil: null, tabId: state.probeTabId, waitedMs: 0 });
  }
  const started = now();
  let flag = ownerFlag(await o.chain.lineStanding(), now());
  if (!flag.flagged && waitMs > 0) log('info', 'waiting for the line owner to be flagged', { waitMs, pollMs });
  while (!flag.flagged && waitMs > 0 && o.signal?.aborted !== true && now() - started + pollMs <= waitMs) {
    await sleep(pollMs);
    flag = ownerFlag(await o.chain.lineStanding(), now());
  }
  const seenAt = now();
  const waitedMs = waitMs > 0 ? seenAt - started : 0;
  if (!flag.flagged) {
    log('info', 'the line owner is not flagged: a seller would open the tab, so the probe sends nothing', { waitedMs });
    return staged(o.agent, { verdict: 'owner_not_flagged' as const, attempted: false as const, ownerFlagged: false, ownerFlagUntil: null, tabId: null, waitedMs });
  }
  const seen = { ownerFlagged: true as const, ownerFlagUntil: flag.until, flagSeenAt: new Date(seenAt).toISOString(), waitedMs };
  const before = o.exchanges?.length ?? 0;
  const lastExchange = (): ProbeExchange | null => exchangeOf(o.exchanges?.slice(before).at(-1));
  try {
    const tab = await o.tabs.openTab();
    const opened = { tabId: tab.tabId.toString(), limitMicroCcd: tab.view.limit.toString() };
    await o.store.save({ ...(await o.store.load()), probeTabId: opened.tabId });
    log('warn', 'the seller opened a tab although the owner is flagged; it does not read the bureau, or the flag ended', opened);
    return staged(o.agent, { verdict: 'opened' as const, attempted: true as const, refused: false as const, ...opened, ...seen, exchange: lastExchange() });
  } catch (e) {
    const r = refusalOf(e);
    const verdict = !r.bySeller ? 'stopped_before_seller' : r.remoteStatus === 403 && r.remoteCode === 'owner_defaulted' ? 'owner_defaulted' : 'seller_refused_other';
    const exchange = lastExchange();
    const at = exchange === null ? {} : { url: exchange.url, at: exchange.at };
    if (verdict === 'owner_defaulted') log('info', 'the seller refused the tab: 403 owner_defaulted', { ...r, ...at });
    else if (r.bySeller) log('warn', 'the seller refused the tab, but not as owner_defaulted', { ...r, ...at });
    else log('warn', 'the tab did not open, but the seller did not refuse it: no evidence either way', r);
    return staged(o.agent, { verdict, attempted: true as const, refused: true as const, ...r, ...seen, exchange });
  }
}
