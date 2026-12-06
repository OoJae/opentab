import { EnvError, parseAgentCard } from '@opentab/agent-kit';
import { ClientError } from '@opentab/client';
import { contractAddress } from '@opentab/codec';
import { describe, expect, it } from 'vitest';
import {
  clientTabs,
  COMPRESSED_DRILL,
  createLapseApp,
  drillSettingsProblems,
  INITIAL_STATE,
  KEYD_TIMEOUT_MS,
  LapseStatusSchema,
  lapseCard,
  loadDrillConfig,
  loadServeConfig,
  MemoryStateStore,
  PROBE_MAX_TAB_LIMIT_MICROCCD,
  STAGED_NOTICE,
  TEAM_SELLER_TOKENS,
} from '../src/index.js';
import { AGENT_TOKEN, FakeTab, memoryLogger } from './fixtures.js';

const BASE = 'https://lapse.opentab.example';
const BUREAU = contractAddress(13064n, 0n);

describe('lapseCard', () => {
  it.each(['Lapse-1', 'Lapse-2'] as const)('labels %s STAGED in its name and description', (agent) => {
    const r = parseAgentCard(lapseCard({ agent, publicBaseUrl: BASE, bureau: BUREAU }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.card.name).toBe(`${agent} (STAGED)`);
    expect(r.card.description).toMatch(/^STAGED demo agent run by the OpenTab team, not a real customer\./);
    expect(r.card.supportedInterfaces[0]?.url).toBe(`${BASE}/a2a/v1`);
    expect(r.card.skills.map((s) => s.id)).toEqual(['lapse-status']);
  });
});

describe('createLapseApp', () => {
  const past = [{ drillId: null, tabId: '31', calls: 6, cureTx: 'ab'.repeat(32), tabStatus: 'Active' as const, retiredAt: '2026-11-27T10:00:00.000Z' }];
  const store = new MemoryStateStore({ ...INITIAL_STATE, drillId: '2026-11-27', tabId: '9', calls: 120, tripped: true, past });
  const { log } = memoryLogger();
  const app = createLapseApp({ agent: 'Lapse-1', card: lapseCard({ agent: 'Lapse-1', publicBaseUrl: BASE, bureau: BUREAU }), publicBaseUrl: BASE, store, switchAfterCalls: 120, log });

  it('GET /v1/status is labelled STAGED and shows the drill, the probe tab and the earlier drills', async () => {
    const res = await app.request('/v1/status');
    const body = await res.json();
    expect(body).toEqual({
      staged: true,
      label: STAGED_NOTICE,
      agent: 'Lapse-1',
      drillId: '2026-11-27',
      tabId: '9',
      calls: 120,
      switchAfterCalls: 120,
      switchTripped: true,
      cureTx: null,
      probeTabId: null,
      pastDrills: past,
      settlesInRun: false,
    });
    // The drill preflight reads this document, the earlier drills included.
    expect(LapseStatusSchema.parse(body).pastDrills).toEqual(past);
  });

  it('the A2A status skill answers the same STAGED document', async () => {
    const res = await app.request('/a2a/v1', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'a2a-version': '1.0' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'SendMessage', params: { message: { messageId: 'm', role: 'ROLE_USER', parts: [{ text: 'status?' }] } } }),
    });
    const body = (await res.json()) as { result: { message: { parts: { data: Record<string, unknown> }[] } } };
    expect(body.result.message.parts[0]?.data).toMatchObject({ staged: true, label: STAGED_NOTICE, switchTripped: true });
  });
});

describe('clientTabs', () => {
  const offer = { network: 'ccd:4221332d34e1694168c2a0c0b3fd0f27', payTo: '3Wpy6RiSnkqdFnQxwNQKGa4gxwP7Yy5QsYnnChYzYN3ggHirsE', bureau: BUREAU, sellerToken: 12n, termsUrl: 'https://meter.opentab.example/.well-known/ccd-tab/terms', maxPricePerCall: 1_000_000n };

  function fakeClient(sellerToken = 12n) {
    const calls: { method: string; args: unknown[] }[] = [];
    const tab = new FakeTab();
    return {
      calls,
      tab,
      client: {
        discover: async (url: string, opts?: unknown) => {
          calls.push({ method: 'discover', args: opts === undefined ? [url] : [url, opts] });
          return { ...offer, sellerToken };
        },
        openTab: async (req: unknown) => {
          calls.push({ method: 'openTab', args: [req] });
          return { tab, handshake: {}, openTx: { txHash: 'a', blockHash: 'b' } };
        },
        attach: async (tabId: bigint, opts: unknown) => {
          calls.push({ method: 'attach', args: [tabId, opts] });
          return tab;
        },
      },
    };
  }

  it('opens the tab with the drill cycle and the offer payTo and price', async () => {
    const f = fakeClient();
    const tabs = clientTabs({ client: f.client as never, offerUrl: `https://meter.opentab.example/v1/agents/${AGENT_TOKEN}`, sellerToken: 12n, limit: 200_000_000n, cycleMs: 120_000n, maxLanes: 4 });
    expect(await tabs.openTab()).toBe(f.tab);
    expect(f.calls[1]).toEqual({
      method: 'openTab',
      args: [{ url: 'https://meter.opentab.example/v1/agents/41', sellerToken: 12n, payTo: offer.payTo, limit: 200_000_000n, cycleMs: 120_000n, maxLanes: 4, maxPricePerCall: 1_000_000n }],
    });
    await tabs.attach(9n);
    expect(f.calls.at(-1)).toEqual({ method: 'attach', args: [9n, { url: 'https://meter.opentab.example/v1/agents/41', maxPricePerCall: 1_000_000n }] });
  });

  it('refuses an offer from another seller', async () => {
    const f = fakeClient(13n);
    const tabs = clientTabs({ client: f.client as never, offerUrl: 'https://meter.opentab.example/v1/agents/41', sellerToken: 12n, limit: 1n, cycleMs: 120_000n, maxLanes: 1 });
    await expect(tabs.openTab()).rejects.toThrow(/names seller 13, not the configured 12/);
    expect(f.calls.map((c) => c.method)).toEqual(['discover']);
  });

  it('attaches the tab a failed openTab opened on chain instead of failing the drill (COR-15)', async () => {
    const f = fakeClient();
    f.client.openTab = async (req: unknown) => {
      f.calls.push({ method: 'openTab', args: [req] });
      throw new ClientError('submitted_unconfirmed', 'tab 77 with this agreement is open on chain: attach it', { details: { agreementHash: 'aa'.repeat(32), tabId: '77' } });
    };
    const tabs = clientTabs({ client: f.client as never, offerUrl: 'https://meter.opentab.example/v1/agents/41', sellerToken: 12n, limit: 1n, cycleMs: 120_000n, maxLanes: 1 });
    expect(await tabs.openTab()).toBe(f.tab);
    expect(f.calls.at(-1)).toEqual({ method: 'attach', args: [77n, { url: 'https://meter.opentab.example/v1/agents/41', maxPricePerCall: 1_000_000n }] });
    // An error that names no tab is the drill's.
    f.client.openTab = async () => {
      throw new ClientError('handshake_failed', 'refused');
    };
    await expect(tabs.openTab()).rejects.toMatchObject({ code: 'handshake_failed' });
  });

  it('asks for the offer by POST when the query says so (Notary)', async () => {
    const f = fakeClient();
    const tabs = clientTabs({ client: f.client as never, offerUrl: 'https://notary.opentab.example/v1/lint/bulk', offerMethod: 'POST', sellerToken: 12n, limit: 1n, cycleMs: 120_000n, maxLanes: 1 });
    await tabs.openTab();
    expect(f.calls[0]).toEqual({ method: 'discover', args: ['https://notary.opentab.example/v1/lint/bulk', { method: 'POST' }] });
  });
});

describe('configuration', () => {
  const serve = { PUBLIC_BASE_URL: BASE };
  const drill = {
    ...serve,
    METER_URL: 'https://meter.opentab.example',
    METER_SELLER_TOKEN: '1494',
    AGENT_TOKEN: '41',
    LINE_ID: '3',
    FACILITATOR_URL: 'https://facilitator.opentab.example',
    KEYD_SOCKET: '/run/opentab/keyd.sock',
    WALLET_KEY_FILE: '/secrets/w_lapse1.export',
    ANTHROPIC_API_KEY: 'sk-ant-test',
  };

  it('serve needs only the public URL', () => {
    expect(loadServeConfig(serve)).toMatchObject({ agent: 'Lapse-1', port: 8080, stateFile: '/data/lapse-state.json', runOnStart: false, onStart: 'off', badge: null });
    for (const v of ['run', 'cure', 'probe'] as const) {
      expect(loadServeConfig({ ...serve, RUN_ON_START: v })).toMatchObject({ runOnStart: v === 'run', onStart: v });
    }
    expect(() => loadServeConfig({ ...serve, RUN_ON_START: 'settle' })).toThrow();
  });

  it('the drill defaults to a 2 min cycle with the deployed grace and window, and a 120-call switch', () => {
    expect(loadDrillConfig(drill)).toMatchObject({
      switchAfterCalls: 120,
      drill: { cycleMs: 120_000n, graceMs: 12_000n, settleWindowMs: 600_000n },
      tabLimit: 200_000_000n,
      maxLanes: 4,
      agentToken: 41n,
      drillId: null,
      anthropicApiKey: 'sk-ant-test',
      sellerChecks: true,
    });
    expect(loadDrillConfig({ ...drill, DRILL_CYCLE_MS: '60000' }).drill).toEqual({ cycleMs: 60_000n, graceMs: 6_000n, settleWindowMs: 600_000n });
    expect(loadDrillConfig({ ...drill, DRILL_GRACE_MS: '60000', DRILL_SETTLE_WINDOW_MS: '60000' }).drill).toEqual(COMPRESSED_DRILL);
    expect(loadDrillConfig({ ...drill, HANDSHAKE_SELLER_CHECKS: 'off' }).sellerChecks).toBe(false);
    expect(() => loadDrillConfig({ ...drill, HANDSHAKE_SELLER_CHECKS: 'yes' })).toThrow(EnvError);
    expect(loadDrillConfig(drill)).toMatchObject({ probeWaitMs: 0, probePollMs: 2_000 });
    expect(loadDrillConfig({ ...drill, PROBE_WAIT_MS: '900000', PROBE_POLL_MS: '1000' }, 'probe')).toMatchObject({ probeWaitMs: 900_000, probePollMs: 1_000 });
    expect(() => loadDrillConfig({ ...drill, PROBE_WAIT_MS: '7200000' }, 'probe')).toThrow(/PROBE_WAIT_MS/);
  });

  it("targets only the team's sellers: another seller would get a staged default on its books", () => {
    expect(TEAM_SELLER_TOKENS).toEqual([1494n, 1495n]);
    expect(loadDrillConfig({ ...drill, METER_SELLER_TOKEN: '1495' }, 'probe').meterSellerToken).toBe(1495n);
    for (const command of ['run', 'cure', 'probe'] as const) {
      expect(() => loadDrillConfig({ ...drill, METER_SELLER_TOKEN: '1253' }, command), command).toThrow(/METER_SELLER_TOKEN/);
    }
    expect(drillSettingsProblems({ ...drill, METER_SELLER_TOKEN: '12' }, 'run')).toEqual(['METER_SELLER_TOKEN']);
    // Where the team's sellers are registered under other tokens (a fresh deployment), they are named.
    expect(loadDrillConfig({ ...drill, METER_SELLER_TOKEN: '2001', DRILL_SELLER_TOKENS: '2001,2002' }).meterSellerToken).toBe(2001n);
    expect(() => loadDrillConfig({ ...drill, DRILL_SELLER_TOKENS: '2001,2002' })).toThrow(/METER_SELLER_TOKEN/);
    expect(() => loadDrillConfig({ ...drill, DRILL_SELLER_TOKENS: '1494;1495' })).toThrow(/DRILL_SELLER_TOKENS/);
  });

  it('waits at least 60 s for keyd, above its worst case of about 45 s', () => {
    expect(KEYD_TIMEOUT_MS).toBeGreaterThanOrEqual(60_000);
    expect(loadDrillConfig(drill).keydTimeoutMs).toBe(KEYD_TIMEOUT_MS);
    expect(loadDrillConfig({ ...drill, KEYD_TIMEOUT_MS: '90000' }).keydTimeoutMs).toBe(90_000);
    expect(() => loadDrillConfig({ ...drill, KEYD_TIMEOUT_MS: '10000' })).toThrow(/KEYD_TIMEOUT_MS/);
  });

  it('a POST query is for probe only: run buys by GET', () => {
    const notary = { ...drill, METER_QUERIES: '[{"id":"lint-bulk","method":"POST","path":"/v1/lint/bulk","description":"Notary detailed lint"}]' };
    expect(loadDrillConfig(notary, 'probe').meterQueries[0]).toMatchObject({ method: 'POST' });
    expect(() => loadDrillConfig(notary, 'run')).toThrow(/METER_QUERIES/);
  });

  it('refuses drill timings the bureau would refuse, without echoing values', () => {
    expect(() => loadDrillConfig({ ...drill, DRILL_CYCLE_MS: '30000' })).toThrow(EnvError);
    expect(() => loadDrillConfig({ ...drill, DRILL_SETTLE_WINDOW_MS: '1000' })).toThrow(/settleWindowMs/);
    const err = (() => {
      try {
        loadDrillConfig({ ...drill, ANTHROPIC_API_KEY: undefined });
      } catch (e) {
        return e;
      }
      throw new Error('expected an EnvError');
    })();
    expect((err as EnvError).variables).toEqual(['ANTHROPIC_API_KEY']);
    expect(() => loadDrillConfig({ ...drill, WALLET_KEY_FILE: '' })).toThrow(/WALLET_KEY_FILE/);
    try {
      loadDrillConfig({ ...drill, AGENT_TOKEN: 'secret-looking-value' });
    } catch (e) {
      expect((e as Error).message).not.toContain('secret-looking-value');
    }
    expect(loadDrillConfig({ ...drill, ANTHROPIC_API_KEY: undefined, LLM_PLANNER: 'off' }).anthropicApiKey).toBeNull();
    expect(() => loadDrillConfig({ ...drill, METER_QUERIES: '[]' })).toThrow(/METER_QUERIES/);
  });

  it('only run needs the model: cure and probe start without ANTHROPIC_API_KEY (lapse-3 need not hold one)', () => {
    const noKey = { ...drill, ANTHROPIC_API_KEY: undefined };
    expect(() => loadDrillConfig(noKey, 'run')).toThrow(/ANTHROPIC_API_KEY/);
    for (const command of ['cure', 'probe'] as const) {
      expect(loadDrillConfig(noKey, command).anthropicApiKey).toBeNull();
      // A key that is set is not handed to a command that plans nothing.
      expect(loadDrillConfig(drill, command).anthropicApiKey).toBeNull();
    }
  });

  it('a probe proposes at most 1 CCD, whatever TAB_LIMIT_MICROCCD says; the other commands keep it', () => {
    expect(PROBE_MAX_TAB_LIMIT_MICROCCD).toBe(1_000_000n);
    expect(loadDrillConfig(drill, 'probe').tabLimit).toBe(1_000_000n);
    expect(loadDrillConfig({ ...drill, TAB_LIMIT_MICROCCD: '250000' }, 'probe').tabLimit).toBe(250_000n);
    expect(loadDrillConfig(drill, 'run').tabLimit).toBe(200_000_000n);
    expect(loadDrillConfig({ ...drill, TAB_LIMIT_MICROCCD: '10000000' }, 'cure').tabLimit).toBe(10_000_000n);
  });

  it('reads DRILL_ID, and refuses one that cannot go in a log line', () => {
    expect(loadDrillConfig({ ...drill, DRILL_ID: '2026-11-27.a' }).drillId).toBe('2026-11-27.a');
    for (const bad of ['drill one', '-x', 'x'.repeat(65), 'a/b']) {
      expect(() => loadDrillConfig({ ...drill, DRILL_ID: bad })).toThrow(/DRILL_ID/);
    }
  });

  it('names the variables a drill command still lacks, never their values', () => {
    expect(drillSettingsProblems(drill, 'run')).toEqual([]);
    // lapse-3 before its line: LINE_ID still the placeholder; no ANTHROPIC_API_KEY, which probe does not need.
    const lapse3 = { ...drill, LAPSE_AGENT: 'Lapse-3', LINE_ID: '<set after the owner opens the line>', ANTHROPIC_API_KEY: undefined };
    expect(drillSettingsProblems(lapse3, 'probe')).toEqual(['LINE_ID']);
    expect(drillSettingsProblems({ ...lapse3, LINE_ID: '5' }, 'probe')).toEqual([]);
    expect(drillSettingsProblems({ ...lapse3, LINE_ID: '5' }, 'run')).toEqual(['ANTHROPIC_API_KEY']);
    expect(drillSettingsProblems({ ...drill, AGENT_TOKEN: undefined, WALLET_KEY_FILE: 'sk-secret-path' }, 'probe')).toEqual(['AGENT_TOKEN']);
  });

  it('a switch of one call is refused: one voucher acknowledges nothing, so no default could be proven', () => {
    expect(() => loadDrillConfig({ ...drill, SWITCH_AFTER_CALLS: '1' })).toThrow(/SWITCH_AFTER_CALLS/);
    expect(loadDrillConfig({ ...drill, SWITCH_AFTER_CALLS: '2' }).switchAfterCalls).toBe(2);
  });
});
