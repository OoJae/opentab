/** Prometheus counters, gauges and histograms for tab-gate. Label values are fixed codes, never request data. */

/**
 * Upper bounds (seconds) of the latency histograms: a warm handshake takes milliseconds, a cold one
 * waits for chain reads and a card fetch (tenths of a second to seconds), and reads time out at 15 s.
 */
export const LATENCY_BUCKETS_SECONDS: readonly number[] = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30];

interface Histogram {
  readonly buckets: readonly number[];
  /** Per label set: the count per bucket (not cumulative), the sum and the count. */
  readonly series: Map<string, { readonly labels: Record<string, string>; readonly counts: number[]; sum: number; count: number }>;
}

export class Metrics {
  readonly #counters = new Map<string, bigint>();
  readonly #gauges = new Map<string, () => number | bigint>();
  readonly #histograms = new Map<string, Histogram>();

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

  /** Records one observation (e.g. a duration in seconds) in the histogram `name`. */
  observe(name: string, labels: Record<string, string>, value: number, buckets: readonly number[] = LATENCY_BUCKETS_SECONDS): void {
    if (!Number.isFinite(value)) return;
    let h = this.#histograms.get(name);
    if (h === undefined) {
      h = { buckets: [...buckets].sort((a, b) => a - b), series: new Map() };
      this.#histograms.set(name, h);
    }
    const key = series(name, labels);
    let s = h.series.get(key);
    if (s === undefined) {
      s = { labels: clean(labels), counts: h.buckets.map(() => 0), sum: 0, count: 0 };
      h.series.set(key, s);
    }
    const i = h.buckets.findIndex((b) => value <= b);
    if (i >= 0) s.counts[i] = (s.counts[i] ?? 0) + 1;
    s.sum += value;
    s.count += 1;
  }

  /** The count of observations of a histogram series (tests and checks). */
  observations(name: string, labels: Record<string, string> = {}): number {
    return this.#histograms.get(name)?.series.get(series(name, labels))?.count ?? 0;
  }

  render(): string {
    const lines: string[] = [];
    for (const [key, value] of [...this.#counters].sort(([a], [b]) => a.localeCompare(b))) lines.push(`${key} ${value}`);
    for (const [name, read] of this.#gauges) lines.push(`${name} ${read()}`);
    for (const [name, h] of [...this.#histograms].sort(([a], [b]) => a.localeCompare(b))) {
      lines.push(`# TYPE ${name} histogram`);
      for (const [, s] of [...h.series].sort(([a], [b]) => a.localeCompare(b))) {
        let cumulative = 0;
        h.buckets.forEach((b, i) => {
          cumulative += s.counts[i] ?? 0;
          lines.push(`${name}_bucket${labelText({ ...s.labels, le: String(b) })} ${cumulative}`);
        });
        lines.push(`${name}_bucket${labelText({ ...s.labels, le: '+Inf' })} ${s.count}`);
        lines.push(`${name}_sum${labelText(s.labels)} ${s.sum}`);
        lines.push(`${name}_count${labelText(s.labels)} ${s.count}`);
      }
    }
    return `${lines.join('\n')}\n`;
  }
}

function clean(labels: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(labels).map(([k, v]) => [k, v.replace(/[^a-z0-9_]/gi, '_')]));
}

function labelText(labels: Record<string, string>): string {
  const entries = Object.entries(labels);
  return entries.length === 0 ? '' : `{${entries.map(([k, v]) => `${k}="${v}"`).join(',')}}`;
}

function series(name: string, labels: Record<string, string>): string {
  const entries = Object.entries(labels);
  if (entries.length === 0) return name;
  return `${name}${labelText(clean(labels))}`;
}
