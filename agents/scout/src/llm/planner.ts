/**
 * The planner: the Anthropic SDK tool runner (`client.beta.messages.toolRunner`) over Scout's six
 * strict tools, at effort medium with adaptive thinking, server-side refusal fallbacks, a cached
 * system prompt and tool list, and automatic caching of the history. Each turn's `stop_reason` is checked before its tool calls run: a
 * refusal or a cut-off turn ends the loop without running them. The full history is resent each
 * turn (`thread: false`); top-level `cache_control` caches up to its last block, so each turn reads
 * the previous turn's history from cache.
 */
import type Anthropic from '@anthropic-ai/sdk';
import type { BetaRunnableTool } from '@anthropic-ai/sdk/lib/tools/BetaRunnableTool';
import { DEFAULT_MODEL, type Logger, requestDefaults, systemBlocks, withRoute } from '@opentab/agent-kit';
import { PLANNER_SYSTEM } from './prompts.js';

/** The slice of the Anthropic client the planner uses. */
export type PlannerClient = { readonly beta: { readonly messages: Pick<Anthropic['beta']['messages'], 'toolRunner'> } };

export type PlannerStatus = 'completed' | 'refused' | 'max_tokens' | 'turn_limit' | 'api_error' | 'aborted';

export interface PlannerOutcome {
  readonly status: PlannerStatus;
  /** API requests made. */
  readonly turns: number;
  readonly detail: string;
  readonly usage: { readonly inputTokens: number; readonly outputTokens: number; readonly cacheReadInputTokens: number; readonly cacheCreationInputTokens: number };
}

export interface PlannerOptions {
  readonly client: PlannerClient;
  readonly maxTurns: number;
  readonly model?: string;
  /** Output cap per turn (thinking included). Default 16000. */
  readonly maxTokens?: number;
  readonly log: Logger;
}

function describeError(e: unknown): string {
  const status = (e as { status?: unknown } | null)?.status;
  const name = e instanceof Error ? e.name : 'Error';
  return typeof status === 'number' ? `${name} (HTTP ${status})` : name;
}

/** Runs the planner loop over `tools` with `brief` as the user turn. Never throws. */
export async function runPlanner(opts: PlannerOptions, tools: BetaRunnableTool[], brief: string, signal?: AbortSignal): Promise<PlannerOutcome> {
  const usage = { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 };
  // Mutated inside the runner callback, so kept in an object (no stale narrowing).
  const run: { turns: number; status: PlannerStatus | null; detail: string; lastStop: string | null } = { turns: 0, status: null, detail: '', lastStop: null };
  try {
    await withRoute('scout.plan', async () => {
      const runner = opts.client.beta.messages.toolRunner(
        {
          ...requestDefaults('medium', opts.model ?? DEFAULT_MODEL),
          max_tokens: opts.maxTokens ?? 16_000,
          max_iterations: opts.maxTurns,
          thread: false,
          // Each turn resends the whole history; automatic caching reads the previous turn's prefix
          // from cache (the first full run without it sent 9M uncached input tokens over 51 turns).
          cache_control: { type: 'ephemeral' },
          system: systemBlocks(PLANNER_SYSTEM),
          tools,
          messages: [{ role: 'user', content: brief }],
        },
        signal === undefined ? undefined : { signal },
      );
      for await (const message of runner) {
        run.turns += 1;
        run.lastStop = message.stop_reason;
        usage.inputTokens += message.usage.input_tokens;
        usage.outputTokens += message.usage.output_tokens;
        usage.cacheReadInputTokens += message.usage.cache_read_input_tokens ?? 0;
        usage.cacheCreationInputTokens += message.usage.cache_creation_input_tokens ?? 0;
        opts.log('info', 'planner turn', { route: 'scout.plan', turn: run.turns, model: message.model, stopReason: message.stop_reason, inputTokens: message.usage.input_tokens, outputTokens: message.usage.output_tokens, cacheReadInputTokens: message.usage.cache_read_input_tokens ?? 0, cacheCreationInputTokens: message.usage.cache_creation_input_tokens ?? 0 });
        if (message.stop_reason === 'refusal') {
          run.status = 'refused';
          run.detail = `the model declined (${message.stop_details?.category ?? 'no category'})`;
          break;
        }
        if (message.stop_reason === 'max_tokens' || message.stop_reason === 'model_context_window_exceeded') {
          run.status = 'max_tokens';
          run.detail = `turn cut off (${message.stop_reason}); its tool calls were not run`;
          break;
        }
      }
    });
  } catch (e) {
    run.status = signal?.aborted === true ? 'aborted' : 'api_error';
    run.detail = describeError(e);
  }
  if (run.status === null) {
    run.status = run.lastStop === 'tool_use' ? 'turn_limit' : 'completed';
    run.detail = run.status === 'turn_limit' ? `stopped after ${run.turns} turns` : `finished after ${run.turns} turns`;
  }
  return { status: run.status, turns: run.turns, detail: run.detail, usage };
}
