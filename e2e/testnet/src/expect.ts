/**
 * Fail-closed expectations and the run log. The runner stops at the first expectation that does not
 * hold, with the step it was in and what it expected. Log lines are JSON and carry public values
 * only (step names, hashes, ids, amounts, timings): never a key, seed or export.
 */

/** An expectation of the golden path did not hold. */
export class ExpectationError extends Error {
  override readonly name = 'ExpectationError';
  readonly step: string;

  constructor(step: string, message: string) {
    super(`[${step}] ${message}`);
    this.step = step;
  }
}

/** The current step, for error messages. */
let currentStep = 'start';

export function step(name: string): void {
  currentStep = name;
  log('step', { step: name });
}

export function stepName(): string {
  return currentStep;
}

/** Throws an {@link ExpectationError} naming the current step unless `ok`. */
export function expectThat(ok: boolean, message: string): asserts ok {
  if (!ok) throw new ExpectationError(currentStep, message);
}

/** `actual === expected`, with both in the message. */
export function expectEqual<T>(actual: T, expected: T, what: string): void {
  expectThat(Object.is(actual, expected), `${what}: expected ${String(expected)}, got ${String(actual)}`);
}

export type LogSink = (line: string) => void;
let sink: LogSink = (line) => process.stdout.write(`${line}\n`);

/** Redirects the log (tests). */
export function setLogSink(next: LogSink): void {
  sink = next;
}

/** One JSON log line; bigints become decimal strings. */
export function log(msg: string, fields: Record<string, unknown> = {}): void {
  sink(JSON.stringify({ time: new Date().toISOString(), msg, ...fields }, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v)));
}

/** Waits `ms` milliseconds. */
export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, Math.max(0, ms)));

/**
 * Polls `check` every `intervalMs` until it returns a value other than undefined, or fails the step
 * after `timeoutMs` with `what`.
 */
export async function until<T>(what: string, check: () => Promise<T | undefined>, timeoutMs: number, intervalMs = 2_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new ExpectationError(currentStep, `timed out after ${Math.round(timeoutMs / 1000)} s waiting for ${what}`);
    await sleep(intervalMs);
  }
}
