/**
 * Token accounting for one Claude call. With server-side fallbacks the top-level `usage` covers only
 * the attempt that produced the returned message; `usage.iterations` lists every attempt, so the
 * totals here sum its `message` and `fallback_message` entries when present.
 */
import type { BetaMessage } from '@anthropic-ai/sdk/resources/beta/messages/messages';

/** What one call cost, reported to `onUsage` and returned in every envelope that got a response. */
export interface ClaudeUsage {
  /** The caller's route label, e.g. `meter.ask`. */
  readonly route: string;
  /** The model the request named. */
  readonly requestedModel: string;
  /** The model that produced the returned message (a fallback model when one served it). */
  readonly model: string;
  /** True when a server-side fallback model served the response. */
  readonly fallback: boolean;
  readonly stopReason: string | null;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadInputTokens: number;
  readonly cacheCreationInputTokens: number;
  /** HTTP attempts made, retries included. */
  readonly attempts: number;
  readonly durationMs: number;
}

interface TokenCounts {
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
}

function nonNeg(n: number | null | undefined): number {
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : 0;
}

/** Token totals across every attempt of `message`. */
export function tokenTotals(message: BetaMessage): TokenCounts & { fallback: boolean } {
  const u = message.usage;
  const entries = (u.iterations ?? []).filter((e) => e.type === 'message' || e.type === 'fallback_message');
  const fallback = entries.some((e) => e.type === 'fallback_message');
  if (entries.length === 0) {
    return {
      inputTokens: nonNeg(u.input_tokens),
      outputTokens: nonNeg(u.output_tokens),
      cacheReadInputTokens: nonNeg(u.cache_read_input_tokens),
      cacheCreationInputTokens: nonNeg(u.cache_creation_input_tokens),
      fallback,
    };
  }
  const t: TokenCounts = { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 };
  for (const e of entries) {
    t.inputTokens += nonNeg(e.input_tokens);
    t.outputTokens += nonNeg(e.output_tokens);
    t.cacheReadInputTokens += nonNeg(e.cache_read_input_tokens);
    t.cacheCreationInputTokens += nonNeg(e.cache_creation_input_tokens);
  }
  return { ...t, fallback };
}

/** Builds the usage record of a call that returned `message`. */
export function usageOf(
  message: BetaMessage,
  call: { readonly route: string; readonly requestedModel: string; readonly attempts: number; readonly durationMs: number },
): ClaudeUsage {
  const t = tokenTotals(message);
  return {
    route: call.route,
    requestedModel: call.requestedModel,
    model: typeof message.model === 'string' ? message.model : call.requestedModel,
    fallback: t.fallback,
    stopReason: message.stop_reason,
    inputTokens: t.inputTokens,
    outputTokens: t.outputTokens,
    cacheReadInputTokens: t.cacheReadInputTokens,
    cacheCreationInputTokens: t.cacheCreationInputTokens,
    attempts: call.attempts,
    durationMs: call.durationMs,
  };
}
