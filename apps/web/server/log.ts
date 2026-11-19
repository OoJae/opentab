/**
 * JSON-lines logging. Fields are primitives only, so no request body, header or error object (which
 * might carry user data) can reach the log by accident.
 */

export type LogValue = string | number | boolean | null;
export type LogFields = Readonly<Record<string, LogValue>>;

export interface Logger {
  info(event: string, fields?: LogFields): void;
  warn(event: string, fields?: LogFields): void;
  error(event: string, fields?: LogFields): void;
}

/** Writes one JSON object per line (stdout by default). */
export function jsonLogger(
  write: (line: string) => void = (line) => void process.stdout.write(`${line}\n`),
  now: () => number = Date.now,
): Logger {
  const emit = (level: 'info' | 'warn' | 'error', event: string, fields: LogFields = {}): void => {
    write(JSON.stringify({ ...fields, ts: new Date(now()).toISOString(), level, event }));
  };
  return {
    info: (event, fields) => emit('info', event, fields),
    warn: (event, fields) => emit('warn', event, fields),
    error: (event, fields) => emit('error', event, fields),
  };
}
