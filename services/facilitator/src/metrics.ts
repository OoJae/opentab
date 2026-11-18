/**
 * In-process counters and gauges rendered in the Prometheus text format, plus a tiny JSON logger.
 */

type Labels = Readonly<Record<string, string>>;

function labelText(labels: Labels): string {
  const entries = Object.entries(labels).sort(([a], [b]) => a.localeCompare(b));
  if (entries.length === 0) return '';
  return `{${entries.map(([k, v]) => `${k}="${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')}"`).join(',')}}`;
}

export class Metrics {
  readonly #counters = new Map<string, Map<string, bigint>>();
  readonly #gauges = new Map<string, Map<string, bigint>>();
  readonly #help = new Map<string, string>();

  /** Adds `by` to a counter. */
  inc(name: string, labels: Labels = {}, by = 1n): void {
    const series = this.#counters.get(name) ?? new Map<string, bigint>();
    const key = labelText(labels);
    series.set(key, (series.get(key) ?? 0n) + by);
    this.#counters.set(name, series);
  }

  /** Sets a gauge. */
  set(name: string, value: bigint, labels: Labels = {}): void {
    const series = this.#gauges.get(name) ?? new Map<string, bigint>();
    series.set(labelText(labels), value);
    this.#gauges.set(name, series);
  }

  /** Current value of a counter or gauge series (0 when absent). */
  value(name: string, labels: Labels = {}): bigint {
    const key = labelText(labels);
    return this.#counters.get(name)?.get(key) ?? this.#gauges.get(name)?.get(key) ?? 0n;
  }

  describe(name: string, help: string): void {
    this.#help.set(name, help);
  }

  /** Prometheus text exposition of every series. */
  render(): string {
    const lines: string[] = [];
    const emit = (type: 'counter' | 'gauge', all: Map<string, Map<string, bigint>>): void => {
      for (const name of [...all.keys()].sort()) {
        const help = this.#help.get(name);
        if (help !== undefined) lines.push(`# HELP ${name} ${help}`);
        lines.push(`# TYPE ${name} ${type}`);
        for (const [labels, value] of all.get(name) ?? []) lines.push(`${name}${labels} ${value}`);
      }
    };
    emit('counter', this.#counters);
    emit('gauge', this.#gauges);
    return `${lines.join('\n')}\n`;
  }
}

export type LogLevel = 'info' | 'warn' | 'error';
/** Structured logger: one JSON line per event. Never pass secrets or raw request bodies. */
export type Logger = (level: LogLevel, message: string, fields?: Record<string, string | number | boolean | null>) => void;

/** Logs JSON lines to stdout (info) and stderr (warn, error). */
export const jsonLogger: Logger = (level, message, fields = {}) => {
  const line = JSON.stringify({ time: new Date().toISOString(), level, message, ...fields });
  if (level === 'info') process.stdout.write(`${line}\n`);
  else process.stderr.write(`${line}\n`);
};

/** A logger that drops everything (tests). */
export const silentLogger: Logger = () => {};
