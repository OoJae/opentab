/**
 * Lapse's HTTP app: agent-kit's base app (card, A2A, healthz) with one deterministic skill,
 * `lapse-status`, and `GET /v1/status`. No model sits behind any route.
 */
import { type AgentApp, createAgentApp, type Logger } from '@opentab/agent-kit';
import { z } from 'zod';
import { STATUS_SKILL_ID } from './card.js';
import { type LapseAgent, staged } from './staged.js';
import { type LapseStateStore, PastDrillSchema } from './state.js';

/**
 * The status document as a reader (the drill preflight) takes it, leniently: a page served before
 * drill ids has no `drillId` or `pastDrills`, and fields this reader does not use are kept, not refused.
 */
export const LapseStatusSchema = z
  .object({
    agent: z.string(),
    drillId: z.string().nullable().optional(),
    tabId: z.string().regex(/^(0|[1-9][0-9]{0,19})$/).nullable(),
    calls: z.number().int().min(0),
    switchTripped: z.boolean(),
    cureTx: z.string().regex(/^[0-9a-f]{64}$/).nullable(),
    /** The earlier drills: a `DRILL_ID` one of them used does not start a new drill. */
    pastDrills: z.array(PastDrillSchema).optional(),
  })
  .loose();
export type LapseStatus = z.infer<typeof LapseStatusSchema>;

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

/**
 * The STAGED status document: the state file's drill (what the drill preflight reads), the tab a
 * probe opened, if any, and the earlier drills. Every value in it is public on chain.
 */
export async function lapseStatus(agent: LapseAgent, store: LapseStateStore, switchAfterCalls: number | null) {
  const s = await store.load();
  return staged(agent, {
    drillId: s.drillId,
    tabId: s.tabId,
    calls: s.calls,
    switchAfterCalls,
    switchTripped: s.tripped,
    cureTx: s.cureTx,
    probeTabId: s.probeTabId,
    pastDrills: s.past,
    settlesInRun: false,
  });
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
