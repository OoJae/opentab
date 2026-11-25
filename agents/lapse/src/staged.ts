/**
 * Lapse is STAGED: a team-owned defaulter for the demo's "skip a tab" beat. Every log line and
 * every output it produces carries the label, so nothing it does can be mistaken for a real
 * third party's behaviour.
 */
import type { Logger } from '@opentab/agent-kit';

export const STAGED = 'STAGED';
/** The sentence every Lapse output starts with. */
export const STAGED_NOTICE = 'STAGED: a team-owned demo defaulter run by the OpenTab team, not a real customer.';

export type LapseAgent = 'Lapse-1' | 'Lapse-2' | 'Lapse-3';

/** Wraps `log` so every line carries `staged: true`, the label and the agent name. */
export function stagedLogger(log: Logger, agent: LapseAgent): Logger {
  return (level, msg, fields = {}) => log(level, `[${STAGED}] ${msg}`, { ...fields, staged: true, label: STAGED, agent });
}

/** An output object with the STAGED label first. */
export type Staged<T> = { readonly staged: true; readonly label: typeof STAGED_NOTICE; readonly agent: LapseAgent } & T;

export function staged<T extends object>(agent: LapseAgent, value: T): Staged<T> {
  return { staged: true, label: STAGED_NOTICE, agent, ...value };
}
