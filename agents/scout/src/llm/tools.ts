/**
 * The planner's tools, in a fixed order with fixed descriptions so the tool list caches. Each is a
 * `betaZodTool` with `strict: true`; the schema sent to the API is the SDK's strict form of the zod
 * schema (agent-kit `outputFormatFor`, which moves constraints the API cannot enforce into the
 * description), while the runner still validates every input against the full zod schema before
 * `run`. None of them signs or pays on the model's say-so: they call {@link RunSession}, which
 * decides deterministically.
 */
import { betaZodTool } from '@anthropic-ai/sdk/helpers/beta/zod';
import type { BetaRunnableTool } from '@anthropic-ai/sdk/lib/tools/BetaRunnableTool';
import type { BetaTool } from '@anthropic-ai/sdk/resources/beta/messages/messages';
import { outputFormatFor } from '@opentab/agent-kit';
import { z } from 'zod';
import { METER_QUERY_KINDS } from '../sellers/meter.js';
import type { RunSession } from '../session.js';

const sellerId = z.string().min(1).max(32).describe('A seller id from meter_catalog');
const token = z.string().regex(/^(0|[1-9][0-9]{0,19})$/).describe('An agent token id from the run brief, as a decimal string');

export const MeterCatalogInput = z.strictObject({});
export const ChoosePaymentInput = z.strictObject({
  seller: sellerId,
  method: z.enum(['tab', 'exact', 'refuse']).describe('tab: pay calls with vouchers on a tab; exact: one-off CCD payment per call; refuse: buy nothing from this seller'),
  reason: z.string().min(1).max(500).describe('One sentence explaining the choice'),
});
export const MeterQueryInput = z.strictObject({
  seller: sellerId,
  queries: z
    .array(z.strictObject({ kind: z.enum(METER_QUERY_KINDS), token }))
    .min(1)
    .max(25)
    .describe('Up to 25 queries; each is one paid call'),
});
export const NotaryBulkLintInput = z.strictObject({
  seller: sellerId,
  tokens: z.array(token).min(1).max(25).describe('Up to 25 agent tokens; each is one paid call'),
});
export const TokenInput = z.strictObject({ token });
export const WriteReportInput = z.strictObject({
  highlights: z.array(z.string().min(1).max(300)).max(5).describe('Up to five patterns a reader should notice, in your own words'),
  scopeNote: z.string().max(300).describe('One sentence on what this run covered'),
});

/** A strict runnable tool whose API schema is the SDK's strict form of `schema`. */
function strictTool<S extends z.ZodObject>(name: string, description: string, schema: S, run: (input: z.infer<S>) => Promise<string> | string): BetaRunnableTool<z.infer<S>> {
  const json = outputFormatFor(schema).schema;
  if (json['type'] !== 'object') throw new TypeError(`tool ${name} needs an object schema`);
  const tool = betaZodTool({ name, description, inputSchema: schema, strict: true, run: async (input) => run(input) });
  return Object.assign(tool, { input_schema: json as BetaTool.InputSchema });
}

export const TOOL_NAMES = ['meter_catalog', 'choose_payment', 'meter_query', 'fetch_card_safe', 'notary_lint', 'notary_bulk_lint', 'write_report'] as const;

/** The seven planner tools bound to one run. */
export function plannerTools(session: RunSession): BetaRunnableTool[] {
  return [
    strictTool(
      'meter_catalog',
      'Lists the allow-listed sellers with what each sells, both accepts of their 402 offer (tab and exact), the tab price cap, vetting result, any tab Scout holds, the query kinds they sell and the budget left. Free; call it first.',
      MeterCatalogInput,
      () => session.catalog(),
    ),
    strictTool(
      'choose_payment',
      'Chooses how to pay one seller: "tab", "exact" or "refuse", with a one-sentence reason. Deterministic code checks the choice against hard limits and answers accepted or refused with the rule that decided. Choosing tab opens a tab when none is held; the tab can open with a smaller limit than configured when the line has less room for this seller (sellers with the same owner share it). The answer gives the tab\'s limit and the microCCD left to spend with the seller.',
      ChoosePaymentInput,
      (input) => session.choosePayment(input),
    ),
    strictTool(
      'meter_query',
      'Buys registry data from a seller that sells it, with the payment method accepted for it. Kinds: agent_detail (registry history and CIS-8 keys of an agent), wallet_history (agentWallet changes), owner_keys (CIS-8 keys of the agent owner, bought once per owner: a second agent of the same owner answers already_bought). Each query is one paid call; results are counts.',
      MeterQueryInput,
      (input) => session.meterQuery(input),
    ),
    strictTool(
      'fetch_card_safe',
      "Fetches an in-scope agent's card from its registered agent_uri through an SSRF-safe fetch and returns deterministic facts plus a quoted excerpt. Free.",
      TokenInput,
      (input) => session.fetchCard(input),
    ),
    strictTool('notary_lint', "Runs Notary's free pass/fail lint on an in-scope agent's card, when Notary is available.", TokenInput, (input) => session.notaryLint(input)),
    strictTool(
      'notary_bulk_lint',
      "Buys the detailed lint of in-scope agents' registered cards (every rule with its status and message) from a seller that sells card lints, with the payment method accepted for it. Each token is one paid call; results are counts.",
      NotaryBulkLintInput,
      (input) => session.notaryBulkLint(input),
    ),
    strictTool(
      'write_report',
      'Records up to five highlights and a scope note for the report, then ends the research. Call it once, last.',
      WriteReportInput,
      (input) => session.writeReport(input),
    ),
  ];
}
