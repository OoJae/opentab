/** Prometheus counters for tab-gate. Label values are fixed codes, never request data. */
export class Metrics {
  readonly #counters = new Map<string, bigint>();
  readonly #gauges = new Map<string, () => number | bigint>();

  inc(name: string, labels: Record<string, string> = {}, by = 1n): void {
    const key = series(name, labels);
    this.#counters.set(key, (this.#counters.get(key) ?? 0n) + by);
  }

  /** A gauge read when /metrics is served. */
  gauge(name: string, read: () => number | bigint): void {
    this.#gauges.set(name, read);
  }

  get(name: string, labels: Record<string, string> = {}): bigint {
    return this.#counters.get(series(name, labels)) ?? 0n;
  }

  render(): string {
    const lines: string[] = [];
    for (const [key, value] of [...this.#counters].sort(([a], [b]) => a.localeCompare(b))) lines.push(`${key} ${value}`);
    for (const [name, read] of this.#gauges) lines.push(`${name} ${read()}`);
    return `${lines.join('\n')}\n`;
  }
}

function series(name: string, labels: Record<string, string>): string {
  const entries = Object.entries(labels);
  if (entries.length === 0) return name;
  return `${name}{${entries.map(([k, v]) => `${k}="${v.replace(/[^a-z0-9_]/gi, '_')}"`).join(',')}}`;
}
