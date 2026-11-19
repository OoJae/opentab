/**
 * Lapse's HTTP app: agent-kit's base app (card, A2A, healthz) with one deterministic skill,
 * `lapse-status`, and `GET /v1/status`. No model sits behind any route.
 */
import { type AgentApp, createAgentApp, type Logger } from '@opentab/agent-kit';
import { STATUS_SKILL_ID } from './card.js';
import { type LapseAgent, staged } from './staged.js';
import type { LapseStateStore } from './state.js';

export interface LapseAppOptions {
  readonly agent: LapseAgent;
  readonly card: Uint8Array;
  /** Earlier cards (or the other Lapse agent's), served at their own hash paths. */
  readonly previousCards?: readonly Uint8Array[];
  readonly publicBaseUrl: string;
  readonly store: LapseStateStore;
  readonly switchAfterCalls?: number;
  readonly log?: Logger;
}

/** The STAGED status document. */
export async function lapseStatus(agent: LapseAgent, store: LapseStateStore, switchAfterCalls: number | null) {
  const s = await store.load();
  return staged(agent, { tabId: s.tabId, calls: s.calls, switchAfterCalls, switchTripped: s.tripped, cureTx: s.cureTx, settlesInRun: false });
}

export function createLapseApp(o: LapseAppOptions): AgentApp {
  const limit = o.switchAfterCalls ?? null;
  const app = createAgentApp({
    name: o.agent.toLowerCase(),
    card: o.card,
    ...(o.previousCards === undefined ? {} : { previousCards: o.previousCards }),
    publicBaseUrl: o.publicBaseUrl,
    skills: [{ id: STATUS_SKILL_ID, accepts: ['text', 'data'], handle: async () => ({ parts: [{ data: await lapseStatus(o.agent, o.store, limit) }] }) }],
    ...(o.log === undefined ? {} : { log: o.log }),
  });
  app.get('/v1/status', async (c) => c.json(await lapseStatus(o.agent, o.store, limit)));
  return app;
}
