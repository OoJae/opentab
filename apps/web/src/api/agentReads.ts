/**
 * The web server's reads about OpenTab's agents (`GET /agents.json`, server/agents.ts), fetched
 * from this site's own origin. The first request after the server starts waits for its first
 * refresh (at most about 45 s), hence the long timeout.
 */
import { AGENT_READS_PATH, type AgentReads, agentReadsSchema, MAX_AGENT_READS_CHARS } from '../lib/agentReads.js';
import { type FetchFn, requestJson } from '../lib/http.js';

/** Longer than the server's refresh deadline (45 s). */
export const AGENT_READS_TIMEOUT_MS = 60_000;

export function httpAgentReads(fetchFn: FetchFn = (i, init) => fetch(i, init)): () => Promise<AgentReads> {
  return () => requestJson(fetchFn, AGENT_READS_PATH, agentReadsSchema, { timeoutMs: AGENT_READS_TIMEOUT_MS, maxChars: MAX_AGENT_READS_CHARS });
}
