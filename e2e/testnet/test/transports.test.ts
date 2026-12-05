/**
 * What the record says of tab B and of each default-path tab's transports: the agent front's card,
 * the labels that name the handshake binding and the calls over MCP (within the bundle's 256
 * characters), the companion's table, the dry run's note and the run label. Pure; no chain, no
 * service.
 */
import { ccdTabParams, jsonRpcInterface, parseAgentCard } from '@opentab/agent-kit';
import { sha256, toHex, utf8 } from '@opentab/codec';
import { describe, expect, it } from 'vitest';
import { autoTargetOf, FRONT_A2A_PATH, frontCard } from '../src/front.js';
import { MAX_LABEL, originTag, type RunOrigin, runLabel, runPrefix, txLabel, type TxMeasure } from '../src/evidence.js';
import { bindingText, callsText, type TabTransport, tabBPlan, transportsMarkdown, withTransports } from '../src/transports.js';

const hash = (s: string): string => toHex(sha256(utf8(s)));
const ORIGIN = 'http://127.0.0.1:41234';

describe("seller 1's agent front", () => {
  it('has a TEST ONLY card with its JSON-RPC interface at /a2a/v1 that states the A2A binding alone', () => {
    const parsed = parseAgentCard(frontCard({ sellerToken: 1311n, publicUrl: ORIGIN }));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.card.description).toMatch(/^TEST ONLY/);
    expect(jsonRpcInterface(parsed.card)?.url).toBe(`${ORIGIN}${FRONT_A2A_PATH}`);
    const params = ccdTabParams(parsed.card);
    expect(params?.handshakeBindings).toEqual(['a2a']);
    // No HTTP handshake URL: the front's origin answers the handshake over A2A alone.
    expect(params?.handshakeUrl).toBeUndefined();
    expect(params?.termsUrl).toBe(`${ORIGIN}/.well-known/ccd-tab/terms`);
  });

  it('makes auto dial A2A at its own origin, and HTTP for a card that states both bindings', () => {
    const card = JSON.parse(new TextDecoder().decode(frontCard({ sellerToken: 1311n, publicUrl: ORIGIN }))) as Record<string, unknown>;
    expect(autoTargetOf(card, ORIGIN)).toEqual({ binding: 'a2a', url: `${ORIGIN}/a2a/v1` });
    const both = JSON.parse(JSON.stringify(card).replace('"handshakeBindings":["a2a"]', '"handshakeBindings":["http","a2a"]')) as unknown;
    expect(autoTargetOf(both, ORIGIN)).toEqual({ binding: 'http', url: `${ORIGIN}/.well-known/ccd-tab/handshake` });
    expect(autoTargetOf(null, ORIGIN).binding).toBe('http');
  });
});

/** The default path's three tabs as a run records them. */
function rows(): TabTransport[] {
  const row = (name: string, tabId: bigint, binding: 'http' | 'a2a', calls: number, mcpCalls: number, settled: bigint): TabTransport => ({
    name,
    tabId,
    dialled: binding === 'a2a' ? "seller 1's agent (TEST ONLY front)" : "seller 1's tab-gate",
    binding,
    handshakeUrl: binding === 'a2a' ? `${ORIGIN}/a2a/v1` : 'http://127.0.0.1:41235/.well-known/ccd-tab/handshake',
    openTx: hash(`open ${name}`),
    settlement: hash(`settle ${name}`),
    settledMicroCcd: settled,
    calls,
    mcpCalls,
  });
  return [row('A', 117n, 'http', 400, 0, 400_000n), row('D', 118n, 'http', 8, 0, 8_000n), row('B', 119n, 'a2a', 8, 4, 8_000n)];
}

/** The run's measured transactions of those tabs, with realistic (long) energy and fees. */
function txs(): TxMeasure[] {
  const m = (kind: TxMeasure['kind'], what: string, h: string, energy: bigint, fee: bigint): TxMeasure => ({ hash: h, kind, what, energy, feeMicroCcd: fee, feePayer: 'SPONSOR' });
  return [
    m('openTab', 'openTab 117 (tab A, seller 1, 16 lanes), sponsored, sent by CI_WALLET', hash('open A'), 66_210n, 148_825_188n),
    m('settleTab', 'settleTab 117 cycle 0: 0.400000 CCD to seller 1 wallet, OnTime, acked', hash('settle A'), 41_990n, 130_964_653n),
    m('openTab', 'openTab 118 (tab D, seller 1, 1-minute cycle): the default leg', hash('open D'), 64_720n, 147_726_418n),
    m('openTab', "openTab 119 (tab B, seller 1's agent), sponsored, sent by CI_WALLET", hash('open B'), 66_210n, 148_825_188n),
    m('settleTab', 'settleTab 119 cycle 0: 0.008000 CCD to seller 1 wallet, OnTime, acked', hash('settle B'), 41_990n, 130_964_653n),
    m('closeTab', 'closeTab 119 by seller wallet: tab B settled', hash('close B'), 26_540n, 119_571_371n),
    m('settleTab', 'settleTab 118 cycle 11: 0.008000 CCD to seller 1 wallet, DefaultCured, acked', hash('settle D'), 32_460n, 123_936_952n),
    m('reportDefault', 'reportDefault tab 118 cycle 0: 0.004000 CCD proven', hash('report D'), 34_730n, 125_610_917n),
  ];
}

describe('the labels', () => {
  it('name each default-path tab’s handshake binding on its openTab and its calls by transport on its settlement', () => {
    const out = withTransports(txs(), rows());
    const what = new Map(out.map((t) => [t.hash, t.what]));
    expect(what.get(hash('open A'))).toBe('openTab 117 (tab A, seller 1, 16 lanes), sponsored, sent by CI_WALLET; handshake over HTTP');
    expect(what.get(hash('open B'))).toBe("openTab 119 (tab B, seller 1's agent), sponsored, sent by CI_WALLET; handshake over A2A");
    expect(what.get(hash('settle A'))).toBe('settleTab 117 cycle 0: 0.400000 CCD to seller 1 wallet, OnTime, acked; 400 calls, 0 over MCP');
    expect(what.get(hash('settle B'))).toBe('settleTab 119 cycle 0: 0.008000 CCD to seller 1 wallet, OnTime, acked; 8 calls, 4 over MCP');
    expect(what.get(hash('settle D'))).toContain('; 8 calls, 0 over MCP');
    // Other transactions are left as they were.
    expect(what.get(hash('close B'))).toBe('closeTab 119 by seller wallet: tab B settled');
    expect(what.get(hash('report D'))).toBe('reportDefault tab 118 cycle 0: 0.004000 CCD proven');
  });

  it('fit the bundle’s label limit whole, with five-digit energy, three-digit fees and three-digit tab ids', () => {
    for (const t of withTransports(txs(), rows())) {
      const label = txLabel(t);
      expect(label.length).toBeLessThanOrEqual(MAX_LABEL);
      expect(label.startsWith(t.what), label).toBe(true);
    }
  });

  it('says it plainly', () => {
    expect(bindingText('a2a')).toBe('handshake over A2A');
    expect(callsText(1, 0)).toBe('1 call, 0 over MCP');
    expect(callsText(8, 4)).toBe('8 calls, 4 over MCP');
  });
});

describe('the run label', () => {
  const m = { calls: 400, lanes: 16, burstMs: 123_400, walletNonceBefore: 3n, walletNonceAfter: 3n, sponsorPerPaidCallMicroCcd: 248_403, timeTo403Ms: 123_400, pastDueAfterGraceMs: 1_600 };

  const SHA = '7783a19cc5fdc24b7db914f963c40be7cc7a5927';
  const nightly: RunOrigin = { kind: 'github', runUrl: 'https://github.com/example/opentab/actions/runs/45823431404', runId: '45823431404', attempt: 1, commit: SHA, workflow: 'nightly-testnet', event: 'schedule' };
  const local: RunOrigin = { kind: 'local', commit: SHA, dirty: false };

  it('states what produced the run, tab B’s binding and MCP calls, and keeps every headline measurement within 256 characters', () => {
    const prefix = runPrefix({ legs: [], origin: nightly, p1: true, tabB: { binding: 'a2a', mcpCalls: 4 } });
    expect(prefix).toBe('CI golden path (GitHub run 45823431404; CI-flagged; handshake P1 checks on; tab B: A2A, 4 MCP calls)');
    const label = runLabel(prefix, m);
    expect(label.length).toBeLessThanOrEqual(MAX_LABEL);
    expect(label.endsWith('403 owner_defaulted 123.4 s after DefaultReported')).toBe(true);
    expect(runPrefix({ legs: [], origin: local, p1: false, tabB: null })).toBe('CI golden path (local run at 7783a19; CI-flagged)');
    expect(runPrefix({ legs: ['drp'], origin: local, p1: false, tabB: { binding: 'a2a', mcpCalls: 4 } })).toBe('CI golden path with optional legs drp (local run at 7783a19; CI-flagged; tab B: A2A, 4 MCP calls)');
  });

  it('never lets a local run read like a nightly in the label, and keeps the measurements for every origin (DOC-30)', () => {
    expect(originTag(nightly)).toBe('GitHub run 45823431404');
    expect(originTag({ ...nightly, attempt: 2 })).toBe('GitHub run 45823431404 attempt 2');
    expect(originTag(local)).toBe('local run at 7783a19');
    expect(originTag({ ...local, dirty: true })).toBe('local run at 7783a19 with edits');
    expect(originTag({ kind: 'local', commit: null, dirty: false })).toBe('local run');
    // The longest origins with the slowest measurements still keep the last figure whole (typical runs take seconds).
    for (const origin of [{ ...nightly, attempt: 2 }, { ...local, dirty: true }]) {
      const label = runLabel(runPrefix({ legs: [], origin, p1: true, tabB: { binding: 'a2a', mcpCalls: 4 } }), { ...m, burstMs: 12_300, timeTo403Ms: 12_300 });
      expect(label.length, label).toBeLessThanOrEqual(MAX_LABEL);
      expect(label.endsWith('403 owner_defaulted 12.3 s after DefaultReported'), label).toBe(true);
      expect(label.startsWith(`CI golden path (${originTag(origin)}; `)).toBe(true);
    }
    expect(runLabel(runPrefix({ legs: [], origin: local, p1: true, tabB: null }), m)).not.toContain('GitHub');
  });
});

describe('the companion and the dry run', () => {
  it('tabulates each tab: who was dialled, the binding and its URL, the calls by transport and what was settled', () => {
    const md = transportsMarkdown({ rows: rows(), front: { url: ORIGIN, a2aUrl: `${ORIGIN}/a2a/v1`, cardSha256: hash('card') }, relayMs: 12, tool: 'quote', legTabs: [] });
    expect(md).toContain('## Handshake bindings and MCP');
    expect(md).toContain("| B | 119 | seller 1's agent (TEST ONLY front) | A2A (`http://127.0.0.1:41234/a2a/v1`) | 4 | 4 | 0.008000 |");
    expect(md).toContain("| A | 117 | seller 1's tab-gate | HTTP (`http://127.0.0.1:41235/.well-known/ccd-tab/handshake`) | 400 | 0 | 0.400000 |");
    expect(md).toContain('`POST /mcp/tools/quote`');
    expect(md).toContain('(12 ms)');
    expect(md).not.toContain('optional legs');
    expect(md.endsWith('in each openTab label.\n')).toBe(true);
  });

  it('says which tabs of a run with optional legs the table leaves out', () => {
    const md = transportsMarkdown({ rows: rows(), front: { url: ORIGIN, a2aUrl: `${ORIGIN}/a2a/v1`, cardSha256: hash('card') }, relayMs: null, tool: 'quote', legTabs: [120n, 121n, 122n] });
    expect(md).toContain("The optional legs' tabs (120, 121, 122) are not in this table");
    expect(md).toContain('the legs make no MCP calls');
    expect(md).not.toContain(' ms)');
  });

  it('says that A2A and MCP will run, after checking the card and the tool price', () => {
    const note = tabBPlan();
    expect(note).toMatch(/^A2A and MCP will run: tab B opens with seller 1 over the handshake's A2A binding/);
    expect(note).toContain('handshakeBindings ["a2a"]');
    expect(note).toContain('4 calls over HTTP');
    expect(note).toContain('4 over MCP (tool quote, 0.001000 CCD a call');
  });
});
