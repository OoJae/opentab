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
  | { readonly refused: true; readonly code: string; readonly remoteStatus: number | null; readonly remoteCode: string | null }
  | { readonly refused: false; readonly tabId: string }
>;

const CODE = /^[a-z][a-z0-9_]{0,63}$/;

function refusalOf(e: unknown): { code: string; remoteStatus: number | null; remoteCode: string | null } {
  const o = (e ?? {}) as { code?: unknown; status?: unknown; remote?: { status?: unknown; code?: unknown } };
  const code = typeof o.code === 'string' && CODE.test(o.code) ? o.code : 'error';
  const remoteStatus = typeof o.remote?.status === 'number' ? o.remote.status : typeof o.status === 'number' ? o.status : null;
  const remoteCode = typeof o.remote?.code === 'string' && CODE.test(o.remote.code) ? o.remote.code : null;
  return { code, remoteStatus, remoteCode };
}

/** Tries to open a tab and reports whether the seller refused it. */
export async function probeLapse(o: { readonly agent: LapseAgent; readonly tabs: LapseTabs; readonly log?: Logger }): Promise<ProbeReport> {
  const log = stagedLogger(o.log ?? silentLogger, o.agent);
  try {
    const tab = await o.tabs.openTab();
    log('warn', 'the seller opened a tab; it does not read the bureau or the owner is not flagged', { tabId: tab.tabId.toString() });
    return staged(o.agent, { refused: false, tabId: tab.tabId.toString() });
  } catch (e) {
    const r = refusalOf(e);
    log('info', 'the seller refused the tab', r);
    return staged(o.agent, { refused: true, ...r });
  }
}
