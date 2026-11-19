/**
 * Notary's free pass/fail lint over HTTP (agents/notary): `POST <NOTARY_URL>/v1/lint {token}`
 * answering `{ pass, mode, failed: [ruleId], warnings: [ruleId] }`. The answer is untrusted: it is
 * size-capped and validated, and its rule ids are only ever shown to a model inside a quoted block.
 */
import { readBody } from '@opentab/client';
import { z } from 'zod';
import type { NotaryLint, NotaryPort } from '../ports.js';

const ruleId = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/);
const LintSchema = z.looseObject({
  pass: z.boolean(),
  mode: z.enum(['card', 'token', 'draft']),
  failed: z.array(ruleId).max(64),
  warnings: z.array(ruleId).max(64),
});

const MAX_BYTES = 64 * 1024;
const UTF8 = new TextDecoder('utf-8', { fatal: true });

export interface HttpNotaryOptions {
  readonly baseUrl: string;
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
}

/** {@link NotaryPort} over Notary's HTTP API. */
export class HttpNotary implements NotaryPort {
  readonly #base: string;
  readonly #fetch: typeof fetch;
  readonly #timeoutMs: number;

  constructor(opts: HttpNotaryOptions) {
    this.#base = opts.baseUrl.replace(/\/+$/, '');
    this.#fetch = opts.fetch ?? fetch;
    this.#timeoutMs = opts.timeoutMs ?? 10_000;
  }

  async lint(token: bigint): Promise<NotaryLint> {
    const res = await this.#fetch(`${this.#base}/v1/lint`, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify({ token: token.toString() }),
      redirect: 'manual',
      signal: AbortSignal.timeout(this.#timeoutMs),
    });
    const body = await readBody(res, MAX_BYTES);
    if (!res.ok || body === null) throw new Error(`notary answered ${res.status}`);
    const parsed = LintSchema.safeParse(JSON.parse(UTF8.decode(body)));
    if (!parsed.success) throw new Error('notary answer does not match the lint schema');
    return { pass: parsed.data.pass, issues: [...parsed.data.failed.map((id) => `failed: ${id}`), ...parsed.data.warnings.map((id) => `warning: ${id}`)] };
  }
}
