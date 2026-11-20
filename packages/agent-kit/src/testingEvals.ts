/**
 * Helpers for the agents' LLM evals (`agents/<agent>/evals`): the live-mode switch, a usage meter
 * that prices each call by the model that served it, and precision/recall from counts. Test-only:
 * import from `@opentab/agent-kit/testing`.
 *
 * Costs are list prices for the Claude API (first party) in USD per million tokens. A call served by
 * a server-side fallback model, or by a model missing from the table, is counted as unpriced (its
 * tokens are still reported): a fallback bills at the fallback model's own rates, and `ClaudeUsage`
 * sums the declined attempt and the fallback without saying which tokens belong to which model.
 */
import type { BetaMessage } from '@anthropic-ai/sdk/resources/beta/messages/messages';
import { DEFAULT_MODEL } from './claude/defaults.js';
import { type ClaudeUsage, usageOf } from './claude/usage.js';

/** USD per million tokens. `cacheWrite` is the 5-minute ephemeral write. */
export interface TokenPrices {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
}

/** Claude API list prices (checked Nov 2026). Only the model the agents request is listed. */
export const LLM_PRICES_USD_PER_MTOK: Readonly<Record<string, TokenPrices>> = Object.freeze({
  [DEFAULT_MODEL]: Object.freeze({ input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 }),
});

/** True only when the owner set both `LIVE_LLM=1` and a non-empty `ANTHROPIC_API_KEY`. */
export function liveLlmEnabled(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  return env['LIVE_LLM'] === '1' && (env['ANTHROPIC_API_KEY'] ?? '').trim() !== '';
}

/** The usage fields a cost needs (a `ClaudeUsage` has them all). */
export type MeteredUsage = Pick<ClaudeUsage, 'route' | 'model' | 'fallback' | 'inputTokens' | 'outputTokens' | 'cacheReadInputTokens' | 'cacheCreationInputTokens'>;

/** The cost of one call in USD, or null when it cannot be priced (fallback or unknown model). */
export function usageCostUsd(u: MeteredUsage, prices: Readonly<Record<string, TokenPrices>> = LLM_PRICES_USD_PER_MTOK): number | null {
  const p = prices[u.model];
  if (u.fallback || p === undefined) return null;
  return (u.inputTokens * p.input + u.outputTokens * p.output + u.cacheReadInputTokens * p.cacheRead + u.cacheCreationInputTokens * p.cacheWrite) / 1_000_000;
}

export interface CostSummary {
  readonly calls: number;
  readonly unpricedCalls: number;
  readonly fallbackCalls: number;
  readonly tokens: { readonly input: number; readonly output: number; readonly cacheRead: number; readonly cacheWrite: number };
  /** Sum over priced calls only. */
  readonly usd: number;
  readonly byRoute: Readonly<Record<string, { readonly calls: number; readonly usd: number }>>;
}

/** Collects usage records. Pass `meter.onUsage` to `createClaude`; record tool-runner turns with `recordMessage`. */
export class UsageMeter {
  readonly records: MeteredUsage[] = [];
  readonly onUsage = (u: ClaudeUsage): void => {
    this.record(u);
  };

  record(u: MeteredUsage): void {
    this.records.push(u);
  }

  /** Records one raw API response (e.g. a tool-runner turn read from the HTTP layer). */
  recordMessage(route: string, message: BetaMessage): void {
    this.record(usageOf(message, { route, requestedModel: DEFAULT_MODEL, attempts: 1, durationMs: 0 }));
  }

  summary(prices: Readonly<Record<string, TokenPrices>> = LLM_PRICES_USD_PER_MTOK): CostSummary {
    const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    const byRoute: Record<string, { calls: number; usd: number }> = {};
    let usd = 0;
    let unpriced = 0;
    for (const r of this.records) {
      tokens.input += r.inputTokens;
      tokens.output += r.outputTokens;
      tokens.cacheRead += r.cacheReadInputTokens;
      tokens.cacheWrite += r.cacheCreationInputTokens;
      const c = usageCostUsd(r, prices);
      const route = (byRoute[r.route] ??= { calls: 0, usd: 0 });
      route.calls += 1;
      if (c === null) unpriced += 1;
      else {
        usd += c;
        route.usd += c;
      }
    }
    return { calls: this.records.length, unpricedCalls: unpriced, fallbackCalls: this.records.filter((r) => r.fallback).length, tokens, usd, byRoute };
  }
}

/** Precision, recall and F1 from counts; null where the denominator is 0. */
export interface Prf {
  readonly tp: number;
  readonly fp: number;
  readonly fn: number;
  readonly precision: number | null;
  readonly recall: number | null;
  readonly f1: number | null;
}

export function prf(tp: number, fp: number, fn: number): Prf {
  const precision = tp + fp === 0 ? null : tp / (tp + fp);
  const recall = tp + fn === 0 ? null : tp / (tp + fn);
  const f1 = precision === null || recall === null || precision + recall === 0 ? null : (2 * precision * recall) / (precision + recall);
  return { tp, fp, fn, precision, recall, f1 };
}

/** `0.917` → `"91.7%"`; null → `"n/a"`. */
export function pct(x: number | null): string {
  return x === null ? 'n/a' : `${(x * 100).toFixed(1)}%`;
}

/** A plain-text cost block for an eval report. */
export function formatCost(s: CostSummary): string {
  const lines = [
    `Claude calls: ${s.calls} (${s.fallbackCalls} served by a fallback model, ${s.unpricedCalls} unpriced)`,
    `Tokens: input ${s.tokens.input}, output ${s.tokens.output}, cache read ${s.tokens.cacheRead}, cache write ${s.tokens.cacheWrite}`,
    `Cost (priced calls, list prices): $${s.usd.toFixed(4)}`,
  ];
  for (const [route, r] of Object.entries(s.byRoute)) lines.push(`  ${route}: ${r.calls} calls, $${r.usd.toFixed(4)}`);
  if (s.unpricedCalls > 0) lines.push('Unpriced calls are not in the total; see the console of the API key for their charge.');
  return lines.join('\n');
}
