/**
 * Environment configuration with zod. Empty variables count as unset; errors name the variables and
 * the rule they broke, never their values (a mistyped key must not end up in deploy logs).
 */
import { z } from 'zod';

/** A configuration error listing every bad variable. */
export class EnvError extends Error {
  readonly variables: readonly string[];

  constructor(problems: readonly { readonly variable: string; readonly message: string }[]) {
    super(`invalid configuration: ${problems.map((p) => `${p.variable}: ${p.message}`).join('; ')}`);
    this.name = 'EnvError';
    this.variables = problems.map((p) => p.variable);
  }
}

/**
 * Parses `env` (default `process.env`) with `shape`. Empty and whitespace-only values are treated
 * as unset, so defaults apply.
 *
 * @throws EnvError naming each invalid variable.
 */
export function loadEnv<S extends z.ZodRawShape>(shape: S, env: Readonly<Record<string, string | undefined>> = process.env): z.infer<z.ZodObject<S>> {
  const set: Record<string, string> = {};
  for (const key of Object.keys(shape)) {
    const v = env[key];
    if (v !== undefined && v.trim() !== '') set[key] = v;
  }
  const parsed = z.object(shape).safeParse(set);
  if (parsed.success) return parsed.data;
  throw new EnvError(parsed.error.issues.map((i) => ({ variable: String(i.path[0] ?? '(env)'), message: i.message })));
}

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

function publicUrlProblem(s: string): string | null {
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return 'expected an absolute URL';
  }
  if (u.username !== '' || u.password !== '') return 'must not contain credentials';
  if (u.search !== '' || u.hash !== '') return 'must not contain a query or fragment';
  if (u.protocol === 'https:') return null;
  if (u.protocol === 'http:' && LOCAL_HOSTS.has(u.hostname)) return null;
  return 'must be https (http only for localhost)';
}

/** Field builders for the variables every agent shares. */
export const envFields = Object.freeze({
  /** `PORT`: listening port (Railway sets it). */
  port: (fallback = 8080) => z.coerce.number().int().min(1).max(65_535).default(fallback),
  /**
   * `PUBLIC_BASE_URL`: the public origin (https; http only for localhost), returned without a
   * trailing slash. Every public URL is built from it; nothing hardcodes a domain.
   */
  publicBaseUrl: () =>
    z
      .string()
      .max(2048)
      .superRefine((s, ctx) => {
        const problem = publicUrlProblem(s);
        if (problem !== null) ctx.addIssue({ code: 'custom', message: problem });
      })
      .transform((s) => s.replace(/\/+$/, '')),
  /** An absolute http(s) URL of another service (e.g. `INDEXER_URL`), without a trailing slash. */
  serviceUrl: () =>
    z
      .string()
      .max(2048)
      .refine((s) => {
        try {
          const u = new URL(s);
          return (u.protocol === 'https:' || u.protocol === 'http:') && u.username === '' && u.password === '';
        } catch {
          return false;
        }
      }, 'expected an absolute http(s) URL without credentials')
      .transform((s) => s.replace(/\/+$/, '')),
  /** `ANTHROPIC_API_KEY`: required and non-empty; its value is never echoed. */
  anthropicApiKey: () => z.string().trim().min(1, 'required'),
  /** An integer in [min, max], with an optional default. */
  int: (min: number, max: number, fallback?: number) => {
    const base = z.coerce.number().int().min(min).max(max);
    return fallback === undefined ? base : base.default(fallback);
  },
  /** `LOG_LEVEL`. */
  logLevel: () => z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  /** `CARDS_DIR`: onboarding's directory of `<sha256>.json` cards (optional; see `agentCards`). */
  cardsDir: () => z.string().min(1).max(1024).optional(),
  /** `CARD_SHA256`: the hash of the card pinned on chain, served as the current card (optional). */
  cardSha256: () => z.string().regex(/^[0-9a-f]{64}$/, 'expected 64 lowercase hex digits').optional(),
});
