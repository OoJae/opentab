/**
 * Structured outputs: the zod schema becomes the `output_config.format` JSON schema through the
 * SDK's own converter (which moves constraints the API cannot enforce into descriptions), and the
 * model's JSON is validated against the same zod schema again before anyone sees it.
 */
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod';
import type { BetaJSONOutputFormat } from '@anthropic-ai/sdk/resources/beta/messages/messages';
import type { z } from 'zod';

const cache = new WeakMap<z.ZodType, BetaJSONOutputFormat>();

/**
 * The `output_config.format` for `schema` (cached per schema object). The schema must describe JSON
 * (no transforms to non-JSON types such as bigint); a schema the converter rejects is a programming
 * error and throws.
 */
export function outputFormatFor(schema: z.ZodType): BetaJSONOutputFormat {
  const hit = cache.get(schema);
  if (hit !== undefined) return hit;
  const { schema: json } = betaZodOutputFormat(schema);
  const format: BetaJSONOutputFormat = { type: 'json_schema', schema: json };
  cache.set(schema, format);
  return format;
}

export type ParseOutcome<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly detail: string };

/** Parses the model's text as JSON and validates it with `schema`. Never throws. */
export function parseStructured<T>(text: string, schema: z.ZodType<T>): ParseOutcome<T> {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { ok: false, detail: 'output is not valid JSON' };
  }
  const parsed = schema.safeParse(json);
  if (parsed.success) return { ok: true, value: parsed.data };
  const issues = parsed.error.issues.slice(0, 5).map((i) => `${i.path.map(String).join('.') || '(root)'}: ${i.message}`);
  const more = parsed.error.issues.length > 5 ? ` (+${parsed.error.issues.length - 5} more)` : '';
  return { ok: false, detail: `output does not match the schema: ${issues.join('; ')}${more}` };
}
