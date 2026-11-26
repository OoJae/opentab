/**
 * `probeLapse`: the STAGED check that a default follows its owner. At T0, standing is keyed to the
 * owner account: Lapse-3 is the defaulted Lapse-1's owner's (O3) second agent with a line of its
 * own, so its handshake with any seller that reads the bureau is refused (403 `owner_defaulted`);
 * the probe records that refusal. Lapse-2 sits under the same person's other account (O3p), a
 * separate T0 standing key, so only the unique tier (T1, one standing per identity document) would
 * refuse it; with T1 the owner's `openLine` is refused first, in the owner's own wallet flow.
 */
import { type Logger, silentLogger } from '@opentab/agent-kit';
import type { LapseTabs } from './ports.js';
import { type LapseAgent, type Staged, staged, stagedLogger } from './staged.js';

export type ProbeReport = Staged<
  | {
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
    }
  | { readonly refused: false; readonly tabId: string; readonly limitMicroCcd: string }
>;

const CODE = /^[a-z][a-z0-9_]{0,63}$/;

function refusalOf(e: unknown): { bySeller: boolean; code: string; remoteStatus: number | null; remoteCode: string | null } {
  const o = (e ?? {}) as { code?: unknown; status?: unknown; remote?: { status?: unknown; code?: unknown } };
  const code = typeof o.code === 'string' && CODE.test(o.code) ? o.code : 'error';
  // A HandshakeError's `remote` is the seller's responder answering; a ClientError's `status` can be
  // the facilitator's, and a refusal the buyer client raised itself has neither.
  const bySeller = typeof o.remote === 'object' && o.remote !== null && typeof o.remote.status === 'number';
  const remoteStatus = typeof o.remote?.status === 'number' ? o.remote.status : typeof o.status === 'number' ? o.status : null;
  const remoteCode = typeof o.remote?.code === 'string' && CODE.test(o.remote.code) ? o.remote.code : null;
  return { bySeller, code, remoteStatus, remoteCode };
}

/** Tries to open a tab and reports whether it was refused, and whether by the seller. */
export async function probeLapse(o: { readonly agent: LapseAgent; readonly tabs: LapseTabs; readonly log?: Logger }): Promise<ProbeReport> {
  const log = stagedLogger(o.log ?? silentLogger, o.agent);
  try {
    const tab = await o.tabs.openTab();
    const opened = { tabId: tab.tabId.toString(), limitMicroCcd: tab.view.limit.toString() };
    log('warn', 'the seller opened a tab; it does not read the bureau or the owner is not flagged', opened);
    return staged(o.agent, { refused: false, ...opened });
  } catch (e) {
    const r = refusalOf(e);
    if (r.bySeller) log('info', 'the seller refused the tab', r);
    else log('warn', 'the tab did not open, but the seller did not refuse it: no evidence either way', r);
    return staged(o.agent, { refused: true, ...r });
  }
}
