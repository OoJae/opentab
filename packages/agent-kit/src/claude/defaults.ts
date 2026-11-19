/**
 * The request fields every OpenTab Claude call shares: one model, adaptive thinking, an explicit
 * per-route effort, and server-side refusal fallbacks. Code that calls the SDK directly (Scout's
 * tool runner) spreads {@link requestDefaults} into its request.
 */
import type { AnthropicBeta } from '@anthropic-ai/sdk/resources/beta/beta';
import type {
  BetaFallbacksParam,
  BetaTextBlockParam,
  BetaThinkingConfigAdaptive,
} from '@anthropic-ai/sdk/resources/beta/messages/messages';
import { UNTRUSTED_CONTENT_POLICY } from '../untrusted.js';

/** The only model OpenTab agents use. */
export const DEFAULT_MODEL = 'claude-opus-5-5';

/** Beta header that enables the server-side `fallbacks` parameter (including `"default"`). */
export const SERVER_SIDE_FALLBACK_BETA = 'server-side-fallback-2026-07-01';

/** Per-route effort. Claude Opus 5.5 defaults to `medium`, so every route sets it explicitly. */
export type Effort = 'low' | 'medium' | 'high';

export const EFFORTS: readonly Effort[] = Object.freeze(['low', 'medium', 'high']);

/** The shared request fields, ready to spread into `client.beta.messages.*` params. */
export interface RequestDefaults {
  model: string;
  thinking: BetaThinkingConfigAdaptive;
  output_config: { effort: Effort };
  betas: AnthropicBeta[];
  fallbacks: BetaFallbacksParam;
}

/** Fresh request defaults for `effort` on `model` (a new object each call, safe to mutate). */
export function requestDefaults(effort: Effort, model: string = DEFAULT_MODEL): RequestDefaults {
  if (!EFFORTS.includes(effort)) throw new TypeError(`effort must be one of ${EFFORTS.join(', ')}`);
  return {
    model,
    thinking: { type: 'adaptive' },
    output_config: { effort },
    betas: [SERVER_SIDE_FALLBACK_BETA],
    fallbacks: 'default',
  };
}

/**
 * The system prompt as cacheable blocks: the caller's prompt, then {@link UNTRUSTED_CONTENT_POLICY}
 * carrying the cache breakpoint. Keep `system` byte-stable (no timestamps or ids) so the prefix
 * caches; put per-request content in the user message.
 */
export function systemBlocks(system: string): BetaTextBlockParam[] {
  if (system.trim() === '') throw new TypeError('system prompt must not be empty');
  return [
    { type: 'text', text: system },
    { type: 'text', text: UNTRUSTED_CONTENT_POLICY, cache_control: { type: 'ephemeral' } },
  ];
}
