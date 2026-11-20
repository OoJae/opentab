/**
 * The final synthesis: one structured-output call at effort high, streamed, that writes the four
 * prose sections of the report from deterministic facts. Facts that derive from untrusted text
 * (the planner's notes, extracted concerns) are quoted. Links and account addresses are removed
 * from each section (`redactLinksAndAddresses`), and each section must then pass the wording check;
 * a section that fails, or a failed call, falls back to a fixed sentence.
 */
import { type Claude, type ClaudeClientLike, quoteUntrusted } from '@opentab/agent-kit';
import { z } from 'zod';
import { SYNTHESIS_SYSTEM } from './prompts.js';
import { redactLinksAndAddresses, wordingProblem } from './wording.js';

export const ProseSchema = z.strictObject({
  summary: z.string().min(1).max(4000),
  findings: z.string().min(1).max(8000),
  method: z.string().min(1).max(3000),
  limitations: z.string().min(1).max(3000),
});
export type Prose = z.infer<typeof ProseSchema>;

export const PROSE_SECTIONS = ['summary', 'findings', 'method', 'limitations'] as const;

/** What the prose came from, for the report. */
export interface ProseOutcome {
  readonly prose: Prose;
  /** `model` when every section is the model's, `partial` when some were replaced, `fallback` when none are. */
  readonly source: 'model' | 'partial' | 'fallback';
  readonly notes: readonly string[];
}

export const FALLBACK_PROSE: Prose = {
  summary: 'Model-written prose is not available for this run. The tables below are computed directly from chain reads, fetched cards and purchased registry data.',
  findings: 'See the readiness check table for the counts behind this run.',
  method: 'Scout read the Active agent population from the indexer, bought registry history from allow-listed sellers with ccd-tab/v1 vouchers or one-off exact payments, fetched each card with an SSRF-safe fetch, and recomputed every badge locally.',
  limitations: 'This is a testnet report. Identities behind testnet accounts are test-grade, and a valid badge only shows that a card matches its registry record.',
};

export interface SynthesisInput {
  /** Deterministic facts (numbers as strings), rendered as JSON. */
  readonly facts: Readonly<Record<string, unknown>>;
  /** Text that came from untrusted sources (planner highlights, extracted concerns). */
  readonly untrusted: readonly string[];
}

/** Runs the synthesis. Never throws for model or API outcomes. */
export async function synthesize(claude: Claude<ClaudeClientLike>, input: SynthesisInput, signal?: AbortSignal): Promise<ProseOutcome> {
  const parts = [`Facts for this run (deterministic):\n${JSON.stringify(input.facts, null, 2)}`];
  if (input.untrusted.length > 0) parts.push(quoteUntrusted('derived-from-cards-and-planner', input.untrusted.join('\n'), { maxBytes: 32 * 1024 }));
  parts.push('Write the four prose sections.');
  const r = await claude.structured({
    route: 'scout.synthesize',
    system: SYNTHESIS_SYSTEM,
    input: parts,
    schema: ProseSchema,
    effort: 'high',
    maxTokens: 32_000,
    stream: true,
    ...(signal === undefined ? {} : { signal }),
  });
  if (!r.ok) return { prose: FALLBACK_PROSE, source: 'fallback', notes: [`synthesis failed: ${r.reason}`] };
  const prose = { ...r.value };
  const notes: string[] = [];
  let replaced = 0;
  for (const section of PROSE_SECTIONS) {
    const redacted = redactLinksAndAddresses(prose[section]);
    if (redacted !== prose[section]) {
      prose[section] = redacted;
      notes.push(`${section}: links or addresses removed`);
    }
    const problem = wordingProblem(prose[section]);
    if (problem !== null) {
      prose[section] = FALLBACK_PROSE[section];
      notes.push(`${section} replaced (${problem})`);
      replaced += 1;
    }
  }
  return { prose, source: replaced === 0 ? 'model' : replaced === PROSE_SECTIONS.length ? 'fallback' : 'partial', notes };
}
