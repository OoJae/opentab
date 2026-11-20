/**
 * Process shutdown on SIGTERM/SIGINT: runs the steps in order (stop the indexer, then close the
 * Postgres pool, which waits for a block write still in progress), then exits. Open gRPC channels
 * would otherwise keep the process alive, so it always exits explicitly: 0 when every step finished,
 * 1 when one failed or when the whole shutdown took longer than `limitMs`. The default limit (6 s)
 * is below the container entrypoint's grace (OPENTAB_STOP_GRACE_MS, 8 s) and `docker stop`'s 10 s.
 */
import { type Logger, messageOf } from './log.js';

export interface ShutdownStep {
  readonly name: string;
  readonly run: () => Promise<void>;
}

export interface ShutdownOptions {
  readonly log: Logger;
  /** Default 6 000 ms. */
  readonly limitMs?: number;
  readonly exit?: (code: number) => void;
  readonly now?: () => number;
}

export const SHUTDOWN_LIMIT_MS = 6_000;

export async function shutdown(steps: readonly ShutdownStep[], opts: ShutdownOptions): Promise<void> {
  const { log } = opts;
  const exit = opts.exit ?? ((code: number) => process.exit(code));
  const now = opts.now ?? Date.now;
  const limitMs = opts.limitMs ?? SHUTDOWN_LIMIT_MS;
  const started = now();
  let current = steps[0]?.name ?? 'none';
  let done = false;
  const timer = setTimeout(() => {
    if (done) return;
    done = true;
    log('error', 'shutdown took too long; exiting', { step: current, limitMs });
    exit(1);
  }, limitMs);
  timer.unref?.();
  let failed = false;
  for (const step of steps) {
    current = step.name;
    try {
      await step.run();
    } catch (e) {
      failed = true;
      log('error', 'shutdown step failed', { step: step.name, error: messageOf(e) });
    }
    if (done) return;
  }
  if (done) return;
  done = true;
  clearTimeout(timer);
  log(failed ? 'warn' : 'info', 'shutdown complete', { ms: now() - started });
  exit(failed ? 1 : 0);
}
