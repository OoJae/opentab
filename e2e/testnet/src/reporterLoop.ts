/**
 * Seller 1's default reporter on a timer the golden path owns, instead of the gate's own
 * (`TabGate.start`): the run must know whether a pass is in flight. Before `finally` reads a tab it
 * may cure (cure.ts), {@link ReporterLoop.quiet} stops the timer and waits for a pass in flight to
 * finish. It never starts a pass, so stopping can send no new report: a tab whose report window
 * opened but that the run never reported stays Active, and the next run's cleanup closes it.
 */
export interface ReporterLoop {
  /** Runs `tick` every `intervalMs`, one pass at a time (a tick while a pass runs is skipped). */
  start(): void;
  /** Stops the timer for good and resolves once no pass is in flight. Starts none. */
  quiet(): Promise<void>;
}

export function reporterLoop(tick: () => Promise<unknown>, intervalMs: number, onError: (e: unknown) => void): ReporterLoop {
  let timer: ReturnType<typeof setInterval> | undefined;
  let inFlight: Promise<void> | null = null;
  let stopped = false;
  const pass = (): void => {
    if (stopped || inFlight !== null) return;
    // `tick` runs in a later microtask, so `inFlight` is set before the pass can end.
    const running: Promise<void> = Promise.resolve()
      .then(tick)
      .then(
        () => undefined,
        (e: unknown) => onError(e),
      )
      .finally(() => {
        if (inFlight === running) inFlight = null;
      });
    inFlight = running;
  };
  return {
    start() {
      if (stopped || timer !== undefined) return;
      timer = setInterval(pass, intervalMs);
      timer.unref?.();
    },
    async quiet() {
      stopped = true;
      if (timer !== undefined) clearInterval(timer);
      timer = undefined;
      if (inFlight !== null) await inFlight.catch(() => undefined);
    },
  };
}
