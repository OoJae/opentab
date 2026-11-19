/**
 * JSON-lines logging to stdout. Fields named like secrets are redacted, as are strings that look
 * like Anthropic API keys, so a careless field cannot leak a key into the deploy logs.
 */
export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
export type Logger = (level: LogLevel, msg: string, fields?: Readonly<Record<string, unknown>>) => void;

const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };
const SECRET_KEY_RE = /^(authorization|cookie|set-cookie|x-api-key|api[-_]?key|apikey|anthropic[-_]?api[-_]?key|secret|client[-_]?secret|password|passphrase|private[-_]?key|seed|mnemonic|signing[-_]?key)$/i;
const SECRET_VALUE_RE = /sk-ant-[A-Za-z0-9_-]+/g;
const REDACTED = '[redacted]';

function replacer(key: string, value: unknown): unknown {
  if (key !== '' && SECRET_KEY_RE.test(key)) return REDACTED;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'string') return value.replace(SECRET_VALUE_RE, REDACTED);
  if (value instanceof Error) return { name: value.name, message: value.message.replace(SECRET_VALUE_RE, REDACTED) };
  return value;
}

export interface LoggerOptions {
  /** Service name, added to every line as `service`. */
  readonly name: string;
  /** Lowest level written (default `info`). */
  readonly level?: LogLevel;
  /** Line sink (default: stdout). */
  readonly write?: (line: string) => void;
  readonly now?: () => Date;
}

/** A JSON-lines logger: `{"level","msg","time","service",...fields}` per line. */
export function createLogger(opts: LoggerOptions): Logger {
  const min = ORDER[opts.level ?? 'info'];
  const write = opts.write ?? ((line: string) => void process.stdout.write(line));
  const now = opts.now ?? (() => new Date());
  return (level, msg, fields = {}) => {
    if (ORDER[level] < min) return;
    const base = { level, msg, time: now().toISOString(), service: opts.name };
    let line: string;
    try {
      // Fields cannot override the base keys; the second assign keeps the base key order.
      line = JSON.stringify(Object.assign({}, base, fields, base), replacer);
    } catch {
      line = JSON.stringify({ ...base, logError: 'unserializable fields' }, replacer);
    }
    write(`${line}\n`);
  };
}

/** A logger that discards everything (tests). */
export const silentLogger: Logger = () => {};
