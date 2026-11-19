/**
 * JSON-lines logger. Callers pass fixed messages and structured fields; no secrets, request bodies
 * or contact details are ever logged.
 */
export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
export type LogFields = Readonly<Record<string, string | number | boolean | null | undefined>>;
export type Logger = (level: LogLevel, msg: string, fields?: LogFields) => void;

const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

/** A logger writing one JSON object per line to stdout, at or above `min`. */
export function jsonLogger(min: LogLevel = 'info', write: (line: string) => void = (l) => process.stdout.write(`${l}\n`)): Logger {
  return (level, msg, fields = {}) => {
    if (ORDER[level] < ORDER[min]) return;
    write(JSON.stringify({ t: new Date().toISOString(), level, msg, ...fields }));
  };
}

export const silentLogger: Logger = () => {};

export function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
