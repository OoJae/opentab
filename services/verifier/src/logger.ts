/**
 * Structured JSON-lines logging. Fields are primitives only, so a caller cannot hand the logger a
 * presentation, a request body or an error object that might carry attribute values.
 */

export type LogValue = string | number | boolean | null;
export type LogFields = Readonly<Record<string, LogValue>>;

export interface Logger {
  info(event: string, fields?: LogFields): void;
  warn(event: string, fields?: LogFields): void;
  error(event: string, fields?: LogFields): void;
}

/** A logger that writes one JSON object per line. */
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
