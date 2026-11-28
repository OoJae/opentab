/**
 * What Lapse buys: Meter data about its own badge. The menu maps an id the model may choose to a
 * path template on Meter's origin; `{token}` is Lapse's own agent token. The model only ever picks
 * an id; this code builds the URL.
 */
import { z } from 'zod';

export interface MeterQuery {
  readonly id: string;
  readonly path: string;
  readonly description: string;
  /**
   * How the seller's offer is asked for (default GET). POST asks with `{}`, for a seller whose
   * priced route takes only POST (Notary's `/v1/lint/bulk`): what the probe needs to open a tab
   * there. `run` buys by GET only, so it refuses a POST query (config.ts).
   */
  readonly method?: 'GET' | 'POST';
}

/** Meter's paid routes about one agent (they mirror the indexer's `/v1/agents/:token` family). */
export const DEFAULT_METER_QUERIES: readonly MeterQuery[] = Object.freeze([
  { id: 'agent', path: '/v1/agents/{token}', description: 'The decoded registry record of the agent, its history and CIS-8 keys.' },
  { id: 'wallet-history', path: '/v1/agents/{token}/wallet-history', description: 'Every agentWallet the agent has had.' },
  { id: 'badge', path: '/v1/agents/{token}/badge', description: 'The cached badge result (local recomputation and hosted check).' },
]);

const QuerySchema = z.strictObject({
  id: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/),
  path: z
    .string()
    .max(256)
    .regex(/^\/[A-Za-z0-9._~\-/{}]*$/, 'a path starting with /')
    .refine((p) => !p.startsWith('//') && !p.split('/').some((s) => s === '..' || s === '.'), 'no dot segments or protocol-relative paths')
    .refine((p) => !/[{}]/.test(p.replaceAll('{token}', '')), 'only the {token} placeholder'),
  description: z.string().min(1).max(200),
  method: z.enum(['GET', 'POST']).optional(),
});

function jsonOrUndefined(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/** Parses `METER_QUERIES` (a JSON array of `{ id, path, description, method? }`, 1 to 8 entries, unique ids). */
export function parseMeterQueries(json: string): MeterQuery[] {
  const parsed = z
    .array(QuerySchema)
    .min(1)
    .max(8)
    .refine((qs) => new Set(qs.map((q) => q.id)).size === qs.length, 'ids must be unique')
    .safeParse(jsonOrUndefined(json));
  if (!parsed.success) throw new Error(`METER_QUERIES: ${parsed.error.issues[0]?.message ?? 'invalid'}`);
  return parsed.data.map(({ method, ...q }) => (method === undefined ? q : { ...q, method }));
}

/** The URL of `query` on Meter's `origin` for `token`. */
export function queryUrl(origin: string, query: MeterQuery, token: bigint): string {
  const url = new URL(query.path.replaceAll('{token}', token.toString()), origin);
  if (url.origin !== new URL(origin).origin) throw new Error('a Meter query left the Meter origin');
  return url.toString();
}
