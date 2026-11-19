/**
 * Logging for DRP-1. The logger has the same shape as @opentab/agent-kit's, so an agent can pass its
 * own. DRP code logs only counts, error codes and keyed roots: never an account address, credential
 * id, AR share, standing key, tab id or case content.
 */
export type DrpLogLevel = 'debug' | 'info' | 'warn' | 'error';
export type DrpLogger = (level: DrpLogLevel, msg: string, fields?: Readonly<Record<string, unknown>>) => void;

/** JSON lines on stderr (stdout stays free for CLI output). */
export function jsonLogger(service = 'drp', write: (line: string) => void = (l) => void process.stderr.write(l)): DrpLogger {
  return (level, msg, fields = {}) => {
    write(`${JSON.stringify({ ...fields, level, msg, time: new Date().toISOString(), service }, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v))}\n`);
  };
}

/** Discards everything. */
export const silentDrpLogger: DrpLogger = () => {};
